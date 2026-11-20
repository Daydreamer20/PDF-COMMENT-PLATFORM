import crypto from "node:crypto";
import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as syncProtocol from "y-protocols/sync";
import { createDbConnection, type DbConnection } from "@pdf-collab/db";
import {
  decodeFrame,
  decodeJsonPayload,
  encodeBinaryFrame,
  encodeJsonFrame,
  WS_FRAME,
  type DirectoryEvent,
} from "@pdf-collab/shared-types";
import { CollaborativePdfDoc } from "@pdf-collab/crdt-schema";
import { PDFDocument, PDFName, StandardFonts } from "pdf-lib";
import {
  MemoryBackplane,
  MemoryDistributedLock,
  MemoryTicketStore,
  PdfSyncGateway,
} from "@pdf-collab/sync-gateway";
import { createApiApp, parseCorsOriginEnv } from "./app.js";
import { bootstrapSystemAdminFromEnv } from "./bootstrap-admin.js";
import { stripDangerousPdfActions } from "./pdf-queue.js";
import { MemoryObjectStore, RailwayBucketStore } from "./storage.js";
import type { FastifyInstance } from "fastify";

function randomTestPassword(): string {
  return `Lrqa-${crypto.randomBytes(12).toString("base64url")}-9!`;
}

async function generateMinimalPdfBytes(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page1 = doc.addPage([612, 792]);
  page1.drawText("LRQAS Quality Assurance Evaluation Fixture — Page 1", {
    x: 48,
    y: 720,
    size: 14,
    font,
  });
  const page2 = doc.addPage([612, 792]);
  page2.drawText("Learning Outcomes & Assessment Rubric — Page 2", {
    x: 48,
    y: 720,
    size: 14,
    font,
  });
  return Buffer.from(await doc.save());
}

function buildMultipartPdf(filename: string, pdfBytes: Buffer): {
  boundary: string;
  payload: Buffer;
} {
  const boundary = `----lrqas-test-${crypto.randomBytes(8).toString("hex")}`;
  const head = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: application/pdf\r\n\r\n`,
    "utf8"
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  return { boundary, payload: Buffer.concat([head, pdfBytes, tail]) };
}

describe("LRQAS Platform Integration, System Admin RBAC, Privacy & OCC Concurrency", () => {
  let dbConn: DbConnection;
  let objectStore: MemoryObjectStore;
  let ticketStore: MemoryTicketStore;
  let backplane: MemoryBackplane;
  let gateway: PdfSyncGateway;
  let app: FastifyInstance;
  let wsUrl: string;
  let sampleDocId: string;
  let sampleRevId: string;

  // Ephemeral runtime-only test credentials (zero hardcoded secrets)
  const adminEmail = "sysadmin@lrqas.test";
  const adminPassword = randomTestPassword();
  const authorEmail = "author.aj@lrqas.test";
  const authorPassword = randomTestPassword();
  const editorEmail = "editor.bs@lrqas.test";
  const editorPassword = randomTestPassword();
  const evaluatorEmail = "evaluator.aj@lrqas.test";
  const evaluatorPassword = randomTestPassword();

  let adminToken: string;
  let authorToken: string;
  let editorToken: string;
  let evaluatorToken: string;

  async function loginWithPassword(email: string, password: string): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { email, password },
    });
    expect(res.statusCode).toBe(200);
    return (res.json() as { sessionToken: string }).sessionToken;
  }

  async function getWsTicket(sessionToken: string, docId: string): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/documents/${docId}/ws-ticket`,
      headers: { "x-session-token": sessionToken },
    });
    expect(res.statusCode).toBe(200);
    return (res.json() as { ticket: string }).ticket;
  }

  beforeAll(async () => {
    dbConn = await createDbConnection({ pgliteDir: "memory://" });
    objectStore = new MemoryObjectStore();
    ticketStore = new MemoryTicketStore();
    backplane = new MemoryBackplane();

    // Bootstrap clean System Administrator strictly from env vars
    process.env.BOOTSTRAP_ADMIN_EMAIL = adminEmail;
    process.env.BOOTSTRAP_ADMIN_PASSWORD = adminPassword;
    process.env.BOOTSTRAP_ADMIN_NAME = "System Administrator";
    process.env.BOOTSTRAP_ADMIN_MUST_CHANGE_PASSWORD = "false";
    const bootstrap = await bootstrapSystemAdminFromEnv(dbConn.db);
    expect(bootstrap).toBe(true);
    delete process.env.BOOTSTRAP_ADMIN_PASSWORD;

    gateway = new PdfSyncGateway({
      db: dbConn.db,
      ticketStore,
      backplane,
    });
    const boundPort = await gateway.start({ port: 0, host: "127.0.0.1" });
    wsUrl = `ws://127.0.0.1:${boundPort}`;

    app = await createApiApp({
      db: dbConn.db,
      objectStore,
      ticketStore,
      backplane,
      wsPublicUrl: wsUrl,
    });
    await app.ready();

    adminToken = await loginWithPassword(adminEmail, adminPassword);

    // System Admin provisions Author, Editor, and Evaluator with role tags
    const createAuthor = await app.inject({
      method: "POST",
      url: "/api/v1/admin/users",
      headers: { "x-session-token": adminToken },
      payload: {
        email: authorEmail,
        fullName: "Alicia Javier",
        password: authorPassword,
        systemRole: "AUTHOR",
        defaultPrivacyMode: "FULL_NAME",
        mustChangePassword: false,
      },
    });
    expect(createAuthor.statusCode).toBe(201);

    const createEditor = await app.inject({
      method: "POST",
      url: "/api/v1/admin/users",
      headers: { "x-session-token": adminToken },
      payload: {
        email: editorEmail,
        fullName: "Bruno Santos",
        password: editorPassword,
        systemRole: "EDITOR",
        defaultPrivacyMode: "FULL_NAME",
        mustChangePassword: false,
      },
    });
    expect(createEditor.statusCode).toBe(201);

    // Evaluator shares "AJ" initials with Author (Alicia Javier) to test disambiguation
    // and is assigned Area 4 (Language -> #9333EA) to verify color-coded blind evaluation
    const createEvaluator = await app.inject({
      method: "POST",
      url: "/api/v1/admin/users",
      headers: { "x-session-token": adminToken },
      payload: {
        email: evaluatorEmail,
        fullName: "Arturo Jimenez",
        password: evaluatorPassword,
        systemRole: "EVALUATOR",
        evaluatorArea: "AREA_4",
        defaultPrivacyMode: "INITIALS_ONLY",
        mustChangePassword: false,
      },
    });
    expect(createEvaluator.statusCode).toBe(201);

    authorToken = await loginWithPassword(authorEmail, authorPassword);
    editorToken = await loginWithPassword(editorEmail, editorPassword);
    evaluatorToken = await loginWithPassword(evaluatorEmail, evaluatorPassword);

    // Author uploads a fresh PDF learning resource
    const pdfBytes = await generateMinimalPdfBytes();
    const { boundary, payload } = buildMultipartPdf("Grade8-Science-Module.pdf", pdfBytes);
    const uploadRes = await app.inject({
      method: "POST",
      url: "/api/v1/documents",
      headers: {
        "x-session-token": authorToken,
        "content-type": `multipart/form-data; boundary=${boundary}`,
      },
      payload,
    });
    expect(uploadRes.statusCode).toBe(201);
    const uploaded = uploadRes.json() as { id: string; activeRevisionId: string };
    sampleDocId = uploaded.id;
    sampleRevId = uploaded.activeRevisionId;

    // Author assigns Editor and Evaluator to the learning resource
    const assignEditor = await app.inject({
      method: "POST",
      url: `/api/v1/documents/${sampleDocId}/participants`,
      headers: { "x-session-token": authorToken },
      payload: { email: editorEmail, role: "EDITOR" },
    });
    expect(assignEditor.statusCode).toBe(200);

    const assignEvaluator = await app.inject({
      method: "POST",
      url: `/api/v1/documents/${sampleDocId}/participants`,
      headers: { "x-session-token": authorToken },
      payload: { email: evaluatorEmail, role: "COMMENTER" },
    });
    expect(assignEvaluator.statusCode).toBe(200);

    // Register two competing overlapping suggestions for OCC race test
    const sug1 = await app.inject({
      method: "POST",
      url: `/api/v1/documents/${sampleDocId}/suggestions`,
      headers: { "x-session-token": editorToken },
      payload: {
        id: "sug-occ-1",
        revisionId: sampleRevId,
        annotationId: "ann-occ-1",
        threadId: "thr-occ-1",
        pageIndex: 0,
        startChar: 10,
        endChar: 40,
        quads: [{ x: 0.1, y: 0.12, w: 0.5, h: 0.03 }],
        operation: "REPLACE",
        originalText: "Assessment Rubric",
        proposedText: "Competency-Based Assessment Rubric",
      },
    });
    expect(sug1.statusCode).toBe(201);

    const sug2 = await app.inject({
      method: "POST",
      url: `/api/v1/documents/${sampleDocId}/suggestions`,
      headers: { "x-session-token": evaluatorToken },
      payload: {
        id: "sug-occ-2",
        revisionId: sampleRevId,
        annotationId: "ann-occ-2",
        threadId: "thr-occ-2",
        pageIndex: 0,
        startChar: 15,
        endChar: 45,
        quads: [{ x: 0.12, y: 0.12, w: 0.5, h: 0.03 }],
        operation: "REPLACE",
        originalText: "Assessment Rubric",
        proposedText: "Standards-Aligned Evaluation Rubric",
      },
    });
    expect(sug2.statusCode).toBe(201);
  }, 30_000);

  afterAll(async () => {
    await app.close();
    await gateway.stop();
    await ticketStore.close();
    await backplane.close();
    await dbConn.close();
  });

  it("blocks public self-registration & demo login, and enforces System Admin–only provisioning & role tags", async () => {
    // 1. Public registration and demo endpoints must not exist
    const regAttempt = await app.inject({
      method: "POST",
      url: "/api/v1/auth/register",
      payload: {
        email: "uninvited@lrqas.test",
        password: randomTestPassword(),
        fullName: "Uninvited User",
      },
    });
    expect(regAttempt.statusCode).toBe(404);

    const demoLoginAttempt = await app.inject({
      method: "POST",
      url: "/api/v1/auth/demo-login",
      payload: { email: adminEmail },
    });
    expect(demoLoginAttempt.statusCode).toBe(404);

    const demoListAttempt = await app.inject({
      method: "GET",
      url: "/api/v1/auth/demo-accounts",
    });
    expect(demoListAttempt.statusCode).toBe(404);

    // 2. Non-admins cannot create or list admin users
    const nonAdminCreate = await app.inject({
      method: "POST",
      url: "/api/v1/admin/users",
      headers: { "x-session-token": editorToken },
      payload: {
        email: "blocked@lrqas.test",
        fullName: "Blocked User",
        password: randomTestPassword(),
        systemRole: "EVALUATOR",
      },
    });
    expect(nonAdminCreate.statusCode).toBe(403);

    // 3. Evaluators cannot upload new PDFs
    const pdfBytes = await generateMinimalPdfBytes();
    const { boundary, payload } = buildMultipartPdf("BlockedUpload.pdf", pdfBytes);
    const evalUpload = await app.inject({
      method: "POST",
      url: "/api/v1/documents",
      headers: {
        "x-session-token": evaluatorToken,
        "content-type": `multipart/form-data; boundary=${boundary}`,
      },
      payload,
    });
    expect(evalUpload.statusCode).toBe(403);

    // 4. System Admin provisions a user with forced password change, re-tags, suspends, and revokes sessions
    const tempPw = randomTestPassword();
    const newPersonalPw = randomTestPassword();
    const provRes = await app.inject({
      method: "POST",
      url: "/api/v1/admin/users",
      headers: { "x-session-token": adminToken },
      payload: {
        email: "new.evaluator@lrqas.test",
        fullName: "Clara Reyes",
        password: tempPw,
        systemRole: "EVALUATOR",
        evaluatorArea: "AREA_1",
      },
    });
    expect(provRes.statusCode).toBe(201);
    const createdUser = (
      provRes.json() as {
        user: {
          id: string;
          systemRole: string;
          evaluatorArea: string | null;
          mustChangePassword: boolean;
          defaultPrivacyMode: string;
        };
      }
    ).user;
    expect(createdUser.systemRole).toBe("EVALUATOR");
    expect(createdUser.evaluatorArea).toBe("AREA_1");
    expect(createdUser.mustChangePassword).toBe(true);
    expect(createdUser.defaultPrivacyMode).toBe("INITIALS_ONLY");

    // Reassign evaluator area AREA_1 -> AREA_3 (Lesson Design)
    const reareaRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/admin/users/${createdUser.id}`,
      headers: { "x-session-token": adminToken },
      payload: { evaluatorArea: "AREA_3" },
    });
    expect(reareaRes.statusCode).toBe(200);
    expect((reareaRes.json() as { user: { evaluatorArea: string | null } }).user.evaluatorArea).toBe(
      "AREA_3"
    );

    // First login reports mustChangePassword=true; change-password clears it
    const firstLogin = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { email: "new.evaluator@lrqas.test", password: tempPw },
    });
    expect(firstLogin.statusCode).toBe(200);
    const firstBody = firstLogin.json() as {
      sessionToken: string;
      user: { mustChangePassword: boolean };
    };
    expect(firstBody.user.mustChangePassword).toBe(true);

    const pwChangeRes = await app.inject({
      method: "POST",
      url: "/api/v1/auth/change-password",
      headers: { "x-session-token": firstBody.sessionToken },
      payload: { currentPassword: tempPw, newPassword: newPersonalPw },
    });
    expect(pwChangeRes.statusCode).toBe(200);

    const meAfterPw = await app.inject({
      method: "GET",
      url: "/api/v1/auth/me",
      headers: { "x-session-token": firstBody.sessionToken },
    });
    expect((meAfterPw.json() as { user: { mustChangePassword: boolean } }).user.mustChangePassword).toBe(
      false
    );

    // System Admin re-tags Clara from EVALUATOR -> EDITOR, then suspends her
    const retagRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/admin/users/${createdUser.id}`,
      headers: { "x-session-token": adminToken },
      payload: { systemRole: "EDITOR" },
    });
    expect(retagRes.statusCode).toBe(200);
    expect((retagRes.json() as { user: { systemRole: string } }).user.systemRole).toBe("EDITOR");

    const suspendRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/admin/users/${createdUser.id}`,
      headers: { "x-session-token": adminToken },
      payload: { isActive: false },
    });
    expect(suspendRes.statusCode).toBe(200);

    // Suspended user's existing session is invalidated (401) and fresh login is blocked (403)
    const revokedMe = await app.inject({
      method: "GET",
      url: "/api/v1/auth/me",
      headers: { "x-session-token": firstBody.sessionToken },
    });
    expect(revokedMe.statusCode).toBe(401);

    const suspendedLogin = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { email: "new.evaluator@lrqas.test", password: newPersonalPw },
    });
    expect(suspendedLogin.statusCode).toBe(403);

    // Clean up test user
    const delRes = await app.inject({
      method: "DELETE",
      url: `/api/v1/admin/users/${createdUser.id}`,
      headers: { "x-session-token": adminToken },
    });
    expect(delRes.statusCode).toBe(200);
  });

  it("enforces zero-leakage initials anonymity over raw WebSocket frames and live toggle", async () => {
    const editorTicket = await getWsTicket(editorToken, sampleDocId);
    const evaluatorTicket = await getWsTicket(evaluatorToken, sampleDocId);

    const editorRawFrames: string[] = [];
    const editorDirectoryEvents: DirectoryEvent[] = [];

    const editorWs = new WebSocket(wsUrl);
    await new Promise<void>((resolve) => editorWs.once("open", resolve));
    editorWs.on("message", (raw) => {
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
      editorRawFrames.push(buf.toString("utf8"));
      const { type, payload } = decodeFrame(new Uint8Array(buf));
      if (type === WS_FRAME.DIRECTORY) {
        editorDirectoryEvents.push(decodeJsonPayload<DirectoryEvent>(payload));
      }
    });
    editorWs.send(encodeJsonFrame(WS_FRAME.AUTH, { ticket: editorTicket }));

    await new Promise<void>((resolve) => setTimeout(resolve, 150));

    // Connect Evaluator (Arturo Jimenez, INITIALS_ONLY) and send live cursor
    const evaluatorWs = new WebSocket(wsUrl);
    await new Promise<void>((resolve) => evaluatorWs.once("open", resolve));
    evaluatorWs.send(encodeJsonFrame(WS_FRAME.AUTH, { ticket: evaluatorTicket }));
    await new Promise<void>((resolve) => setTimeout(resolve, 100));

    evaluatorWs.send(
      encodeJsonFrame(WS_FRAME.AWARENESS, {
        actorId: "spoofed-ignored-by-server",
        pageIndex: 0,
        normX: 0.42,
        normY: 0.35,
        activeTool: "HIGHLIGHT",
        viewportPages: [0, 1],
        idle: false,
      })
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 100));

    // Verify ZERO leakage of Evaluator's PII in ANY frame Editor received
    const allEditorTraffic = editorRawFrames.join("\n");
    expect(allEditorTraffic).not.toContain("Arturo Jimenez");
    expect(allEditorTraffic).not.toContain(evaluatorEmail);

    const initialSnap = editorDirectoryEvents.find((e) => e.type === "DIRECTORY_SNAPSHOT");
    expect(initialSnap).toBeDefined();
    if (initialSnap?.type === "DIRECTORY_SNAPSHOT") {
      // Arturo Jimenez shares "AJ" with Alicia Javier -> disambiguated as "AJ · 2"
      // Non-PII Evaluator Area 4 (Language -> #9333EA) remains visible even in blind mode
      const evalProfile = initialSnap.profiles.find((p) => p.isAnonymous && p.initials === "AJ");
      expect(evalProfile).toBeDefined();
      expect(evalProfile?.displayName).toBe("AJ · 2");
      expect(evalProfile?.avatarUrl).toBeNull();
      expect(evalProfile?.evaluatorArea).toBe("AREA_4");
      expect(evalProfile?.color).toBe("#9333EA");
    }

    // Author live-toggles from FULL_NAME -> INITIALS_ONLY mid-session
    const framesBeforeToggle = editorRawFrames.length;
    const toggleRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/documents/${sampleDocId}/me/privacy`,
      headers: { "x-session-token": authorToken },
      payload: { privacyMode: "INITIALS_ONLY" },
    });
    expect(toggleRes.statusCode).toBe(200);

    await new Promise<void>((resolve) => setTimeout(resolve, 120));

    const postToggleFrames = editorRawFrames.slice(framesBeforeToggle).join("\n");
    expect(postToggleFrames).not.toContain("Alicia Javier");
    expect(postToggleFrames).not.toContain(authorEmail);

    const patchEvent = editorDirectoryEvents.find(
      (e) => e.type === "DIRECTORY_PATCH" && e.profile.isAnonymous && e.profile.initials === "AJ"
    );
    expect(patchEvent).toBeDefined();
    if (patchEvent?.type === "DIRECTORY_PATCH") {
      expect(patchEvent.profile.displayName).toBe("AJ · 1");
      expect(patchEvent.profile.avatarUrl).toBeNull();
    }

    // Restore Author to FULL_NAME
    await app.inject({
      method: "PATCH",
      url: `/api/v1/documents/${sampleDocId}/me/privacy`,
      headers: { "x-session-token": authorToken },
      payload: { privacyMode: "FULL_NAME" },
    });

    editorWs.close();
    evaluatorWs.close();
  });

  it("serializes concurrent overlapping suggestion acceptances via OCC and supersedes sibling", async () => {
    const listRes = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${sampleDocId}/suggestions`,
      headers: { "x-session-token": authorToken },
    });
    expect(listRes.statusCode).toBe(200);
    const allSugs = (listRes.json() as { suggestions: Array<{ id: string; status: string }> })
      .suggestions;
    expect(allSugs.length).toBeGreaterThanOrEqual(2);
    const [sugA, sugB] = allSugs;

    const raceResponses = await Promise.all([
      app.inject({
        method: "POST",
        url: `/api/v1/documents/${sampleDocId}/suggestions/${sugA.id}/accept`,
        headers: { "x-session-token": authorToken },
        payload: { expectedVersion: 1 },
      }),
      app.inject({
        method: "POST",
        url: `/api/v1/documents/${sampleDocId}/suggestions/${sugB.id}/accept`,
        headers: { "x-session-token": editorToken },
        payload: { expectedVersion: 1 },
      }),
      app.inject({
        method: "POST",
        url: `/api/v1/documents/${sampleDocId}/suggestions/${sugA.id}/accept`,
        headers: { "x-session-token": editorToken },
        payload: { expectedVersion: 1 },
      }),
      app.inject({
        method: "POST",
        url: `/api/v1/documents/${sampleDocId}/suggestions/${sugB.id}/accept`,
        headers: { "x-session-token": authorToken },
        payload: { expectedVersion: 1 },
      }),
    ]);

    const okResponses = raceResponses.filter((r) => r.statusCode === 200);
    const conflictResponses = raceResponses.filter((r) => r.statusCode === 409);
    expect(okResponses).toHaveLength(1);
    expect(conflictResponses).toHaveLength(3);

    const winnerBody = okResponses[0].json() as {
      accepted: { id: string; status: string; commitSeq: number };
      supersededIds: string[];
    };
    expect(winnerBody.accepted.status).toBe("ACCEPTED");
    expect(winnerBody.accepted.commitSeq).toBe(1);
    expect(winnerBody.supersededIds).toHaveLength(1);

    const afterRes = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${sampleDocId}/suggestions`,
      headers: { "x-session-token": authorToken },
    });
    const afterSugs = (
      afterRes.json() as {
        suggestions: Array<{ id: string; status: string; supersededById: string | null }>;
      }
    ).suggestions;

    const acceptedRow = afterSugs.find((s) => s.status === "ACCEPTED");
    const supersededRow = afterSugs.find((s) => s.status === "CONFLICT_SUPERSEDED");
    expect(acceptedRow?.id).toBe(winnerBody.accepted.id);
    expect(supersededRow?.supersededById).toBe(winnerBody.accepted.id);
  });

  it("streams PDFs with HTTP 206 Partial Content and exports annotated + flattened PDFs", async () => {
    const rangeRes = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${sampleDocId}/revisions/${sampleRevId}/file`,
      headers: {
        "x-session-token": authorToken,
        range: "bytes=0-1023",
      },
    });
    expect(rangeRes.statusCode).toBe(206);
    expect(rangeRes.headers["accept-ranges"]).toBe("bytes");
    expect(rangeRes.rawPayload.subarray(0, 5).toString("ascii")).toBe("%PDF-");
    expect(rangeRes.rawPayload.byteLength).toBe(1024);

    const annotatedRes = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${sampleDocId}/export?mode=annotated`,
      headers: { "x-session-token": authorToken },
    });
    expect(annotatedRes.statusCode).toBe(200);
    expect(annotatedRes.rawPayload.subarray(0, 5).toString("ascii")).toBe("%PDF-");

    const flattenedRes = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${sampleDocId}/export?mode=flattened`,
      headers: { "x-session-token": authorToken },
    });
    expect(flattenedRes.statusCode).toBe(200);
    expect(flattenedRes.rawPayload.subarray(0, 5).toString("ascii")).toBe("%PDF-");
  });

  it("synchronizes live CRDT annotations over WebSocket between two clients", async () => {
    const docInfoRes = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${sampleDocId}`,
      headers: { "x-session-token": authorToken },
    });
    const authorActorId = (docInfoRes.json() as { me: { actorId: string } }).me.actorId;

    const authorTicket = await getWsTicket(authorToken, sampleDocId);
    const editorTicket = await getWsTicket(editorToken, sampleDocId);

    const editorDoc = new CollaborativePdfDoc();
    const editorWs = new WebSocket(wsUrl);
    await new Promise<void>((resolve) => editorWs.once("open", resolve));
    editorWs.on("message", (raw) => {
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
      const { type, payload } = decodeFrame(new Uint8Array(buf));
      if (type === WS_FRAME.SYNC) {
        const enc = encoding.createEncoder();
        const dec = decoding.createDecoder(payload);
        syncProtocol.readSyncMessage(dec, enc, editorDoc.doc, "remote");
      }
    });
    editorWs.send(encodeJsonFrame(WS_FRAME.AUTH, { ticket: editorTicket }));

    const authorDoc = new CollaborativePdfDoc();
    const authorWs = new WebSocket(wsUrl);
    await new Promise<void>((resolve) => authorWs.once("open", resolve));
    authorWs.send(encodeJsonFrame(WS_FRAME.AUTH, { ticket: authorTicket }));

    await new Promise<void>((resolve) => setTimeout(resolve, 150));

    let updateToSend: Uint8Array = new Uint8Array();
    authorDoc.doc.on("update", (u: Uint8Array) => {
      updateToSend = u;
    });
    const newAnnId = authorDoc.addAnnotation({
      type: "HIGHLIGHT",
      authorActorId,
      color: "#FDA4AF",
      anchor: {
        pdfRevisionId: sampleRevId,
        pageIndex: 1,
        pageRotation: 0,
        quads: [{ x: 0.1, y: 0.4, w: 0.5, h: 0.03 }],
        textPosition: { startChar: 10, endChar: 45 },
        textQuote: { exact: "Assessment Rubric", prefix: "", suffix: "" },
      },
    });

    const enc = encoding.createEncoder();
    syncProtocol.writeUpdate(enc, updateToSend);
    authorWs.send(encodeBinaryFrame(WS_FRAME.SYNC, encoding.toUint8Array(enc)));

    await new Promise<void>((resolve) => setTimeout(resolve, 200));

    const editorSnapshot = editorDoc.getSnapshot();
    expect(editorSnapshot.annotations.some((a) => a.id === newAnnId)).toBe(true);

    authorWs.close();
    editorWs.close();
  });

  it("exposes Railway healthcheck (LRQAS), feature flags, and parses multi-origin CORS config", async () => {
    const res = await app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      status: string;
      platform: string;
      service: string;
      storage: string;
      featureFlags: string;
    };
    expect(body.status).toBe("ok");
    expect(body.platform).toBe("LRQAS");
    expect(body.service).toBe("api");
    expect(body.storage).toBe("memory");
    expect(body.featureFlags).toBe("defaults");

    const flagsRes = await app.inject({ method: "GET", url: "/api/v1/flags" });
    expect(flagsRes.statusCode).toBe(200);
    const flagsBody = flagsRes.json() as {
      provider: string;
      flags: { strictBlindReviewEnabled: boolean; flattenedPdfExportEnabled: boolean };
    };
    expect(flagsBody.flags.strictBlindReviewEnabled).toBe(true);
    expect(flagsBody.flags.flattenedPdfExportEnabled).toBe(true);

    expect(parseCorsOriginEnv("https://web.up.railway.app, https://app.example.com")).toEqual([
      "https://web.up.railway.app",
      "https://app.example.com",
    ]);
    expect(parseCorsOriginEnv("*")).toBe(true);
    expect(parseCorsOriginEnv(undefined)).toBe(true);

    // Verify CORS preflight explicitly allows PATCH and DELETE cross-origin requests
    const patchPreflight = await app.inject({
      method: "OPTIONS",
      url: `/api/v1/documents/${sampleDocId}/me/privacy`,
      headers: {
        origin: "https://web-production-46171a79.up.railway.app",
        "access-control-request-method": "PATCH",
        "access-control-request-headers": "content-type,x-session-token",
      },
    });
    expect(patchPreflight.statusCode).toBe(204);
    expect(String(patchPreflight.headers["access-control-allow-methods"])).toContain("PATCH");
    expect(String(patchPreflight.headers["access-control-allow-methods"])).toContain("DELETE");
  });

  it("uploads, reads, and range-streams via zero-AWS RailwayBucketStore with SigV4 signing", async () => {
    const prodBucket = new RailwayBucketStore({
      bucket: "lrqas-pdfs",
      endpoint: "https://t3.storageapi.dev",
      region: "auto",
      accessKeyId: "test-key",
      secretAccessKey: "test-secret",
    });
    const built = prodBucket.buildObjectUrl("pdfs/test.pdf");
    expect(built.url.toString()).toBe("https://lrqas-pdfs.t3.storageapi.dev/pdfs/test.pdf");

    const storeMap = new Map<string, Buffer>();
    const authHeadersSeen: string[] = [];
    const mockServer = http.createServer((req, res) => {
      authHeadersSeen.push(String(req.headers.authorization ?? ""));
      const key = req.url ?? "/";
      if (req.method === "HEAD") {
        const item = storeMap.get(key);
        if (!item) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Length": String(item.byteLength) });
        res.end();
        return;
      }
      if (req.method === "PUT") {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(Buffer.from(c)));
        req.on("end", () => {
          storeMap.set(key, Buffer.concat(chunks));
          res.writeHead(200);
          res.end();
        });
        return;
      }
      if (req.method === "GET") {
        const item = storeMap.get(key);
        if (!item) {
          res.writeHead(404);
          res.end();
          return;
        }
        const range = req.headers.range;
        if (range && range.startsWith("bytes=")) {
          const [s, e] = range.replace("bytes=", "").split("-").map(Number);
          const slice = item.subarray(s, e + 1);
          res.writeHead(206, {
            "Content-Range": `bytes ${s}-${s + slice.byteLength - 1}/${item.byteLength}`,
            "Content-Length": String(slice.byteLength),
          });
          res.end(slice);
          return;
        }
        res.writeHead(200, { "Content-Length": String(item.byteLength) });
        res.end(item);
      }
    });

    await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
    const addr = mockServer.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const localBucket = new RailwayBucketStore({
        bucket: "pdf-storage",
        endpoint: `http://127.0.0.1:${port}`,
        region: "auto",
        accessKeyId: "rk_test_access",
        secretAccessKey: "rk_test_secret",
        urlStyle: "path",
      });

      const payload = Buffer.from("%PDF-1.7\nRailway Native Bucket Test Payload!");
      const meta = await localBucket.putPdf(payload);
      expect(meta.byteSize).toBe(payload.byteLength);
      expect(await localBucket.getSize(meta.storageKey)).toBe(payload.byteLength);

      const full = await localBucket.getBytes(meta.storageKey);
      expect(full.equals(payload)).toBe(true);

      const ranged = await localBucket.getRange(meta.storageKey, 0, 7);
      expect(ranged.chunk.toString("ascii")).toBe("%PDF-1.7");
      expect(ranged.totalSize).toBe(payload.byteLength);

      expect(authHeadersSeen.length).toBeGreaterThanOrEqual(4);
      for (const auth of authHeadersSeen) {
        expect(auth).toContain("AWS4-HMAC-SHA256 Credential=rk_test_access/");
        expect(auth).toContain("Signature=");
      }
    } finally {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }
  });

  it("enforces strict document ACLs, revocable share-link redemption, security headers, and password reset", async () => {
    // 1. System Admin provisions an unassigned Evaluator who is NOT on sampleDocId
    const unassignedPw = randomTestPassword();
    const updatedPw = randomTestPassword();
    const provRes = await app.inject({
      method: "POST",
      url: "/api/v1/admin/users",
      headers: { "x-session-token": adminToken },
      payload: {
        email: "unassigned.eval@lrqas.test",
        fullName: "Elena Cruz",
        password: unassignedPw,
        systemRole: "EVALUATOR",
        mustChangePassword: false,
      },
    });
    expect(provRes.statusCode).toBe(201);
    expect(provRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(provRes.headers["x-frame-options"]).toBe("DENY");

    const unassignedToken = await loginWithPassword("unassigned.eval@lrqas.test", unassignedPw);

    // 2. Unassigned user must be blocked (403 ACCESS_DENIED)
    const deniedDoc = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${sampleDocId}`,
      headers: { "x-session-token": unassignedToken },
    });
    expect(deniedDoc.statusCode).toBe(403);

    const deniedFile = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${sampleDocId}/revisions/${sampleRevId}/file`,
      headers: { "x-session-token": unassignedToken },
    });
    expect(deniedFile.statusCode).toBe(403);

    const deniedTicket = await app.inject({
      method: "POST",
      url: `/api/v1/documents/${sampleDocId}/ws-ticket`,
      headers: { "x-session-token": unassignedToken },
    });
    expect(deniedTicket.statusCode).toBe(403);

    // 3. Owner (Author) mints a revocable VIEWER share link
    const linkRes = await app.inject({
      method: "POST",
      url: `/api/v1/documents/${sampleDocId}/share-links`,
      headers: { "x-session-token": authorToken },
      payload: { role: "VIEWER", expiresInHours: 24 },
    });
    expect(linkRes.statusCode).toBe(201);
    const { id: linkId, token: shareToken } = linkRes.json() as { id: string; token: string };

    // 4. Unassigned evaluator redeems the share link and gains VIEWER access
    const redeemRes = await app.inject({
      method: "POST",
      url: `/api/v1/share-links/${shareToken}/redeem`,
      headers: { "x-session-token": unassignedToken },
    });
    expect(redeemRes.statusCode).toBe(200);
    expect((redeemRes.json() as { role: string }).role).toBe("VIEWER");

    const allowedDoc = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${sampleDocId}`,
      headers: { "x-session-token": unassignedToken },
    });
    expect(allowedDoc.statusCode).toBe(200);

    // 5. Owner revokes the share link -> subsequent redemption is rejected (404)
    const revokeRes = await app.inject({
      method: "DELETE",
      url: `/api/v1/documents/${sampleDocId}/share-links/${linkId}`,
      headers: { "x-session-token": authorToken },
    });
    expect(revokeRes.statusCode).toBe(200);

    const revokedRedeem = await app.inject({
      method: "POST",
      url: `/api/v1/share-links/${shareToken}/redeem`,
      headers: { "x-session-token": unassignedToken },
    });
    expect(revokedRedeem.statusCode).toBe(404);

    // 6. Password reset invalidates old session and activates new password
    const resetReq = await app.inject({
      method: "POST",
      url: "/api/v1/auth/password-reset/request",
      payload: { email: "unassigned.eval@lrqas.test" },
    });
    expect(resetReq.statusCode).toBe(200);
    const { devResetToken } = resetReq.json() as { devResetToken: string };
    expect(devResetToken).toBeTruthy();

    const confirmRes = await app.inject({
      method: "POST",
      url: "/api/v1/auth/password-reset/confirm",
      payload: { token: devResetToken, newPassword: updatedPw },
    });
    expect(confirmRes.statusCode).toBe(200);

    const staleMe = await app.inject({
      method: "GET",
      url: "/api/v1/auth/me",
      headers: { "x-session-token": unassignedToken },
    });
    expect(staleMe.statusCode).toBe(401);

    const newLogin = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { email: "unassigned.eval@lrqas.test", password: updatedPw },
    });
    expect(newLogin.statusCode).toBe(200);
  });

  it("strips dangerous PDF JavaScript triggers and enforces distributed lock exclusivity", async () => {
    const pdf = await PDFDocument.create();
    pdf.addPage([612, 792]);
    pdf.catalog.set(PDFName.of("OpenAction"), pdf.context.obj({ S: PDFName.of("JavaScript") }));
    expect(pdf.catalog.has(PDFName.of("OpenAction"))).toBe(true);
    const stripped = stripDangerousPdfActions(pdf);
    expect(stripped).toBe(true);
    expect(pdf.catalog.has(PDFName.of("OpenAction"))).toBe(false);

    const lock = new MemoryDistributedLock();
    const releaseA = await lock.acquire("doc:test:compact_lock", 5000);
    expect(releaseA).not.toBeNull();
    const releaseB = await lock.acquire("doc:test:compact_lock", 5000);
    expect(releaseB).toBeNull();
    await releaseA!();
    const releaseC = await lock.acquire("doc:test:compact_lock", 5000);
    expect(releaseC).not.toBeNull();
    await releaseC!();
    await lock.close();
  });

  it("supports draft page-replacement & full revisions, isolates drafts from Evaluators, and broadcasts REVISION_PUBLISHED on Editor release", async () => {
    // 1. Build a 1-page replacement PDF for Page 2 of sampleDocId
    const replDoc = await PDFDocument.create();
    const font = await replDoc.embedFont(StandardFonts.Helvetica);
    const replPage = replDoc.addPage([612, 792]);
    replPage.drawText("Updated Page 2 — Revised Learning Rubric (Rev 2)", {
      x: 48,
      y: 720,
      size: 14,
      font,
    });
    const replBytes = Buffer.from(await replDoc.save());

    const buildRevisionForm = (fields: Record<string, string>, filename: string, pdfBytes: Buffer) => {
      const boundary = `----lrqas-rev-${crypto.randomBytes(8).toString("hex")}`;
      const chunks: Buffer[] = [];
      for (const [k, v] of Object.entries(fields)) {
        chunks.push(
          Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`,
            "utf8"
          )
        );
      }
      chunks.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/pdf\r\n\r\n`,
          "utf8"
        )
      );
      chunks.push(pdfBytes);
      chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`, "utf8"));
      return { boundary, payload: Buffer.concat(chunks) };
    };

    // 2. Evaluator must be blocked (403) from uploading revisions
    const evalForm = buildRevisionForm({ mode: "pages", targetPages: "2" }, "page2.pdf", replBytes);
    const evalUploadAttempt = await app.inject({
      method: "POST",
      url: `/api/v1/documents/${sampleDocId}/revisions`,
      headers: {
        "x-session-token": evaluatorToken,
        "content-type": `multipart/form-data; boundary=${evalForm.boundary}`,
      },
      payload: evalForm.payload,
    });
    expect(evalUploadAttempt.statusCode).toBe(403);

    // 3. Author uploads Page 2 replacement as a DRAFT (Rev 2)
    const draftForm = buildRevisionForm(
      { mode: "pages", targetPages: "2", releaseNote: "Revised Page 2 rubric per Area 2 feedback" },
      "page2-rev2.pdf",
      replBytes
    );
    const draftRes = await app.inject({
      method: "POST",
      url: `/api/v1/documents/${sampleDocId}/revisions`,
      headers: {
        "x-session-token": authorToken,
        "content-type": `multipart/form-data; boundary=${draftForm.boundary}`,
      },
      payload: draftForm.payload,
    });
    expect(draftRes.statusCode).toBe(201);
    const draftRev = (
      draftRes.json() as {
        revision: {
          id: string;
          revisionNumber: number;
          isPublished: boolean;
          changedPages: number[];
          pageCount: number;
          releaseNote: string | null;
        };
      }
    ).revision;
    expect(draftRev.revisionNumber).toBe(2);
    expect(draftRev.isPublished).toBe(false);
    expect(draftRev.changedPages).toEqual([1]); // 0-based index for Page 2
    expect(draftRev.pageCount).toBe(2);
    expect(draftRev.releaseNote).toContain("Revised Page 2");

    // 4. Evaluator CANNOT see draft Rev 2 in document metadata or fetch its bytes (403)
    const evalDocBefore = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${sampleDocId}`,
      headers: { "x-session-token": evaluatorToken },
    });
    expect(evalDocBefore.statusCode).toBe(200);
    expect((evalDocBefore.json() as { revisions: unknown[] }).revisions).toHaveLength(1);

    const evalDraftFile = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${sampleDocId}/revisions/${draftRev.id}/file`,
      headers: { "x-session-token": evaluatorToken },
    });
    expect(evalDraftFile.statusCode).toBe(403);

    // Editor CAN preview draft Rev 2 bytes before publishing
    const editorDraftFile = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${sampleDocId}/revisions/${draftRev.id}/file`,
      headers: { "x-session-token": editorToken },
    });
    expect(editorDraftFile.statusCode).toBe(200);

    // 5. Connect Evaluator over WebSocket, then Editor publishes Rev 2 -> live REVISION_PUBLISHED frame!
    const evalTicket = await getWsTicket(evaluatorToken, sampleDocId);
    const evalDirEvents: DirectoryEvent[] = [];
    const evalWs = new WebSocket(wsUrl);
    await new Promise<void>((resolve) => evalWs.once("open", resolve));
    evalWs.on("message", (raw) => {
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
      const { type, payload } = decodeFrame(new Uint8Array(buf));
      if (type === WS_FRAME.DIRECTORY) {
        evalDirEvents.push(decodeJsonPayload<DirectoryEvent>(payload));
      }
    });
    evalWs.send(encodeJsonFrame(WS_FRAME.AUTH, { ticket: evalTicket }));
    await new Promise<void>((resolve) => setTimeout(resolve, 120));

    // Evaluator cannot publish (403)
    const evalPubAttempt = await app.inject({
      method: "POST",
      url: `/api/v1/documents/${sampleDocId}/revisions/${draftRev.id}/publish`,
      headers: { "x-session-token": evaluatorToken },
    });
    expect(evalPubAttempt.statusCode).toBe(403);

    // Editor publishes Rev 2
    const publishRes = await app.inject({
      method: "POST",
      url: `/api/v1/documents/${sampleDocId}/revisions/${draftRev.id}/publish`,
      headers: { "x-session-token": editorToken },
    });
    expect(publishRes.statusCode).toBe(200);
    expect((publishRes.json() as { revision: { isPublished: boolean } }).revision.isPublished).toBe(
      true
    );

    await new Promise<void>((resolve) => setTimeout(resolve, 150));

    const pubEvent = evalDirEvents.find((e) => e.type === "REVISION_PUBLISHED");
    expect(pubEvent).toBeDefined();
    if (pubEvent?.type === "REVISION_PUBLISHED") {
      expect(pubEvent.revisionId).toBe(draftRev.id);
      expect(pubEvent.revisionNumber).toBe(2);
      expect(pubEvent.changedPages).toEqual([1]);
    }

    // Evaluator now sees BOTH Rev 1 (Original) and Rev 2 (Updated) and can stream Rev 2 cleanly
    const evalDocAfter = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${sampleDocId}`,
      headers: { "x-session-token": evaluatorToken },
    });
    expect((evalDocAfter.json() as { revisions: unknown[] }).revisions).toHaveLength(2);

    const evalRev2File = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${sampleDocId}/revisions/${draftRev.id}/file`,
      headers: { "x-session-token": evaluatorToken },
    });
    expect(evalRev2File.statusCode).toBe(200);

    evalWs.close();
  });

  it("exposes persistent assigned roster, bulk assignment, and 1-click access revocation", async () => {
    // 1. Admin creates a fresh evaluator for roster/bulk/revocation verification
    const bulkEvalPw = randomTestPassword();
    const createRes = await app.inject({
      method: "POST",
      url: "/api/v1/admin/users",
      headers: { "x-session-token": adminToken },
      payload: {
        email: "bulk.eval@lrqas.test",
        fullName: "Bulk Test Evaluator",
        password: bulkEvalPw,
        systemRole: "EVALUATOR",
        evaluatorArea: "AREA_2",
        mustChangePassword: false,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const bulkUserId = (createRes.json() as { user: { id: string } }).user.id;
    const bulkToken = await loginWithPassword("bulk.eval@lrqas.test", bulkEvalPw);

    // 2. Bulk assign to sampleDocId
    const bulkRes = await app.inject({
      method: "POST",
      url: `/api/v1/documents/${sampleDocId}/participants/bulk`,
      headers: { "x-session-token": authorToken },
      payload: { assignments: [{ email: "bulk.eval@lrqas.test" }] },
    });
    expect(bulkRes.statusCode).toBe(200);
    expect((bulkRes.json() as { assignedCount: number }).assignedCount).toBe(1);

    // 3. Persistent GET /participants roster includes the assigned user with Area 2 metadata
    const rosterRes = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${sampleDocId}/participants`,
      headers: { "x-session-token": adminToken },
    });
    expect(rosterRes.statusCode).toBe(200);
    const roster = (
      rosterRes.json() as {
        participants: Array<{ email: string; evaluatorArea: string | null; role: string }>;
      }
    ).participants;
    const found = roster.find((p) => p.email === "bulk.eval@lrqas.test");
    expect(found).toBeDefined();
    expect(found?.evaluatorArea).toBe("AREA_2");
    expect(found?.role).toBe("COMMENTER");

    // 4. Revoke access -> user is immediately blocked (403) and disappears from persistent roster
    const removeRes = await app.inject({
      method: "DELETE",
      url: `/api/v1/documents/${sampleDocId}/participants/${bulkUserId}`,
      headers: { "x-session-token": adminToken },
    });
    expect(removeRes.statusCode).toBe(200);

    const blockedAfterRemove = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${sampleDocId}`,
      headers: { "x-session-token": bulkToken },
    });
    expect(blockedAfterRemove.statusCode).toBe(403);
  });
});
