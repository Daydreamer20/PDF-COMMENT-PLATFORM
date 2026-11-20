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
  asc,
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
  defaultDocumentRoleForSystemRole,
  EvaluatorAreaSchema,
  getEvaluatorAreaMeta,
  PrivacyModeSchema,
  RoleSchema,
  SystemRoleSchema,
  type AnonymityPolicy,
  type EvaluatorArea,
  type RevisionSummary,
  type Role,
  type SystemRole,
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
  computeInlinePdfPageHashes,
  diffPageHashes,
  NoopPdfIngestQueue,
  parsePageRangeSpec,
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

  const app = Fastify({ logger: false, trustProxy: true, bodyLimit: 150 * 1024 * 1024 });

  await app.register(cors, {
    origin: options.corsOrigin ?? parseCorsOriginEnv(process.env.CORS_ORIGIN),
    credentials: true,
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "x-session-token", "Range"],
    maxAge: 86400,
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
  await app.register(multipart, { limits: { fileSize: 150 * 1024 * 1024 } });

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
        message: "Too many requests. Please wait before trying again.",
        retryAfterSeconds: retryAfterSec,
      });
      return false;
    }
    return true;
  };

  const requireSystemAdmin = async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await resolveSessionUser(db, req);
    if (!user) {
      void reply.code(401).send({ error: "UNAUTHENTICATED" });
      return null;
    }
    if (user.systemRole !== "SYSTEM_ADMIN") {
      void reply.code(403).send({
        error: "ADMIN_REQUIRED",
        message: "Only a System Administrator can perform this action.",
      });
      return null;
    }
    return user;
  };

  /**
   * Strict document ACL gate: verifies explicit membership in `document_participants`
   * (or grants SYSTEM_ADMIN administrative oversight as OWNER).
   */
  const requireDocumentMember = async (
    docId: string,
    userId: string,
    systemRole: SystemRole,
    minRole: Role = "VIEWER",
    reply: FastifyReply
  ) => {
    let participant = await getDocumentParticipant(db, docId, userId);
    if (!participant && systemRole === "SYSTEM_ADMIN") {
      participant = await ensureDocumentParticipant(db, {
        documentId: docId,
        userId,
        role: "OWNER",
      });
    }
    if (!participant) {
      void reply.code(403).send({
        error: "ACCESS_DENIED",
        message:
          "You are not assigned to this learning resource. Request access from the Owner or System Administrator.",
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
    platform: "LRQAS",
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

  // ==================== AUTH ROUTES (NO SELF-REGISTRATION, NO DEMO LOGIN) ====================

  app.post("/api/v1/auth/login", async (req, reply) => {
    const authLimit = Number(process.env.AUTH_RATE_LIMIT_PER_MIN ?? 20);
    if (!(await enforceRateLimit(req, reply, "auth-login", authLimit, 60_000))) return;

    const schema = z.object({
      email: z.string().email(),
      password: z.string().min(1),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "INVALID_INPUT", message: "Enter a valid email and password." });
    }

    const email = parsed.data.email.toLowerCase().trim();
    const [user] = await db.select().from(users).where(eq(users.email, email)).limit(1);
    if (!user || !verifyPassword(parsed.data.password, user.passwordHash)) {
      return reply
        .code(401)
        .send({ error: "INVALID_CREDENTIALS", message: "Invalid email address or password." });
    }

    if (!user.isActive) {
      return reply.code(403).send({
        error: "ACCOUNT_SUSPENDED",
        message: "This account has been suspended. Contact the System Administrator.",
      });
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
        systemRole: user.systemRole,
        evaluatorArea: (user.evaluatorArea as EvaluatorArea | null) ?? null,
        isActive: user.isActive,
        mustChangePassword: user.mustChangePassword,
        defaultPrivacyMode: user.defaultPrivacyMode,
      },
    };
  });

  app.post("/api/v1/auth/change-password", async (req, reply) => {
    if (!(await enforceRateLimit(req, reply, "auth-change-pw", 10, 60_000))) return;

    const user = await resolveSessionUser(db, req);
    if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });

    const schema = z.object({
      currentPassword: z.string().min(1),
      newPassword: z.string().min(12).max(128),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "INVALID_INPUT",
        message: "New password must be at least 12 characters.",
      });
    }

    const [row] = await db.select().from(users).where(eq(users.id, user.id)).limit(1);
    if (!row || !verifyPassword(parsed.data.currentPassword, row.passwordHash)) {
      return reply.code(401).send({
        error: "INVALID_CREDENTIALS",
        message: "Current password is incorrect.",
      });
    }

    await db
      .update(users)
      .set({
        passwordHash: hashPassword(parsed.data.newPassword),
        mustChangePassword: false,
      })
      .where(eq(users.id, user.id));

    return { ok: true };
  });

  app.post("/api/v1/auth/password-reset/request", async (req, reply) => {
    if (!(await enforceRateLimit(req, reply, "auth-pw-reset", 10, 60_000))) return;

    const schema = z.object({ email: z.string().email() });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "INVALID_INPUT" });

    const email = parsed.data.email.toLowerCase().trim();
    const [user] = await db.select().from(users).where(eq(users.email, email)).limit(1);

    if (!user || !user.isActive) {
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
      ...(process.env.NODE_ENV === "test" ? { devResetToken: rawToken } : {}),
    };
  });

  app.post("/api/v1/auth/password-reset/confirm", async (req, reply) => {
    if (!(await enforceRateLimit(req, reply, "auth-pw-confirm", 10, 60_000))) return;

    const schema = z.object({
      token: z.string().min(16),
      newPassword: z.string().min(12).max(128),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "INVALID_INPUT",
        message: "Password must be at least 12 characters.",
      });
    }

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
      .set({ passwordHash: hashPassword(parsed.data.newPassword), mustChangePassword: false })
      .where(eq(users.id, row.userId));

    await db
      .update(passwordResetTokens)
      .set({ usedAt: new Date() })
      .where(eq(passwordResetTokens.id, row.id));

    await db.delete(sessions).where(eq(sessions.userId, row.userId));

    return { ok: true };
  });

  app.post("/api/v1/auth/logout", async (req, reply) => {
    const cookieToken = req.cookies?.["lrqas_session"];
    const headerToken = req.headers["x-session-token"];
    const sid =
      typeof headerToken === "string" && headerToken
        ? headerToken
        : typeof cookieToken === "string" && cookieToken
          ? cookieToken
          : null;
    if (sid) {
      await db.delete(sessions).where(eq(sessions.id, sid));
    }
    clearSessionCookie(reply);
    return { ok: true };
  });

  app.get("/api/v1/auth/me", async (req, reply) => {
    const user = await resolveSessionUser(db, req);
    if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });
    return { user };
  });

  // ==================== SYSTEM ADMIN USER PROVISIONING & ROLE TAGGING ====================

  app.get("/api/v1/admin/users", async (req, reply) => {
    const admin = await requireSystemAdmin(req, reply);
    if (!admin) return;

    const rows = await db
      .select({
        id: users.id,
        email: users.email,
        fullName: users.fullName,
        systemRole: users.systemRole,
        evaluatorArea: users.evaluatorArea,
        isActive: users.isActive,
        mustChangePassword: users.mustChangePassword,
        defaultPrivacyMode: users.defaultPrivacyMode,
        createdAt: users.createdAt,
      })
      .from(users)
      .orderBy(asc(users.createdAt));

    return { users: rows };
  });

  app.post("/api/v1/admin/users", async (req, reply) => {
    const admin = await requireSystemAdmin(req, reply);
    if (!admin) return;

    const schema = z.object({
      email: z.string().email(),
      fullName: z.string().min(2).max(120),
      password: z.string().min(12).max(128),
      systemRole: SystemRoleSchema,
      evaluatorArea: EvaluatorAreaSchema.nullable().optional(),
      defaultPrivacyMode: PrivacyModeSchema.optional(),
      mustChangePassword: z.boolean().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "INVALID_INPUT",
        message: "Provide valid name, email, role tag, and a password of at least 12 characters.",
        details: parsed.error.flatten(),
      });
    }

    const email = parsed.data.email.toLowerCase().trim();
    const existing = await db.select().from(users).where(eq(users.email, email)).limit(1);
    if (existing[0]) {
      return reply
        .code(409)
        .send({ error: "EMAIL_EXISTS", message: "A user with that email already exists." });
    }

    const id = crypto.randomUUID();
    const defaultPrivacyMode =
      parsed.data.defaultPrivacyMode ??
      (parsed.data.systemRole === "EVALUATOR" ? "INITIALS_ONLY" : "FULL_NAME");
    const mustChangePassword = parsed.data.mustChangePassword ?? true;
    const evaluatorArea =
      parsed.data.systemRole === "EVALUATOR" ? (parsed.data.evaluatorArea ?? null) : null;

    await db.insert(users).values({
      id,
      email,
      passwordHash: hashPassword(parsed.data.password),
      fullName: parsed.data.fullName.trim(),
      avatarUrl: null,
      systemRole: parsed.data.systemRole,
      evaluatorArea,
      isActive: true,
      mustChangePassword,
      defaultPrivacyMode,
    });

    return reply.code(201).send({
      user: {
        id,
        email,
        fullName: parsed.data.fullName.trim(),
        systemRole: parsed.data.systemRole,
        evaluatorArea,
        isActive: true,
        mustChangePassword,
        defaultPrivacyMode,
      },
    });
  });

  app.patch<{ Params: { userId: string } }>("/api/v1/admin/users/:userId", async (req, reply) => {
    const admin = await requireSystemAdmin(req, reply);
    if (!admin) return;

    const schema = z.object({
      fullName: z.string().min(2).max(120).optional(),
      systemRole: SystemRoleSchema.optional(),
      evaluatorArea: EvaluatorAreaSchema.nullable().optional(),
      isActive: z.boolean().optional(),
      defaultPrivacyMode: PrivacyModeSchema.optional(),
      temporaryPassword: z.string().min(12).max(128).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "INVALID_INPUT", details: parsed.error.flatten() });
    }

    const { userId } = req.params;
    const [target] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!target) return reply.code(404).send({ error: "USER_NOT_FOUND" });

    if (userId === admin.id && parsed.data.isActive === false) {
      return reply.code(400).send({
        error: "CANNOT_SUSPEND_SELF",
        message: "You cannot suspend your own System Administrator account.",
      });
    }
    if (userId === admin.id && parsed.data.systemRole && parsed.data.systemRole !== "SYSTEM_ADMIN") {
      return reply.code(400).send({
        error: "CANNOT_DEMOTE_SELF",
        message: "You cannot remove your own System Administrator role.",
      });
    }

    const nextRole = parsed.data.systemRole ?? (target.systemRole as SystemRole);
    const updates: Partial<typeof users.$inferInsert> = {};
    if (parsed.data.fullName !== undefined) updates.fullName = parsed.data.fullName.trim();
    if (parsed.data.systemRole !== undefined) updates.systemRole = parsed.data.systemRole;
    if (parsed.data.evaluatorArea !== undefined) {
      updates.evaluatorArea = nextRole === "EVALUATOR" ? parsed.data.evaluatorArea : null;
    } else if (parsed.data.systemRole !== undefined && parsed.data.systemRole !== "EVALUATOR") {
      updates.evaluatorArea = null;
    }
    if (parsed.data.isActive !== undefined) updates.isActive = parsed.data.isActive;
    if (parsed.data.defaultPrivacyMode !== undefined) {
      updates.defaultPrivacyMode = parsed.data.defaultPrivacyMode;
    }
    if (parsed.data.temporaryPassword !== undefined) {
      updates.passwordHash = hashPassword(parsed.data.temporaryPassword);
      updates.mustChangePassword = true;
    }

    if (Object.keys(updates).length > 0) {
      await db.update(users).set(updates).where(eq(users.id, userId));
    }

    // Sync assignedColor & live WebSocket directory across active documents when evaluatorArea changes
    if (updates.evaluatorArea !== undefined) {
      const areaMeta = getEvaluatorAreaMeta(updates.evaluatorArea);
      const participations = await db
        .select()
        .from(documentParticipants)
        .where(eq(documentParticipants.userId, userId));

      if (areaMeta) {
        await db
          .update(documentParticipants)
          .set({ assignedColor: areaMeta.accentHex })
          .where(eq(documentParticipants.userId, userId));
      }

      for (const p of participations) {
        const dir = await getProjectedDirectoryForDocument(db, p.documentId);
        const selfProfile = dir.profiles.find((prof) => prof.actorId === p.actorId);
        if (selfProfile) {
          await backplane.publish(docBackplaneChannel(p.documentId), {
            kind: "DIRECTORY_EVENT",
            documentId: p.documentId,
            originNodeId: "api-control-plane",
            event: { type: "DIRECTORY_PATCH", profile: selfProfile },
          });
        }
      }
    }

    // Revoke all active sessions if user was suspended or had password reset by admin
    if (parsed.data.isActive === false || parsed.data.temporaryPassword !== undefined) {
      await db.delete(sessions).where(eq(sessions.userId, userId));
    }

    const [updated] = await db
      .select({
        id: users.id,
        email: users.email,
        fullName: users.fullName,
        systemRole: users.systemRole,
        evaluatorArea: users.evaluatorArea,
        isActive: users.isActive,
        mustChangePassword: users.mustChangePassword,
        defaultPrivacyMode: users.defaultPrivacyMode,
        createdAt: users.createdAt,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    return { user: updated };
  });

  app.delete<{ Params: { userId: string } }>("/api/v1/admin/users/:userId", async (req, reply) => {
    const admin = await requireSystemAdmin(req, reply);
    if (!admin) return;

    if (req.params.userId === admin.id) {
      return reply.code(400).send({
        error: "CANNOT_DELETE_SELF",
        message: "You cannot delete your own System Administrator account.",
      });
    }

    await db.delete(users).where(eq(users.id, req.params.userId));
    return { ok: true };
  });

  /**
   * Directory of active personnel (Evaluators, Authors, Editors, Admins) for
   * assigning reviewers to learning resource PDFs.
   */
  app.get("/api/v1/directory/users", async (req, reply) => {
    const user = await resolveSessionUser(db, req);
    if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });

    if (user.systemRole === "EVALUATOR") {
      return reply.code(403).send({
        error: "FORBIDDEN",
        message: "Only System Administrators, Authors, and Editors can browse the personnel directory.",
      });
    }

    const rows = await db
      .select({
        id: users.id,
        email: users.email,
        fullName: users.fullName,
        systemRole: users.systemRole,
        evaluatorArea: users.evaluatorArea,
      })
      .from(users)
      .where(eq(users.isActive, true))
      .orderBy(asc(users.fullName));

    return { users: rows };
  });

  // ==================== LEARNING RESOURCE DOCUMENTS ROUTES ====================

  const listDocumentParticipantsDetailed = async (docId: string) => {
    const [docRow] = await db
      .select({ ownerId: documents.ownerId })
      .from(documents)
      .where(eq(documents.id, docId))
      .limit(1);

    const rows = await db
      .select({
        userId: documentParticipants.userId,
        actorId: documentParticipants.actorId,
        role: documentParticipants.role,
        privacyMode: documentParticipants.privacyMode,
        assignedAt: documentParticipants.createdAt,
        email: users.email,
        fullName: users.fullName,
        systemRole: users.systemRole,
        evaluatorArea: users.evaluatorArea,
      })
      .from(documentParticipants)
      .innerJoin(users, eq(documentParticipants.userId, users.id))
      .where(eq(documentParticipants.documentId, docId))
      .orderBy(asc(users.fullName));

    const areaRank: Record<string, number> = {
      AREA_1: 1,
      AREA_2: 2,
      AREA_3: 3,
      AREA_4: 4,
    };
    const roleGroupRank = (sysRole: string, docRole: string): number => {
      if (docRole === "OWNER" || sysRole === "SYSTEM_ADMIN") return 0;
      if (sysRole === "EVALUATOR") return 1;
      return 2;
    };

    return rows
      .map((r) => ({
        userId: r.userId,
        actorId: r.actorId,
        email: r.email,
        fullName: r.fullName,
        systemRole: r.systemRole as SystemRole,
        evaluatorArea: (r.evaluatorArea as EvaluatorArea | null) ?? null,
        role: r.role as Role,
        privacyMode: r.privacyMode as "FULL_NAME" | "INITIALS_ONLY",
        isOwner: docRow?.ownerId === r.userId,
        assignedAt: new Date(r.assignedAt).toISOString(),
      }))
      .sort((a, b) => {
        const gDiff = roleGroupRank(a.systemRole, a.role) - roleGroupRank(b.systemRole, b.role);
        if (gDiff !== 0) return gDiff;
        const aArea = a.evaluatorArea ? (areaRank[a.evaluatorArea] ?? 9) : 9;
        const bArea = b.evaluatorArea ? (areaRank[b.evaluatorArea] ?? 9) : 9;
        if (aArea !== bArea) return aArea - bArea;
        return a.fullName.localeCompare(b.fullName);
      });
  };

  app.get("/api/v1/documents", async (req, reply) => {
    const user = await resolveSessionUser(db, req);
    if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });

    // Compute per-document assigned personnel counts & Evaluator Area breakdown
    const allPartStats = await db
      .select({
        documentId: documentParticipants.documentId,
        userId: documentParticipants.userId,
        systemRole: users.systemRole,
        evaluatorArea: users.evaluatorArea,
      })
      .from(documentParticipants)
      .innerJoin(users, eq(documentParticipants.userId, users.id));

    const statsByDoc = new Map<
      string,
      {
        total: number;
        evaluators: number;
        AREA_1: number;
        AREA_2: number;
        AREA_3: number;
        AREA_4: number;
      }
    >();
    for (const row of allPartStats) {
      const cur = statsByDoc.get(row.documentId) ?? {
        total: 0,
        evaluators: 0,
        AREA_1: 0,
        AREA_2: 0,
        AREA_3: 0,
        AREA_4: 0,
      };
      cur.total += 1;
      if (row.systemRole === "EVALUATOR") {
        cur.evaluators += 1;
        if (
          row.evaluatorArea === "AREA_1" ||
          row.evaluatorArea === "AREA_2" ||
          row.evaluatorArea === "AREA_3" ||
          row.evaluatorArea === "AREA_4"
        ) {
          cur[row.evaluatorArea] += 1;
        }
      }
      statsByDoc.set(row.documentId, cur);
    }

    const emptyStats = { total: 0, evaluators: 0, AREA_1: 0, AREA_2: 0, AREA_3: 0, AREA_4: 0 };

    // System Administrators can oversee all learning resources across LRQAS
    if (user.systemRole === "SYSTEM_ADMIN") {
      const allDocs = await db
        .select({
          id: documents.id,
          title: documents.title,
          activeRevisionId: documents.activeRevisionId,
          anonymityPolicy: documents.anonymityPolicy,
          currentCommitSeq: documents.currentCommitSeq,
          updatedAt: documents.updatedAt,
          createdAt: documents.createdAt,
        })
        .from(documents)
        .orderBy(desc(documents.updatedAt));

      const myParts = await db
        .select()
        .from(documentParticipants)
        .where(eq(documentParticipants.userId, user.id));
      const partMap = new Map(myParts.map((p) => [p.documentId, p]));

      return {
        documents: allDocs.map((d) => {
          const p = partMap.get(d.id);
          return {
            ...d,
            role: (p?.role as Role) ?? "OWNER",
            privacyMode: p?.privacyMode ?? user.defaultPrivacyMode,
            actorId: p?.actorId ?? null,
            assignedStats: statsByDoc.get(d.id) ?? emptyStats,
          };
        }),
      };
    }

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

    return {
      documents: rows.map((r) => ({
        ...r,
        assignedStats: statsByDoc.get(r.id) ?? emptyStats,
      })),
    };
  });

  app.post("/api/v1/documents", async (req, reply) => {
    if (!(await enforceRateLimit(req, reply, "doc-upload", 15, 60_000))) return;

    const user = await resolveSessionUser(db, req);
    if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });

    if (user.systemRole === "EVALUATOR") {
      return reply.code(403).send({
        error: "UPLOAD_FORBIDDEN",
        message: "Evaluators cannot upload new learning resources. Contact an Author, Editor, or System Admin.",
      });
    }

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
    const title = (filePart.filename || "Untitled Learning Resource.pdf").replace(/\.pdf$/i, "");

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
        publishedAt: new Date(),
        releaseNote: "Initial upload",
        changedPages: [],
        pageHashes: [],
        uploadedByUserId: user.id,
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
    const pageHashes = computeInlinePdfPageHashes(parsedPdf);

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
      publishedAt: new Date(),
      releaseNote: "Initial upload",
      changedPages: [],
      pageHashes,
      uploadedByUserId: user.id,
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

  const serializeRevision = (row: typeof documentRevisions.$inferSelect): RevisionSummary => ({
    id: row.id,
    revisionNumber: row.revisionNumber,
    status: (row.status as "PROCESSING" | "READY" | "FAILED") ?? "READY",
    isPublished: row.publishedAt !== null || row.revisionNumber === 1,
    publishedAt: row.publishedAt ? new Date(row.publishedAt).toISOString() : null,
    releaseNote: row.releaseNote ?? null,
    changedPages: Array.isArray(row.changedPages)
      ? (row.changedPages as number[]).map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0)
      : [],
    pageCount: row.pageCount,
    pageDimensions: Array.isArray(row.pageDimensions)
      ? (row.pageDimensions as Array<{ width: number; height: number }>)
      : [],
    byteSize: row.byteSize,
    createdAt: new Date(row.createdAt).toISOString(),
  });

  const canManageRevisions = (systemRole: SystemRole, docRole: Role): boolean =>
    systemRole !== "EVALUATOR" || canAcceptSuggestions(docRole);

  app.get<{ Params: { docId: string } }>("/api/v1/documents/:docId", async (req, reply) => {
    const user = await resolveSessionUser(db, req);
    if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });

    const { docId } = req.params;
    const [docRow] = await db.select().from(documents).where(eq(documents.id, docId)).limit(1);
    if (!docRow) return reply.code(404).send({ error: "NOT_FOUND" });

    const participant = await requireDocumentMember(docId, user.id, user.systemRole, "VIEWER", reply);
    if (!participant) return;

    const allRevisions = await db
      .select()
      .from(documentRevisions)
      .where(eq(documentRevisions.documentId, docId))
      .orderBy(asc(documentRevisions.revisionNumber));

    const includeDrafts = canManageRevisions(user.systemRole, participant.role);
    const visibleRevisions = allRevisions
      .map(serializeRevision)
      .filter((r) => includeDrafts || r.isPublished);

    const activeRevRow =
      allRevisions.find((r) => r.id === docRow.activeRevisionId) ??
      allRevisions.filter((r) => r.publishedAt !== null || r.revisionNumber === 1).at(-1) ??
      allRevisions[0];

    const directory = await getProjectedDirectoryForDocument(db, docId);

    return {
      document: {
        id: docRow.id,
        title: docRow.title,
        activeRevisionId: activeRevRow?.id ?? docRow.activeRevisionId,
        anonymityPolicy: docRow.anonymityPolicy,
        currentCommitSeq: docRow.currentCommitSeq,
        status: activeRevRow?.status ?? "READY",
        pageCount: activeRevRow?.pageCount ?? 1,
        pageDimensions: activeRevRow?.pageDimensions ?? [],
        byteSize: activeRevRow?.byteSize ?? 0,
      },
      revisions: visibleRevisions,
      me: {
        actorId: participant.actorId,
        role: participant.role,
        systemRole: user.systemRole,
        evaluatorArea: user.evaluatorArea,
        privacyMode: participant.privacyMode,
        assignedColor: participant.assignedColor,
        disambiguator: participant.disambiguator,
        fullName: user.fullName,
      },
      directory: directory.profiles,
    };
  });

  app.get<{ Params: { docId: string } }>("/api/v1/documents/:docId/revisions", async (req, reply) => {
    const user = await resolveSessionUser(db, req);
    if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });

    const participant = await requireDocumentMember(
      req.params.docId,
      user.id,
      user.systemRole,
      "VIEWER",
      reply
    );
    if (!participant) return;

    const allRevisions = await db
      .select()
      .from(documentRevisions)
      .where(eq(documentRevisions.documentId, req.params.docId))
      .orderBy(asc(documentRevisions.revisionNumber));

    const includeDrafts = canManageRevisions(user.systemRole, participant.role);
    return {
      revisions: allRevisions
        .map(serializeRevision)
        .filter((r) => includeDrafts || r.isPublished),
    };
  });

  /**
   * Upload a new DRAFT revision (either a full revised PDF or specific replacement page(s)).
   * Drafts remain invisible to Evaluators until explicitly published by an Editor / Owner / Admin.
   */
  app.post<{ Params: { docId: string } }>("/api/v1/documents/:docId/revisions", async (req, reply) => {
    if (!(await enforceRateLimit(req, reply, "doc-revision-upload", 15, 60_000))) return;

    const user = await resolveSessionUser(db, req);
    if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });

    if (user.systemRole === "EVALUATOR") {
      return reply.code(403).send({
        error: "REVISION_UPLOAD_FORBIDDEN",
        message: "Only Authors, Editors, and System Administrators can upload PDF revisions.",
      });
    }

    const { docId } = req.params;
    const participant = await requireDocumentMember(docId, user.id, user.systemRole, "EDITOR", reply);
    if (!participant) return;

    let rawUploadedPdf: Buffer | null = null;
    let mode: "full" | "pages" = "full";
    let targetPagesSpec = "";
    let releaseNote = "";

    for await (const part of req.parts()) {
      if (part.type === "file") {
        rawUploadedPdf = await part.toBuffer();
      } else {
        const val = String(part.value ?? "").trim();
        if (part.fieldname === "mode" && (val === "full" || val === "pages")) {
          mode = val;
        } else if (part.fieldname === "targetPages") {
          targetPagesSpec = val;
        } else if (part.fieldname === "releaseNote") {
          releaseNote = val.slice(0, 500);
        }
      }
    }

    if (!rawUploadedPdf) {
      return reply.code(400).send({ error: "MISSING_FILE", message: "Attach a PDF file." });
    }
    if (rawUploadedPdf.subarray(0, 5).toString("ascii") !== "%PDF-") {
      return reply
        .code(400)
        .send({ error: "INVALID_PDF", message: "Uploaded file is not a valid PDF document." });
    }

    const existingRevs = await db
      .select()
      .from(documentRevisions)
      .where(eq(documentRevisions.documentId, docId))
      .orderBy(asc(documentRevisions.revisionNumber));

    const latestRev = existingRevs.at(-1);
    if (!latestRev) {
      return reply.code(404).send({ error: "BASE_REVISION_NOT_FOUND" });
    }
    if (latestRev.status !== "READY") {
      return reply.code(409).send({
        error: "PREVIOUS_REVISION_PROCESSING",
        message: "Wait until the current revision finishes processing before uploading a new one.",
      });
    }

    let finalPdfBytes = rawUploadedPdf;
    let explicitChangedPages: number[] | null = null;

    if (mode === "pages") {
      let targetIndices: number[];
      try {
        targetIndices = parsePageRangeSpec(targetPagesSpec, latestRev.pageCount);
      } catch (err) {
        return reply.code(400).send({
          error: "INVALID_PAGE_RANGE",
          message: err instanceof Error ? err.message : "Invalid page range specification.",
        });
      }

      let replacementDoc: PDFDocument;
      try {
        replacementDoc = await PDFDocument.load(rawUploadedPdf, { ignoreEncryption: false });
      } catch {
        return reply.code(400).send({
          error: "CORRUPT_OR_ENCRYPTED_PDF",
          message: "Could not parse the replacement pages PDF.",
        });
      }

      if (replacementDoc.getPageCount() !== targetIndices.length) {
        return reply.code(400).send({
          error: "PAGE_COUNT_MISMATCH",
          message: `You specified ${targetIndices.length} target page(s) (${targetPagesSpec}), but the uploaded PDF has ${replacementDoc.getPageCount()} page(s).`,
        });
      }

      // Splice replacement page(s) into a fresh copy of the latest revision so every
      // untouched page stays byte-identical and preserves its exact geometry.
      const baseBytes = await objectStore.getBytes(latestRev.storageKey);
      const baseDoc = await PDFDocument.load(baseBytes, { ignoreEncryption: false });
      const mergedDoc = await PDFDocument.create();
      const replaceMap = new Map<number, number>();
      targetIndices.forEach((targetIdx, srcIdx) => replaceMap.set(targetIdx, srcIdx));

      for (let i = 0; i < baseDoc.getPageCount(); i++) {
        const replacementSrcIdx = replaceMap.get(i);
        if (replacementSrcIdx !== undefined) {
          const [copied] = await mergedDoc.copyPages(replacementDoc, [replacementSrcIdx]);
          mergedDoc.addPage(copied);
        } else {
          const [copied] = await mergedDoc.copyPages(baseDoc, [i]);
          mergedDoc.addPage(copied);
        }
      }

      stripDangerousPdfActions(mergedDoc);
      finalPdfBytes = Buffer.from(await mergedDoc.save());
      explicitChangedPages = [...targetIndices].sort((a, b) => a - b);
    }

    const newRevisionId = crypto.randomUUID();
    const nextRevisionNumber = latestRev.revisionNumber + 1;

    if (pdfQueue.enabled) {
      const storedRaw = await objectStore.putPdf(finalPdfBytes);

      await db.insert(documentRevisions).values({
        id: newRevisionId,
        documentId: docId,
        revisionNumber: nextRevisionNumber,
        sha256Hash: storedRaw.sha256,
        storageKey: storedRaw.storageKey,
        byteSize: storedRaw.byteSize,
        pageCount: latestRev.pageCount,
        pageDimensions: latestRev.pageDimensions,
        status: "PROCESSING",
        publishedAt: null, // Draft until Editor publishes
        releaseNote: releaseNote || null,
        changedPages: explicitChangedPages ?? [],
        pageHashes: [],
        uploadedByUserId: user.id,
      });

      await pdfQueue.enqueue({
        documentId: docId,
        revisionId: newRevisionId,
        storageKey: storedRaw.storageKey,
        sha256Hash: storedRaw.sha256,
        previousRevisionId: latestRev.id,
        explicitChangedPages,
        enqueuedAt: Date.now(),
      });

      await db.insert(auditLogs).values({
        documentId: docId,
        realUserId: user.id,
        actorId: participant.actorId,
        action: "REVISION_UPLOADED_DRAFT",
        metadata: {
          revisionId: newRevisionId,
          revisionNumber: nextRevisionNumber,
          mode,
          targetPages: targetPagesSpec || null,
          releaseNote: releaseNote || null,
        },
      });

      const [inserted] = await db
        .select()
        .from(documentRevisions)
        .where(eq(documentRevisions.id, newRevisionId))
        .limit(1);

      return reply.code(202).send({ revision: serializeRevision(inserted!) });
    }

    // Inline processing mode (local dev / automated test suite)
    let parsedPdf: PDFDocument;
    try {
      parsedPdf = await PDFDocument.load(finalPdfBytes, { ignoreEncryption: false });
    } catch {
      return reply
        .code(400)
        .send({ error: "CORRUPT_OR_ENCRYPTED_PDF", message: "Could not parse PDF." });
    }

    const hadDangerousActions = stripDangerousPdfActions(parsedPdf);
    const bytesToStore = hadDangerousActions ? Buffer.from(await parsedPdf.save()) : finalPdfBytes;
    const stored = await objectStore.putPdf(bytesToStore);
    const pageDimensions = parsedPdf.getPages().map((p) => {
      const { width, height } = p.getSize();
      return { width, height };
    });
    const nextHashes = computeInlinePdfPageHashes(parsedPdf);
    const prevHashes = Array.isArray(latestRev.pageHashes)
      ? (latestRev.pageHashes as string[])
      : [];
    const changedPages = explicitChangedPages ?? diffPageHashes(prevHashes, nextHashes);

    await db.insert(documentRevisions).values({
      id: newRevisionId,
      documentId: docId,
      revisionNumber: nextRevisionNumber,
      sha256Hash: stored.sha256,
      storageKey: stored.storageKey,
      byteSize: stored.byteSize,
      pageCount: parsedPdf.getPageCount(),
      pageDimensions,
      status: "READY",
      publishedAt: null, // Draft until Editor publishes
      releaseNote: releaseNote || null,
      changedPages,
      pageHashes: nextHashes,
      uploadedByUserId: user.id,
    });

    await db.insert(auditLogs).values({
      documentId: docId,
      realUserId: user.id,
      actorId: participant.actorId,
      action: "REVISION_UPLOADED_DRAFT",
      metadata: {
        revisionId: newRevisionId,
        revisionNumber: nextRevisionNumber,
        mode,
        changedPages,
        releaseNote: releaseNote || null,
      },
    });

    const [inserted] = await db
      .select()
      .from(documentRevisions)
      .where(eq(documentRevisions.id, newRevisionId))
      .limit(1);

    return reply.code(201).send({ revision: serializeRevision(inserted!) });
  });

  /**
   * Editor / Owner / System Admin publishes a READY draft revision to Evaluators.
   * Broadcasts a non-disruptive REVISION_PUBLISHED event to live WebSocket sessions.
   */
  app.post<{ Params: { docId: string; revId: string } }>(
    "/api/v1/documents/:docId/revisions/:revId/publish",
    async (req, reply) => {
      const user = await resolveSessionUser(db, req);
      if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });

      if (user.systemRole === "EVALUATOR") {
        return reply.code(403).send({
          error: "PUBLISH_FORBIDDEN",
          message: "Only Editors, Authors with editor access, or System Administrators can publish revisions.",
        });
      }

      const { docId, revId } = req.params;
      const participant = await requireDocumentMember(docId, user.id, user.systemRole, "EDITOR", reply);
      if (!participant || !canAcceptSuggestions(participant.role)) return;

      const [rev] = await db
        .select()
        .from(documentRevisions)
        .where(and(eq(documentRevisions.id, revId), eq(documentRevisions.documentId, docId)))
        .limit(1);
      if (!rev) return reply.code(404).send({ error: "REVISION_NOT_FOUND" });

      if (rev.status !== "READY") {
        return reply.code(409).send({
          error: "REVISION_NOT_READY",
          message: "Wait until PDF processing finishes before publishing this revision.",
        });
      }

      const publishedAt = rev.publishedAt ?? new Date();
      if (!rev.publishedAt) {
        await db
          .update(documentRevisions)
          .set({ publishedAt })
          .where(eq(documentRevisions.id, revId));
      }

      await db
        .update(documents)
        .set({ activeRevisionId: revId, updatedAt: new Date() })
        .where(eq(documents.id, docId));

      const changedPages = Array.isArray(rev.changedPages) ? (rev.changedPages as number[]) : [];

      await db.insert(auditLogs).values({
        documentId: docId,
        realUserId: user.id,
        actorId: participant.actorId,
        action: "REVISION_PUBLISHED",
        metadata: {
          revisionId: revId,
          revisionNumber: rev.revisionNumber,
          changedPages,
          releaseNote: rev.releaseNote ?? null,
        },
      });

      await backplane.publish(docBackplaneChannel(docId), {
        kind: "DIRECTORY_EVENT",
        documentId: docId,
        originNodeId: "api-control-plane",
        event: {
          type: "REVISION_PUBLISHED",
          revisionId: revId,
          revisionNumber: rev.revisionNumber,
          changedPages,
          releaseNote: rev.releaseNote ?? null,
        },
      });

      const [updatedRev] = await db
        .select()
        .from(documentRevisions)
        .where(eq(documentRevisions.id, revId))
        .limit(1);

      return { revision: serializeRevision(updatedRev!) };
    }
  );

  app.get<{ Params: { docId: string; revId: string } }>(
    "/api/v1/documents/:docId/revisions/:revId/status",
    async (req, reply) => {
      const user = await resolveSessionUser(db, req);
      if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });

      const participant = await requireDocumentMember(
        req.params.docId,
        user.id,
        user.systemRole,
        "VIEWER",
        reply
      );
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

      const serialized = serializeRevision(rev);
      if (!serialized.isPublished && !canManageRevisions(user.systemRole, participant.role)) {
        return reply.code(403).send({
          error: "REVISION_NOT_PUBLISHED",
          message: "This revision is still a draft and has not been published yet.",
        });
      }

      return {
        revisionId: serialized.id,
        revisionNumber: serialized.revisionNumber,
        status: serialized.status,
        isPublished: serialized.isPublished,
        changedPages: serialized.changedPages,
        releaseNote: serialized.releaseNote,
        pageCount: serialized.pageCount,
        pageDimensions: serialized.pageDimensions,
        byteSize: serialized.byteSize,
      };
    }
  );

  app.get<{ Params: { docId: string; revId: string } }>(
    "/api/v1/documents/:docId/revisions/:revId/file",
    async (req, reply) => {
      const user = await resolveSessionUser(db, req);
      if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });

      const { docId, revId } = req.params;
      const participant = await requireDocumentMember(docId, user.id, user.systemRole, "VIEWER", reply);
      if (!participant) return;

      const [rev] = await db
        .select()
        .from(documentRevisions)
        .where(and(eq(documentRevisions.id, revId), eq(documentRevisions.documentId, docId)))
        .limit(1);

      if (!rev) return reply.code(404).send({ error: "REVISION_NOT_FOUND" });
      const isPublished = rev.publishedAt !== null || rev.revisionNumber === 1;
      if (!isPublished && !canManageRevisions(user.systemRole, participant.role)) {
        return reply.code(403).send({
          error: "REVISION_NOT_PUBLISHED",
          message: "This revision is still a draft and has not been published to Evaluators yet.",
        });
      }
      if (rev.status === "PROCESSING") {
        return reply.code(409).send({
          error: "REVISION_PROCESSING",
          message: "PDF is currently being sanitized by the worker.",
        });
      }
      if (rev.status === "FAILED") {
        return reply.code(422).send({
          error: "REVISION_FAILED",
          message: "PDF sanitization failed. Please re-upload a valid unencrypted PDF.",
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

  // ==================== REVOCABLE SHARE LINKS ====================

  app.post<{ Params: { docId: string } }>(
    "/api/v1/documents/:docId/share-links",
    async (req, reply) => {
      const user = await resolveSessionUser(db, req);
      if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });

      const me = await requireDocumentMember(req.params.docId, user.id, user.systemRole, "OWNER", reply);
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
        token: rawToken,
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

      const me = await requireDocumentMember(req.params.docId, user.id, user.systemRole, "OWNER", reply);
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

      const me = await requireDocumentMember(req.params.docId, user.id, user.systemRole, "OWNER", reply);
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

    const participant = await requireDocumentMember(docId, user.id, user.systemRole, "VIEWER", reply);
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
      evaluatorArea: user.evaluatorArea,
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

  // ==================== PRIVACY & PARTICIPANT ASSIGNMENT ====================

  app.patch<{ Params: { docId: string } }>("/api/v1/documents/:docId/me/privacy", async (req, reply) => {
    const user = await resolveSessionUser(db, req);
    if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });

    const participant = await requireDocumentMember(
      req.params.docId,
      user.id,
      user.systemRole,
      "VIEWER",
      reply
    );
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

      const participant = await requireDocumentMember(
        req.params.docId,
        user.id,
        user.systemRole,
        "OWNER",
        reply
      );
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

  app.get<{ Params: { docId: string } }>("/api/v1/documents/:docId/participants", async (req, reply) => {
    const user = await resolveSessionUser(db, req);
    if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });

    const me = await requireDocumentMember(req.params.docId, user.id, user.systemRole, "OWNER", reply);
    if (!me) return;

    const participants = await listDocumentParticipantsDetailed(req.params.docId);
    return { participants };
  });

  app.post<{ Params: { docId: string } }>("/api/v1/documents/:docId/participants", async (req, reply) => {
    const user = await resolveSessionUser(db, req);
    if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });

    const me = await requireDocumentMember(req.params.docId, user.id, user.systemRole, "OWNER", reply);
    if (!me) return;

    const schema = z.object({
      email: z.string().email(),
      role: RoleSchema.optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "INVALID_INPUT" });

    const [targetUser] = await db
      .select()
      .from(users)
      .where(eq(users.email, parsed.data.email.toLowerCase().trim()))
      .limit(1);
    if (!targetUser || !targetUser.isActive) {
      return reply
        .code(404)
        .send({ error: "USER_NOT_FOUND", message: "No active user found with that email." });
    }

    const assignedRole =
      parsed.data.role ?? defaultDocumentRoleForSystemRole(targetUser.systemRole as SystemRole);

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
        .set({ role: assignedRole })
        .where(eq(documentParticipants.id, existing[0].id));
    } else {
      await ensureDocumentParticipant(db, {
        documentId: req.params.docId,
        userId: targetUser.id,
        role: assignedRole,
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

    const participants = await listDocumentParticipantsDetailed(req.params.docId);
    return { directory: directory.profiles, participants };
  });

  app.post<{ Params: { docId: string } }>(
    "/api/v1/documents/:docId/participants/bulk",
    async (req, reply) => {
      const user = await resolveSessionUser(db, req);
      if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });

      const me = await requireDocumentMember(req.params.docId, user.id, user.systemRole, "OWNER", reply);
      if (!me) return;

      const schema = z.object({
        assignments: z
          .array(
            z.object({
              email: z.string().email(),
              role: RoleSchema.optional(),
            })
          )
          .min(1)
          .max(100),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "INVALID_INPUT", details: parsed.error.flatten() });
      }

      let assignedCount = 0;
      const skippedEmails: string[] = [];

      for (const item of parsed.data.assignments) {
        const email = item.email.toLowerCase().trim();
        const [targetUser] = await db
          .select()
          .from(users)
          .where(eq(users.email, email))
          .limit(1);
        if (!targetUser || !targetUser.isActive) {
          skippedEmails.push(email);
          continue;
        }

        const assignedRole =
          item.role ?? defaultDocumentRoleForSystemRole(targetUser.systemRole as SystemRole);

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
            .set({ role: assignedRole })
            .where(eq(documentParticipants.id, existing[0].id));
        } else {
          await ensureDocumentParticipant(db, {
            documentId: req.params.docId,
            userId: targetUser.id,
            role: assignedRole,
          });
        }
        assignedCount += 1;
      }

      await db.insert(auditLogs).values({
        documentId: req.params.docId,
        realUserId: user.id,
        actorId: me.actorId,
        action: "PARTICIPANTS_BULK_ASSIGNED",
        metadata: { assignedCount, skippedEmails },
      });

      const directory = await getProjectedDirectoryForDocument(db, req.params.docId);
      for (const profile of directory.profiles) {
        await backplane.publish(docBackplaneChannel(req.params.docId), {
          kind: "DIRECTORY_EVENT",
          documentId: req.params.docId,
          originNodeId: "api-control-plane",
          event: { type: "DIRECTORY_PATCH", profile },
        });
      }

      const participants = await listDocumentParticipantsDetailed(req.params.docId);
      return { assignedCount, skippedEmails, directory: directory.profiles, participants };
    }
  );

  app.delete<{ Params: { docId: string; userId: string } }>(
    "/api/v1/documents/:docId/participants/:userId",
    async (req, reply) => {
      const user = await resolveSessionUser(db, req);
      if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });

      const me = await requireDocumentMember(req.params.docId, user.id, user.systemRole, "OWNER", reply);
      if (!me) return;

      const { docId, userId: targetUserId } = req.params;
      const [docRow] = await db
        .select({ ownerId: documents.ownerId })
        .from(documents)
        .where(eq(documents.id, docId))
        .limit(1);

      if (docRow?.ownerId === targetUserId) {
        return reply.code(400).send({
          error: "CANNOT_REMOVE_OWNER",
          message: "You cannot remove the primary owner of this learning resource.",
        });
      }

      const [existing] = await db
        .select()
        .from(documentParticipants)
        .where(
          and(
            eq(documentParticipants.documentId, docId),
            eq(documentParticipants.userId, targetUserId)
          )
        )
        .limit(1);

      if (!existing) {
        return reply.code(404).send({ error: "PARTICIPANT_NOT_FOUND" });
      }

      await db
        .delete(documentParticipants)
        .where(eq(documentParticipants.id, existing.id));

      await db.insert(auditLogs).values({
        documentId: docId,
        realUserId: user.id,
        actorId: me.actorId,
        action: "PARTICIPANT_REMOVED",
        metadata: { removedUserId: targetUserId, removedActorId: existing.actorId },
      });

      await backplane.publish(docBackplaneChannel(docId), {
        kind: "DIRECTORY_EVENT",
        documentId: docId,
        originNodeId: "api-control-plane",
        event: { type: "PRESENCE_REMOVE", actorId: existing.actorId },
      });

      const directory = await getProjectedDirectoryForDocument(db, docId);
      const participants = await listDocumentParticipantsDetailed(docId);
      return { ok: true, directory: directory.profiles, participants };
    }
  );

  // ==================== OCC SUGGESTION ROUTES ====================

  app.post<{ Params: { docId: string } }>("/api/v1/documents/:docId/suggestions", async (req, reply) => {
    const user = await resolveSessionUser(db, req);
    if (!user) return reply.code(401).send({ error: "UNAUTHENTICATED" });

    const me = await requireDocumentMember(
      req.params.docId,
      user.id,
      user.systemRole,
      "COMMENTER",
      reply
    );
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

      const me = await requireDocumentMember(
        req.params.docId,
        user.id,
        user.systemRole,
        "EDITOR",
        reply
      );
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

      const me = await requireDocumentMember(
        req.params.docId,
        user.id,
        user.systemRole,
        "EDITOR",
        reply
      );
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

    const me = await requireDocumentMember(req.params.docId, user.id, user.systemRole, "VIEWER", reply);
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

    const me = await requireDocumentMember(req.params.docId, user.id, user.systemRole, "OWNER", reply);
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

      const me = await requireDocumentMember(
        req.params.docId,
        user.id,
        user.systemRole,
        "VIEWER",
        reply
      );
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
