import crypto from "node:crypto";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { PDFDocument } from "pdf-lib";
import { z } from "zod";
import {
  and,
  type AppDb,
  auditLogs,
  desc,
  documentParticipants,
  documentRevisions,
  documents,
  documentShareLinks,
  eq,
  isNull,
  passwordResetTokens,
  sessions,
  suggestions,
  users,
} from "@pdf-collab/db";
import {
  AnonymityPolicySchema,
  canAcceptSuggestions,
  canAnnotate,
  canManageDocument,
  PrivacyModeSchema,
  RoleSchema,
  type AnonymityPolicy,
  type Role,
} from "@pdf-collab/shared-types";
import {
  docBackplaneChannel,
  projectParticipantProfile,
  type IRealtimeBackplane,
  type ITicketStore,
} from "@pdf-collab/sync-gateway";
import {
  clearSessionCookie,
  createSession,
  hashPassword,
  resolveSessionUser,
  setSessionCookie,
  verifyPassword,
} from "./auth.js";
import { exportCollaborativePdf } from "./export-service.js";
import { RailwayFeatureFlagsService } from "./feature-flags.js";
import {
  NoopPdfIngestQueue,
  stripDangerousPdfActions,
  type IPdfIngestQueue,
} from "./pdf-queue.js";
import {
  ensureDocumentParticipant,
  getDocumentParticipant,
  getProjectedDirectoryForDocument,
  hasMinimumRole,
  updateParticipantPrivacyMode,
} from "./privacy-service.js";
import { MemoryRateLimiter, type IRateLimiter } from "./rate-limit.js";
import { DEMO_ACCOUNTS } from "./seed.js";
import type { IObjectStore } from "./storage.js";
import {
  acceptSuggestionWithOcc,
  OccConflictError,
  registerSuggestionMetadata,
  rejectSuggestionWithOcc,
} from "./suggestion-occ-service.js";

function sha256Hex(raw: string): string {
  return crypto.createHash("sha256").update(raw, "utf8").digest("hex");
}

export interface CreateApiAppOptions {
  db: AppDb;
  objectStore: IObjectStore;
  ticketStore: ITicketStore;
  backplane: IRealtimeBackplane;
  featureFlags?: RailwayFeatureFlagsService;
  rateLimiter?: IRateLimiter;
  pdfQueue?: IPdfIngestQueue;
  wsPublicUrl?: string;
  corsOrigin?: string | string[] | boolean;
  dbDriver?: string;
  embeddedSync?: boolean;
}

export function parseCorsOriginEnv(raw?: string): string[] | boolean {
  if (!raw || raw.trim() === "" || raw.trim() === "*") return true;
  const list = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length > 0 ? list : true;
}

export async function createApiApp(options: CreateApiAppOptions): Promise<FastifyInstance> {
  const { db, objectStore, ticketStore, backplane } = options;
  const featureFlags = options.featureFlags ?? new RailwayFeatureFlagsService();
  const rateLimiter = options.rateLimiter ?? new MemoryRateLimiter();
  const pdfQueue = options.pdfQueue ?? new NoopPdfIngestQueue();
  const wsPublicUrl = options.wsPublicUrl ?? process.env.WS_PUBLIC_URL ?? "ws://127.0.0.1:4001";

  // trustProxy: true is required behind Railway's TLS-terminating edge proxy
  const app = Fastify({ logger: false, trustProxy: true, bodyLimit: 50 * 1024 * 1024 });

  await app.register(cors, {
    origin: options.corsOrigin ?? parseCorsOriginEnv(process.env.CORS_ORIGIN),
    credentials: true,
    exposedHeaders: [
      "Accept-Ranges",
      "Content-Range",
      "Content-Length",
      "Content-Disposition",
      "X-RateLimit-Limit",
      "X-RateLimit-Remaining",
      "Retry-After",
    ],
  });
  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: 50 * 1024 * 1024 } });

  // Production HTTP security headers on every response
  app.addHook("onSend", async (_req, reply, payload) => {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("X-Frame-Options", "DENY");
    reply.header("Referrer-Policy", "strict-origin-when-cross-origin");
    reply.header("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    if (process.env.NODE_ENV === "production") {
      reply.header("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
    return payload;
  });

  const enforceRateLimit = async (
    req: FastifyRequest,
    reply: FastifyReply,
    bucket: string,
    limit: number,
    windowMs = 60_000
  ): Promise<boolean> => {
    const ip = req.ip || "unknown";
    const res = await rateLimiter.consume(`${bucket}:${ip}`, limit, windowMs);
    reply.header("X-RateLimit-Limit", String(res.limit));
    reply.header("X-RateLimit-Remaining", String(res.remaining));
    if (!res.allowed) {
      const retryAfterSec = Math.max(1, Math.ceil((res.resetAtMs - Date.now()) / 1000));
      reply.header("Retry-After", String(retryAfterSec));
      void reply.code(429).send({
        error: "RATE_LIMITED",
        message: "Too many requests. Please slow down and try again.",
        retryAfterSeconds: retryAfterSec,
      });
      return false;
    }
    return true;
  };

  /**
   * Strict document ACL gate: verifies explicit membership in `document_participants`
   * (never auto-enrolls arbitrary authenticated users who guess/receive a doc UUID).
   */
  const requireDocumentMember = async (
    docId: string,
    userId: string,
    minRole: Role = "VIEWER",
    reply: FastifyReply
  ) => {
    const participant = await getDocumentParticipant(db, docId, userId);
    if (!participant) {
      void reply.code(403).send({
        error: "ACCESS_DENIED",
        message: "You do not have access to this document. Request an invite or share link from the owner.",
      });
      return null;
    }
    if (!hasMinimumRole(participant.role, minRole)) {
      void reply.code(403).send({
        error: "INSUFFICIENT_ROLE",
        message: `This action requires at least ${minRole} access.`,
      });
      return null;
    }
    return participant;
  };

  // ==================== HEALTH & FEATURE FLAGS ====================

  app.get("/health", async () => ({
    status: "ok",
    service: process.env.RAILWAY_SERVICE_NAME ?? "api",
    environment: process.env.RAILWAY_ENVIRONMENT_NAME ?? process.env.NODE_ENV ?? "development",
    replicaId: process.env.RAILWAY_REPLICA_ID ?? null,
    commitSha: process.env.RAILWAY_GIT_COMMIT_SHA?.slice(0, 7) ?? null,
    db: options.dbDriver ?? "unknown",
    storage: objectStore.driver,
    pdfQueue: pdfQueue.enabled ? "redis-worker" : "inline-sanitized",
    featureFlags: featureFlags.activeProvider,
    tracing: Boolean(process.env.OTEL_EXPORTER_OTLP_ENDPOINT || process.env.OTEL_TRACES_EXPORTER),
    embeddedSync: Boolean(options.embeddedSync),
    ts: Date.now(),
  }));

  app.get("/api/v1/flags", async (req) => {
    const user = await resolveSessionUser(db, req);
    const evaluated = featureFlags.evaluateAll(user ? { key: user.id } : undefined);
    return {
      provider: featureFlags.activeProvider,
      flags: evaluated,
    };
  });

  // ==================== AUTH & PASSWORD RESET ROUTES ====================

  app.get("/api/v1/auth/demo-accounts", async () => {
    const evaluated = featureFlags.evaluateAll();
    if (!evaluated.demoAccountsEnabled) {
      return { accounts: [] };
    }
    return {
      accounts: DEMO_ACCOUNTS.map((a) => ({
        email: a.email,
        fullName: a.fullName,
        role: a.role,
        defaultPrivacyMode: a.defaultPrivacyMode,
      })),
    };
  });

  app.post("/api/v1/auth/register", async (req, reply) => {
    if (!(await enforceRateLimit(req, reply, "auth-register", 15, 60_000))) return;

    const schema = z.object({
      email: z.string().email(),
      password: z.string().min(8).max(128),
      fullName: z.string().min(1).max(120),
      defaultPrivacyMode: PrivacyModeSchema.optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "INVALID_INPUT", details: parsed.error.flatten() });
    }

    const email = parsed.data.email.toLowerCase().trim();
    const existing = await db.select().from(users).where(eq(users.email, email)).limit(1);
    if (existing[0]) {
      return reply.code(409).send({ error: "EMAIL_EXISTS", message: "Email already registered." });
    }

    const userId = crypto.randomUUID();
    const privacyMode = parsed.data.defaultPrivacyMode ?? "FULL_NAME";
    await db.insert(users).values({
      id: userId,
      email,
      passwordHash: hashPassword(parsed.data.password),
      fullName: parsed.data.fullName.trim(),
      avatarUrl: `https://api.dicebear.com/9.x/initials/svg?seed=${encodeURIComponent(parsed.data.fullName.trim())}`,
      defaultPrivacyMode: privacyMode,
    });

    const { sessionId, expiresAt } = await createSession(db, userId);
    setSessionCookie(reply, sessionId, expiresAt);

    return reply.code(201).send({
      sessionToken: sessionId,
      user: {
        id: userId,
        email,
        fullName: parsed.data.fullName.trim(),
        defaultPrivacyMode: privacyMode,
      },
    });
  });

  app.post("/api/v1/auth/login", async (req, reply) => {
    const authLimit = Number(process.env.AUTH_RATE_LIMIT_PER_MIN ?? 20);
    if (!(await enforceRateLimit(req, reply, "auth-login", authLimit, 60_000))) return;

    const schema = z.object({
      email: z.string().email(),
      password: z.string().min(1),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "INVALID_INPUT" });
    }

    const email = parsed.data.email.toLowerCase().trim();
    const [user] = await db.select().from(users).where(eq(users.email, email)).limit(1);
    if (!user || !verifyPassword(parsed.data.password, user.passwordHash)) {
      return reply
        .code(401)
        .send({ error: "INVALID_CREDENTIALS", message: "Invalid email or password." });
    }

    const { sessionId, expiresAt } = await createSession(db, user.id);
    setSessionCookie(reply, sessionId, expiresAt);

    return {
      sessionToken: sessionId,
      user: {
        id: user.id,
        email: user.email,
        fullName: user.fullName,
        avatarUrl: user.avatarUrl,
        defaultPrivacyMode: user.defaultPrivacyMode,
      },
    };
  });

  app.post("/api/v1/auth/password-reset/request", async (req, reply) => {
    if (!(await enforceRateLimit(req, reply, "auth-pw-reset", 10, 60_000))) return;

    const schema = z.object({ email: z.string().email() });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "INVALID_INPUT" });

    const email = parsed.data.email.toLowerCase().trim();
    const [user] = await db.select().from(users).where(eq(users.email, email)).limit(1);

    // Always return 200 to prevent account enumeration
    if (!user) {
      return { ok: true };
    }

    const rawToken = crypto.randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000);
    await db.insert(passwordResetTokens).values({
      id: crypto.randomUUID(),
      userId: user.id,
      tokenHash: sha256Hex(rawToken),
      expiresAt,
    });

    return {
      ok: true,
      // Only expose reset token in non-production for local dev / automated tests
      ...(process.env.NODE_ENV !== "production" ? { devResetToken: rawToken } : {}),
    };
  });

  app.post("/api/v1/auth/password-reset/confirm", async (req, reply) => {
    if (!(await enforceRateLimit(req, reply, "auth-pw-confirm", 10, 60_000))) return;

    const schema = z.object({
      token: z.string().min(16),
      newPassword: z.string().min(8).max(128),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "INVALID_INPUT" });

    const tokenHash = sha256Hex(parsed.data.token);
    const [row] = await db
      .select()
      .from(passwordResetTokens)
      .where(and(eq(passwordResetTokens.tokenHash, tokenHash), isNull(passwordResetTokens.usedAt)))
      .limit(1);

    if (!row || new Date(row.expiresAt).getTime() < Date.now()) {
      return reply.code(400).send({
        error: "INVALID_OR_EXPIRED_TOKEN",
        message: "Password reset token is invalid or expired.",
      });
    }

    await db
      .update(users)
      .set({ passwordHash: hashPassword(parsed.data.newPassword) })
      .where(eq(users.id, row.userId));

    await db
      .update(passwordResetTokens)
      .set({ usedAt: new Date() })
      .where(eq(passwordResetTokens.id, row.id));

    // Revoke all existing sessions on password reset
    await db.delete(sessions).where(eq(sessions.userId, row.userId));

    return { ok: true };
  });

  app.post("/api/v1/auth/demo-login", async (req, reply) => {
    if (!featureFlags.evaluateAll().demoAccountsEnabled) {
      return reply.code(403).send({
        error: "DEMO_LOGIN_DISABLED",
        message: "Demo sign-in is disabled via Railway Feature Flags / production configuration.",
      });
    }
    const schema = z.object({ email: z.string().email() });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "INVALID_INPUT" });

    const email = parsed.data.email.toLowerCase().trim();
    if (!DEMO_ACCOUNTS.some((d) => d.email === email)) {
      return reply.code(403).send({ error: "NOT_A_DEMO_ACCOUNT" });
    }

    const [user] = await db.select().from(users).where(eq(users.email, email)).limit(1);
    if (!user) return reply.code(404).send({ error: "USER_NOT_FOUND" });

    const { sessionId, expiresAt } = await createSession(db, user.id);
    setSessionCookie(reply, sessionId, expiresAt);

    return {
      sessionToken: sessionId,
      user: {
        id: user.id,
        email: user.email,
        fullName: user.fullName,
        avatarUrl: user.avatarUrl,
        defaultPrivacyMode: user.defaultPrivacyMode,
      },
    };
  });

  app.post("/api/v1/auth/logout", async (_req, reply) => {
    clearSessionCookie(reply);
    return { ok: true };
  });

  app.get("/api/v1/auth/me", async (req, reply) => {
    const user = await resolveSessionUser(db, req);
    if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });
    return { user };
  });

  // ==================== DOCUMENTS & SANDBOXED INGESTION ROUTES ====================

  app.get("/api/v1/documents", async (req, reply) => {
    const user = await resolveSessionUser(db, req);
    if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });

    const rows = await db
      .select({
        id: documents.id,
        title: documents.title,
        activeRevisionId: documents.activeRevisionId,
        anonymityPolicy: documents.anonymityPolicy,
        currentCommitSeq: documents.currentCommitSeq,
        updatedAt: documents.updatedAt,
        createdAt: documents.createdAt,
        role: documentParticipants.role,
        privacyMode: documentParticipants.privacyMode,
        actorId: documentParticipants.actorId,
      })
      .from(documentParticipants)
      .innerJoin(documents, eq(documentParticipants.documentId, documents.id))
      .where(eq(documentParticipants.userId, user.id))
      .orderBy(desc(documents.updatedAt));

    return { documents: rows };
  });

  app.post("/api/v1/documents", async (req, reply) => {
    if (!(await enforceRateLimit(req, reply, "doc-upload", 15, 60_000))) return;

    const user = await resolveSessionUser(db, req);
    if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });

    const filePart = await req.file();
    if (!filePart) {
      return reply.code(400).send({ error: "MISSING_FILE", message: "Attach a PDF file." });
    }

    const rawPdfBytes = await filePart.toBuffer();
    if (rawPdfBytes.subarray(0, 5).toString("ascii") !== "%PDF-") {
      return reply
        .code(400)
        .send({ error: "INVALID_PDF", message: "File is not a valid PDF document." });
    }

    const documentId = crypto.randomUUID();
    const revisionId = crypto.randomUUID();
    const title = (filePart.filename || "Untitled Document.pdf").replace(/\.pdf$/i, "");

    // Production async sandboxed worker path: upload raw PDF & hand off to isolated pdf-worker
    if (pdfQueue.enabled) {
      const storedRaw = await objectStore.putPdf(rawPdfBytes);

      await db.insert(documents).values({
        id: documentId,
        ownerId: user.id,
        title,
        activeRevisionId: revisionId,
        anonymityPolicy: "STANDARD",
        currentCommitSeq: 0,
      });

      await db.insert(documentRevisions).values({
        id: revisionId,
        documentId,
        revisionNumber: 1,
        sha256Hash: storedRaw.sha256,
        storageKey: storedRaw.storageKey,
        byteSize: storedRaw.byteSize,
        pageCount: 1,
        pageDimensions: [],
        status: "PROCESSING",
      });

      await ensureDocumentParticipant(db, {
        documentId,
        userId: user.id,
        role: "OWNER",
        privacyMode: user.defaultPrivacyMode,
      });

      await pdfQueue.enqueue({
        documentId,
        revisionId,
        storageKey: storedRaw.storageKey,
        sha256Hash: storedRaw.sha256,
        enqueuedAt: Date.now(),
      });

      return reply.code(202).send({
        id: documentId,
        title,
        activeRevisionId: revisionId,
        status: "PROCESSING",
      });
    }

    // Inline sanitized ingestion (compact/local mode): strips embedded JS/actions before saving
    let parsedPdf: PDFDocument;
    try {
      parsedPdf = await PDFDocument.load(rawPdfBytes, { ignoreEncryption: false });
    } catch {
      return reply
        .code(400)
        .send({ error: "CORRUPT_OR_ENCRYPTED_PDF", message: "Could not parse PDF." });
    }

    const hadDangerousActions = stripDangerousPdfActions(parsedPdf);
    const bytesToStore = hadDangerousActions ? Buffer.from(await parsedPdf.save()) : rawPdfBytes;

    const stored = await objectStore.putPdf(bytesToStore);
    const pageDimensions = parsedPdf.getPages().map((p) => {
      const { width, height } = p.getSize();
      return { width, height };
    });

    await db.insert(documents).values({
      id: documentId,
      ownerId: user.id,
      title,
      activeRevisionId: revisionId,
      anonymityPolicy: "STANDARD",
      currentCommitSeq: 0,
    });

    await db.insert(documentRevisions).values({
      id: revisionId,
      documentId,
      revisionNumber: 1,
      sha256Hash: stored.sha256,
      storageKey: stored.storageKey,
      byteSize: stored.byteSize,
      pageCount: parsedPdf.getPageCount(),
      pageDimensions,
      status: "READY",
    });

    await ensureDocumentParticipant(db, {
      documentId,
      userId: user.id,
      role: "OWNER",
      privacyMode: user.defaultPrivacyMode,
    });

    return reply.code(201).send({
      id: documentId,
      title,
      activeRevisionId: revisionId,
      status: "READY",
      sanitizedJsActions: hadDangerousActions,
      pageCount: parsedPdf.getPageCount(),
      pageDimensions,
    });
  });

  app.get<{ Params: { docId: string } }>("/api/v1/documents/:docId", async (req, reply) => {
    const user = await resolveSessionUser(db, req);
    if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });

    const { docId } = req.params;
    const [docRow] = await db.select().from(documents).where(eq(documents.id, docId)).limit(1);
    if (!docRow) return reply.code(404).send({ error: "NOT_FOUND" });

    const participant = await requireDocumentMember(docId, user.id, "VIEWER", reply);
    if (!participant) return;

    const [revision] = docRow.activeRevisionId
      ? await db
          .select()
          .from(documentRevisions)
          .where(eq(documentRevisions.id, docRow.activeRevisionId))
          .limit(1)
      : [];

    const directory = await getProjectedDirectoryForDocument(db, docId);

    return {
      document: {
        id: docRow.id,
        title: docRow.title,
        activeRevisionId: docRow.activeRevisionId,
        anonymityPolicy: docRow.anonymityPolicy,
        currentCommitSeq: docRow.currentCommitSeq,
        status: revision?.status ?? "READY",
        pageCount: revision?.pageCount ?? 1,
        pageDimensions: revision?.pageDimensions ?? [],
        byteSize: revision?.byteSize ?? 0,
      },
      me: {
        actorId: participant.actorId,
        role: participant.role,
        privacyMode: participant.privacyMode,
        assignedColor: participant.assignedColor,
        disambiguator: participant.disambiguator,
        fullName: user.fullName,
      },
      directory: directory.profiles,
    };
  });

  app.get<{ Params: { docId: string; revId: string } }>(
    "/api/v1/documents/:docId/revisions/:revId/status",
    async (req, reply) => {
      const user = await resolveSessionUser(db, req);
      if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });

      const participant = await requireDocumentMember(req.params.docId, user.id, "VIEWER", reply);
      if (!participant) return;

      const [rev] = await db
        .select()
        .from(documentRevisions)
        .where(
          and(
            eq(documentRevisions.id, req.params.revId),
            eq(documentRevisions.documentId, req.params.docId)
          )
        )
        .limit(1);
      if (!rev) return reply.code(404).send({ error: "REVISION_NOT_FOUND" });

      return {
        revisionId: rev.id,
        status: rev.status,
        pageCount: rev.pageCount,
        pageDimensions: rev.pageDimensions,
        byteSize: rev.byteSize,
      };
    }
  );

  /**
   * Serves immutable PDF binary with HTTP 206 Partial Content Range streaming
   * gated by strict document participant ACL membership.
   */
  app.get<{ Params: { docId: string; revId: string } }>(
    "/api/v1/documents/:docId/revisions/:revId/file",
    async (req, reply) => {
      const user = await resolveSessionUser(db, req);
      if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });

      const { docId, revId } = req.params;
      const participant = await requireDocumentMember(docId, user.id, "VIEWER", reply);
      if (!participant) return;

      const [rev] = await db
        .select()
        .from(documentRevisions)
        .where(and(eq(documentRevisions.id, revId), eq(documentRevisions.documentId, docId)))
        .limit(1);

      if (!rev) return reply.code(404).send({ error: "REVISION_NOT_FOUND" });
      if (rev.status === "PROCESSING") {
        return reply.code(409).send({
          error: "REVISION_PROCESSING",
          message: "PDF is currently being sanitized by the worker.",
        });
      }

      const totalSize = await objectStore.getSize(rev.storageKey);
      const rangeHeader = req.headers.range;

      reply.header("Accept-Ranges", "bytes");
      reply.header("Content-Type", "application/pdf");
      reply.header("Cache-Control", "private, max-age=3600, immutable");

      if (rangeHeader && rangeHeader.startsWith("bytes=")) {
        const [startStr, endStr] = rangeHeader.replace("bytes=", "").split("-");
        const start = startStr ? parseInt(startStr, 10) : 0;
        const end = endStr ? parseInt(endStr, 10) : Math.min(start + 262_143, totalSize - 1);

        if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= totalSize) {
          return reply.code(416).header("Content-Range", `bytes */${totalSize}`).send();
        }

        const { chunk } = await objectStore.getRange(rev.storageKey, start, end);
        reply.code(206);
        reply.header("Content-Range", `bytes ${start}-${start + chunk.byteLength - 1}/${totalSize}`);
        reply.header("Content-Length", String(chunk.byteLength));
        return reply.send(chunk);
      }

      const full = await objectStore.getBytes(rev.storageKey);
      reply.header("Content-Length", String(full.byteLength));
      return reply.send(full);
    }
  );

  // ==================== REVOCABLE SHARE LINKS (STRICT ACL) ====================

  app.post<{ Params: { docId: string } }>(
    "/api/v1/documents/:docId/share-links",
    async (req, reply) => {
      const user = await resolveSessionUser(db, req);
      if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });

      const me = await requireDocumentMember(req.params.docId, user.id, "OWNER", reply);
      if (!me) return;

      const schema = z.object({
        role: z.enum(["VIEWER", "COMMENTER", "EDITOR"]).default("COMMENTER"),
        expiresInHours: z.number().min(1).max(24 * 90).optional(),
      });
      const parsed = schema.safeParse(req.body ?? {});
      if (!parsed.success) return reply.code(400).send({ error: "INVALID_INPUT" });

      const id = crypto.randomUUID();
      const rawToken = crypto.randomBytes(24).toString("base64url");
      const expiresAt = parsed.data.expiresInHours
        ? new Date(Date.now() + parsed.data.expiresInHours * 3600 * 1000)
        : null;

      await db.insert(documentShareLinks).values({
        id,
        documentId: req.params.docId,
        tokenHash: sha256Hex(rawToken),
        role: parsed.data.role,
        createdByUserId: user.id,
        expiresAt,
      });

      await db.insert(auditLogs).values({
        documentId: req.params.docId,
        realUserId: user.id,
        actorId: me.actorId,
        action: "SHARE_LINK_CREATED",
        metadata: { linkId: id, role: parsed.data.role, expiresAt },
      });

      return reply.code(201).send({
        id,
        token: rawToken, // Returned once at creation time; only SHA-256 hash stored in DB
        role: parsed.data.role,
        expiresAt,
      });
    }
  );

  app.get<{ Params: { docId: string } }>(
    "/api/v1/documents/:docId/share-links",
    async (req, reply) => {
      const user = await resolveSessionUser(db, req);
      if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });

      const me = await requireDocumentMember(req.params.docId, user.id, "OWNER", reply);
      if (!me) return;

      const links = await db
        .select({
          id: documentShareLinks.id,
          role: documentShareLinks.role,
          expiresAt: documentShareLinks.expiresAt,
          revokedAt: documentShareLinks.revokedAt,
          createdAt: documentShareLinks.createdAt,
        })
        .from(documentShareLinks)
        .where(eq(documentShareLinks.documentId, req.params.docId))
        .orderBy(desc(documentShareLinks.createdAt));

      return { shareLinks: links };
    }
  );

  app.delete<{ Params: { docId: string; linkId: string } }>(
    "/api/v1/documents/:docId/share-links/:linkId",
    async (req, reply) => {
      const user = await resolveSessionUser(db, req);
      if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });

      const me = await requireDocumentMember(req.params.docId, user.id, "OWNER", reply);
      if (!me) return;

      await db
        .update(documentShareLinks)
        .set({ revokedAt: new Date() })
        .where(
          and(
            eq(documentShareLinks.id, req.params.linkId),
            eq(documentShareLinks.documentId, req.params.docId)
          )
        );

      await db.insert(auditLogs).values({
        documentId: req.params.docId,
        realUserId: user.id,
        actorId: me.actorId,
        action: "SHARE_LINK_REVOKED",
        metadata: { linkId: req.params.linkId },
      });

      return { ok: true };
    }
  );

  app.post<{ Params: { token: string } }>("/api/v1/share-links/:token/redeem", async (req, reply) => {
    if (!(await enforceRateLimit(req, reply, "share-redeem", 20, 60_000))) return;

    const user = await resolveSessionUser(db, req);
    if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });

    const tokenHash = sha256Hex(req.params.token);
    const [link] = await db
      .select()
      .from(documentShareLinks)
      .where(and(eq(documentShareLinks.tokenHash, tokenHash), isNull(documentShareLinks.revokedAt)))
      .limit(1);

    if (!link) {
      return reply.code(404).send({
        error: "INVALID_OR_REVOKED_LINK",
        message: "This share link is invalid or has been revoked.",
      });
    }

    if (link.expiresAt && new Date(link.expiresAt).getTime() < Date.now()) {
      return reply.code(410).send({
        error: "LINK_EXPIRED",
        message: "This share link has expired.",
      });
    }

    const participant = await ensureDocumentParticipant(db, {
      documentId: link.documentId,
      userId: user.id,
      role: link.role as Role,
    });

    await db.insert(auditLogs).values({
      documentId: link.documentId,
      realUserId: user.id,
      actorId: participant.actorId,
      action: "SHARE_LINK_REDEEMED",
      metadata: { linkId: link.id, grantedRole: participant.role },
    });

    return {
      documentId: link.documentId,
      role: participant.role,
    };
  });

  // ==================== WEBSOCKET SINGLE-USE TICKET ====================

  app.post<{ Params: { docId: string } }>("/api/v1/documents/:docId/ws-ticket", async (req, reply) => {
    const user = await resolveSessionUser(db, req);
    if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });

    const { docId } = req.params;
    const [docRow] = await db.select().from(documents).where(eq(documents.id, docId)).limit(1);
    if (!docRow) return reply.code(404).send({ error: "NOT_FOUND" });

    const participant = await requireDocumentMember(docId, user.id, "VIEWER", reply);
    if (!participant) return;

    const profile = projectParticipantProfile({
      actorId: participant.actorId,
      fullName: user.fullName,
      avatarUrl: user.avatarUrl,
      role: participant.role,
      privacyMode: participant.privacyMode,
      anonymityPolicy: docRow.anonymityPolicy as AnonymityPolicy,
      assignedColor: participant.assignedColor,
      disambiguator: participant.disambiguator,
    });

    const ticket = crypto.randomBytes(24).toString("base64url");
    await ticketStore.issue(
      ticket,
      {
        userId: user.id,
        actorId: participant.actorId,
        documentId: docId,
        role: participant.role,
        privacyMode: participant.privacyMode,
        profile,
      },
      30
    );

    return {
      ticket,
      wsUrl: wsPublicUrl,
      expiresInSeconds: 30,
      selfProfile: profile,
    };
  });

  // ==================== PRIVACY & PARTICIPANT ROUTES ====================

  app.patch<{ Params: { docId: string } }>("/api/v1/documents/:docId/me/privacy", async (req, reply) => {
    const user = await resolveSessionUser(db, req);
    if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });

    const participant = await requireDocumentMember(req.params.docId, user.id, "VIEWER", reply);
    if (!participant) return;

    const schema = z.object({
      privacyMode: PrivacyModeSchema,
      alsoUpdateDefault: z.boolean().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "INVALID_INPUT" });

    const profile = await updateParticipantPrivacyMode(db, backplane, {
      documentId: req.params.docId,
      userId: user.id,
      privacyMode: parsed.data.privacyMode,
      alsoUpdateDefault: parsed.data.alsoUpdateDefault,
    });

    return { privacyMode: parsed.data.privacyMode, projectedProfile: profile };
  });

  app.patch<{ Params: { docId: string } }>(
    "/api/v1/documents/:docId/anonymity-policy",
    async (req, reply) => {
      const user = await resolveSessionUser(db, req);
      if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });

      const schema = z.object({ anonymityPolicy: AnonymityPolicySchema });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: "INVALID_INPUT" });

      const participant = await requireDocumentMember(req.params.docId, user.id, "OWNER", reply);
      if (!participant || !canManageDocument(participant.role)) return;

      if (
        parsed.data.anonymityPolicy === "STRICT_BLIND_REVIEW" &&
        !featureFlags.evaluateAll({ key: user.id }).strictBlindReviewEnabled
      ) {
        return reply.code(403).send({
          error: "FEATURE_DISABLED",
          message: "Strict Blind Review is disabled by feature flag.",
        });
      }

      await db
        .update(documents)
        .set({ anonymityPolicy: parsed.data.anonymityPolicy, updatedAt: new Date() })
        .where(eq(documents.id, req.params.docId));

      const directory = await getProjectedDirectoryForDocument(db, req.params.docId);
      for (const profile of directory.profiles) {
        await backplane.publish(docBackplaneChannel(req.params.docId), {
          kind: "DIRECTORY_EVENT",
          documentId: req.params.docId,
          originNodeId: "api-control-plane",
          event: { type: "DIRECTORY_PATCH", profile },
        });
      }

      return { anonymityPolicy: parsed.data.anonymityPolicy, directory: directory.profiles };
    }
  );

  app.post<{ Params: { docId: string } }>("/api/v1/documents/:docId/participants", async (req, reply) => {
    const user = await resolveSessionUser(db, req);
    if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });

    const me = await requireDocumentMember(req.params.docId, user.id, "OWNER", reply);
    if (!me) return;

    const schema = z.object({
      email: z.string().email(),
      role: RoleSchema,
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "INVALID_INPUT" });

    const [targetUser] = await db
      .select()
      .from(users)
      .where(eq(users.email, parsed.data.email.toLowerCase().trim()))
      .limit(1);
    if (!targetUser) {
      return reply
        .code(404)
        .send({ error: "USER_NOT_FOUND", message: "No user found with that email." });
    }

    const existing = await db
      .select()
      .from(documentParticipants)
      .where(
        and(
          eq(documentParticipants.documentId, req.params.docId),
          eq(documentParticipants.userId, targetUser.id)
        )
      )
      .limit(1);

    if (existing[0]) {
      await db
        .update(documentParticipants)
        .set({ role: parsed.data.role })
        .where(eq(documentParticipants.id, existing[0].id));
    } else {
      await ensureDocumentParticipant(db, {
        documentId: req.params.docId,
        userId: targetUser.id,
        role: parsed.data.role,
      });
    }

    const directory = await getProjectedDirectoryForDocument(db, req.params.docId);
    for (const profile of directory.profiles) {
      await backplane.publish(docBackplaneChannel(req.params.docId), {
        kind: "DIRECTORY_EVENT",
        documentId: req.params.docId,
        originNodeId: "api-control-plane",
        event: { type: "DIRECTORY_PATCH", profile },
      });
    }

    return { directory: directory.profiles };
  });

  // ==================== OCC SUGGESTION ROUTES ====================

  app.post<{ Params: { docId: string } }>("/api/v1/documents/:docId/suggestions", async (req, reply) => {
    const user = await resolveSessionUser(db, req);
    if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });

    const me = await requireDocumentMember(req.params.docId, user.id, "COMMENTER", reply);
    if (!me || !canAnnotate(me.role)) return;

    const schema = z.object({
      id: z.string().min(1),
      revisionId: z.string().uuid(),
      annotationId: z.string().min(1),
      threadId: z.string().min(1),
      pageIndex: z.number().int().min(0),
      startChar: z.number().int().min(0),
      endChar: z.number().int().min(0),
      quads: z.array(z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() })),
      operation: z.enum(["REPLACE", "DELETE", "INSERT"]),
      originalText: z.string(),
      proposedText: z.string(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "INVALID_INPUT", details: parsed.error.flatten() });
    }

    const id = await registerSuggestionMetadata(db, {
      ...parsed.data,
      documentId: req.params.docId,
      authorActorId: me.actorId,
    });

    return reply.code(201).send({ id, status: "PENDING" });
  });

  app.post<{ Params: { docId: string; suggestionId: string } }>(
    "/api/v1/documents/:docId/suggestions/:suggestionId/accept",
    async (req, reply) => {
      const user = await resolveSessionUser(db, req);
      if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });

      const me = await requireDocumentMember(req.params.docId, user.id, "EDITOR", reply);
      if (!me || !canAcceptSuggestions(me.role)) return;

      const body = (req.body as { expectedVersion?: number } | undefined) ?? {};
      try {
        const result = await acceptSuggestionWithOcc(db, backplane, {
          documentId: req.params.docId,
          suggestionId: req.params.suggestionId,
          expectedVersion: body.expectedVersion,
          editorUserId: user.id,
          editorActorId: me.actorId,
        });
        return result;
      } catch (err) {
        if (err instanceof OccConflictError) {
          return reply.code(409).send({
            error: "OCC_CONFLICT",
            message: err.message,
            details: err.details,
          });
        }
        return reply.code(400).send({
          error: "ACCEPT_FAILED",
          message: err instanceof Error ? err.message : "Failed to accept suggestion",
        });
      }
    }
  );

  app.post<{ Params: { docId: string; suggestionId: string } }>(
    "/api/v1/documents/:docId/suggestions/:suggestionId/reject",
    async (req, reply) => {
      const user = await resolveSessionUser(db, req);
      if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });

      const me = await requireDocumentMember(req.params.docId, user.id, "EDITOR", reply);
      if (!me || !canAcceptSuggestions(me.role)) return;

      const result = await rejectSuggestionWithOcc(db, backplane, {
        documentId: req.params.docId,
        suggestionId: req.params.suggestionId,
        editorUserId: user.id,
        editorActorId: me.actorId,
      });
      return result;
    }
  );

  app.get<{ Params: { docId: string } }>("/api/v1/documents/:docId/suggestions", async (req, reply) => {
    const user = await resolveSessionUser(db, req);
    if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });

    const me = await requireDocumentMember(req.params.docId, user.id, "VIEWER", reply);
    if (!me) return;

    const rows = await db
      .select()
      .from(suggestions)
      .where(eq(suggestions.documentId, req.params.docId));
    return { suggestions: rows };
  });

  // ==================== AUDIT LOG & EXPORT ROUTES ====================

  app.get<{ Params: { docId: string } }>("/api/v1/documents/:docId/audit-logs", async (req, reply) => {
    const user = await resolveSessionUser(db, req);
    if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });

    const me = await requireDocumentMember(req.params.docId, user.id, "OWNER", reply);
    if (!me) return;

    const [docRow] = await db
      .select()
      .from(documents)
      .where(eq(documents.id, req.params.docId))
      .limit(1);

    const isBlind = docRow?.anonymityPolicy === "STRICT_BLIND_REVIEW";
    const rows = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.documentId, req.params.docId))
      .orderBy(desc(auditLogs.createdAt))
      .limit(100);

    return {
      anonymityPolicy: docRow?.anonymityPolicy ?? "STANDARD",
      logs: rows.map((r) => ({
        id: r.id,
        actorId: r.actorId,
        realUserId: isBlind ? null : r.realUserId,
        action: r.action,
        metadata: r.metadata,
        createdAt: r.createdAt,
      })),
    };
  });

  app.get<{ Params: { docId: string }; Querystring: { mode?: string } }>(
    "/api/v1/documents/:docId/export",
    async (req, reply) => {
      const user = await resolveSessionUser(db, req);
      if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });

      const me = await requireDocumentMember(req.params.docId, user.id, "VIEWER", reply);
      if (!me) return;

      const mode = req.query.mode === "flattened" ? "flattened" : "annotated";
      if (
        mode === "flattened" &&
        !featureFlags.evaluateAll({ key: user.id }).flattenedPdfExportEnabled
      ) {
        return reply.code(403).send({
          error: "FEATURE_DISABLED",
          message: "Flattened PDF export is disabled by feature flag.",
        });
      }

      const { bytes, filename } = await exportCollaborativePdf(
        db,
        objectStore,
        req.params.docId,
        mode
      );

      reply.header("Content-Type", "application/pdf");
      reply.header("Content-Disposition", `attachment; filename="${filename}"`);
      return reply.send(bytes);
    }
  );

  return app;
}
