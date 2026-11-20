import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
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
import { PDFDocument, PDFName } from "pdf-lib";
import { MemoryBackplane, MemoryDistributedLock, MemoryTicketStore, PdfSyncGateway } from "@pdf-collab/sync-gateway";
import { createApiApp, parseCorsOriginEnv } from "./app.js";
import { stripDangerousPdfActions } from "./pdf-queue.js";
import { seedDemoWorkspace } from "./seed.js";
import { MemoryObjectStore, RailwayBucketStore } from "./storage.js";
import type { FastifyInstance } from "fastify";

describe("Collaborative PDF Platform Integration, Privacy & OCC Concurrency", () => {
  let dbConn: DbConnection;
  let objectStore: MemoryObjectStore;
  let ticketStore: MemoryTicketStore;
  let backplane: MemoryBackplane;
  let gateway: PdfSyncGateway;
  let app: FastifyInstance;
  let wsUrl: string;
  let sampleDocId: string;
  let sampleRevId: string;

  beforeAll(async () => {
    dbConn = await createDbConnection({ pgliteDir: "memory://" });
    objectStore = new MemoryObjectStore();
    ticketStore = new MemoryTicketStore();
    backplane = new MemoryBackplane();

    const seeded = await seedDemoWorkspace(dbConn.db, objectStore);
    sampleDocId = seeded.documentId;
    sampleRevId = seeded.revisionId;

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
  }, 30_000);

  afterAll(async () => {
    await app.close();
    await gateway.stop();
    await ticketStore.close();
    await backplane.close();
    await dbConn.close();
  });

  async function loginDemo(email: string): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/demo-login",
      payload: { email },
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

  it("enforces zero-leakage initials anonymity over raw WebSocket frames and live toggle", async () => {
    const aliceToken = await loginDemo("alice@acme.io");
    const bobToken = await loginDemo("bob@acme.io");
    const aaronToken = await loginDemo("aaron@acme.io");

    const bobTicket = await getWsTicket(bobToken, sampleDocId);
    const aaronTicket = await getWsTicket(aaronToken, sampleDocId);

    const bobRawFrames: string[] = [];
    const bobDirectoryEvents: DirectoryEvent[] = [];

    const bobWs = new WebSocket(wsUrl);
    await new Promise<void>((resolve) => bobWs.once("open", resolve));
    bobWs.on("message", (raw) => {
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
      bobRawFrames.push(buf.toString("utf8"));
      const { type, payload } = decodeFrame(new Uint8Array(buf));
      if (type === WS_FRAME.DIRECTORY) {
        bobDirectoryEvents.push(decodeJsonPayload<DirectoryEvent>(payload));
      }
    });
    bobWs.send(encodeJsonFrame(WS_FRAME.AUTH, { ticket: bobTicket }));

    // Wait for initial directory snapshot
    await new Promise<void>((resolve) => setTimeout(resolve, 150));

    // Connect Aaron (in INITIALS_ONLY mode) and send cursor + highlight
    const aaronWs = new WebSocket(wsUrl);
    await new Promise<void>((resolve) => aaronWs.once("open", resolve));
    aaronWs.send(encodeJsonFrame(WS_FRAME.AUTH, { ticket: aaronTicket }));
    await new Promise<void>((resolve) => setTimeout(resolve, 100));

    // Aaron emits live cursor awareness frame
    aaronWs.send(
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

    // Verify ZERO leakage of Aaron's PII in ANY frame Bob received
    const allBobTraffic = bobRawFrames.join("\n");
    expect(allBobTraffic).not.toContain("Aaron James");
    expect(allBobTraffic).not.toContain("aaron@acme.io");
    expect(allBobTraffic).not.toContain("Aaron%20James");

    const initialSnap = bobDirectoryEvents.find((e) => e.type === "DIRECTORY_SNAPSHOT");
    expect(initialSnap).toBeDefined();
    if (initialSnap?.type === "DIRECTORY_SNAPSHOT") {
      // Aaron (INITIALS_ONLY) shares "AJ" with Alice -> disambiguated as "AJ · 2" with null avatar
      const aaronProfile = initialSnap.profiles.find((p) => p.isAnonymous && p.initials === "AJ");
      expect(aaronProfile).toBeDefined();
      expect(aaronProfile?.displayName).toBe("AJ · 2");
      expect(aaronProfile?.avatarUrl).toBeNull();
    }

    // Now Alice live-toggles from FULL_NAME -> INITIALS_ONLY mid-session!
    const framesBeforeToggle = bobRawFrames.length;
    const toggleRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/documents/${sampleDocId}/me/privacy`,
      headers: { "x-session-token": aliceToken },
      payload: { privacyMode: "INITIALS_ONLY" },
    });
    expect(toggleRes.statusCode).toBe(200);

    await new Promise<void>((resolve) => setTimeout(resolve, 120));

    const postToggleFrames = bobRawFrames.slice(framesBeforeToggle).join("\n");
    expect(postToggleFrames).not.toContain("Alice Johnson");
    expect(postToggleFrames).not.toContain("alice@acme.io");

    const patchEvent = bobDirectoryEvents.find(
      (e) => e.type === "DIRECTORY_PATCH" && e.profile.isAnonymous && e.profile.initials === "AJ"
    );
    expect(patchEvent).toBeDefined();
    if (patchEvent?.type === "DIRECTORY_PATCH") {
      expect(patchEvent.profile.displayName).toBe("AJ · 1");
      expect(patchEvent.profile.avatarUrl).toBeNull();
    }

    // Restore Alice to FULL_NAME so subsequent tests start cleanly
    await app.inject({
      method: "PATCH",
      url: `/api/v1/documents/${sampleDocId}/me/privacy`,
      headers: { "x-session-token": aliceToken },
      payload: { privacyMode: "FULL_NAME" },
    });

    bobWs.close();
    aaronWs.close();
  });

  it("serializes concurrent overlapping suggestion acceptances via OCC and supersedes sibling", async () => {
    const aliceToken = await loginDemo("alice@acme.io");
    const bobToken = await loginDemo("bob@acme.io");

    const listRes = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${sampleDocId}/suggestions`,
      headers: { "x-session-token": aliceToken },
    });
    expect(listRes.statusCode).toBe(200);
    const allSugs = (listRes.json() as { suggestions: Array<{ id: string; status: string }> })
      .suggestions;
    expect(allSugs.length).toBeGreaterThanOrEqual(2);
    const [sugA, sugB] = allSugs;

    // Fire 8 concurrent competing acceptances across both overlapping suggestions
    const raceResponses = await Promise.all([
      app.inject({
        method: "POST",
        url: `/api/v1/documents/${sampleDocId}/suggestions/${sugA.id}/accept`,
        headers: { "x-session-token": aliceToken },
        payload: { expectedVersion: 1 },
      }),
      app.inject({
        method: "POST",
        url: `/api/v1/documents/${sampleDocId}/suggestions/${sugB.id}/accept`,
        headers: { "x-session-token": bobToken },
        payload: { expectedVersion: 1 },
      }),
      app.inject({
        method: "POST",
        url: `/api/v1/documents/${sampleDocId}/suggestions/${sugA.id}/accept`,
        headers: { "x-session-token": bobToken },
        payload: { expectedVersion: 1 },
      }),
      app.inject({
        method: "POST",
        url: `/api/v1/documents/${sampleDocId}/suggestions/${sugB.id}/accept`,
        headers: { "x-session-token": aliceToken },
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

    // Verify final database consistency
    const afterRes = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${sampleDocId}/suggestions`,
      headers: { "x-session-token": aliceToken },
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
    const aliceToken = await loginDemo("alice@acme.io");

    // HTTP Range request (Fast Web View streaming)
    const rangeRes = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${sampleDocId}/revisions/${sampleRevId}/file`,
      headers: {
        "x-session-token": aliceToken,
        range: "bytes=0-1023",
      },
    });
    expect(rangeRes.statusCode).toBe(206);
    expect(rangeRes.headers["accept-ranges"]).toBe("bytes");
    expect(rangeRes.rawPayload.subarray(0, 5).toString("ascii")).toBe("%PDF-");
    expect(rangeRes.rawPayload.byteLength).toBe(1024);

    // Annotated ISO 32000-2 export
    const annotatedRes = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${sampleDocId}/export?mode=annotated`,
      headers: { "x-session-token": aliceToken },
    });
    expect(annotatedRes.statusCode).toBe(200);
    expect(annotatedRes.rawPayload.subarray(0, 5).toString("ascii")).toBe("%PDF-");

    // Flattened revision export
    const flattenedRes = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${sampleDocId}/export?mode=flattened`,
      headers: { "x-session-token": aliceToken },
    });
    expect(flattenedRes.statusCode).toBe(200);
    expect(flattenedRes.rawPayload.subarray(0, 5).toString("ascii")).toBe("%PDF-");
  });

  it("synchronizes live CRDT annotations over WebSocket between two clients", async () => {
    const aliceToken = await loginDemo("alice@acme.io");
    const bobToken = await loginDemo("bob@acme.io");

    const docInfoRes = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${sampleDocId}`,
      headers: { "x-session-token": aliceToken },
    });
    const aliceActorId = (docInfoRes.json() as { me: { actorId: string } }).me.actorId;

    const aliceTicket = await getWsTicket(aliceToken, sampleDocId);
    const bobTicket = await getWsTicket(bobToken, sampleDocId);

    const bobDoc = new CollaborativePdfDoc();
    const bobWs = new WebSocket(wsUrl);
    await new Promise<void>((resolve) => bobWs.once("open", resolve));
    bobWs.on("message", (raw) => {
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
      const { type, payload } = decodeFrame(new Uint8Array(buf));
      if (type === WS_FRAME.SYNC) {
        const enc = encoding.createEncoder();
        const dec = decoding.createDecoder(payload);
        syncProtocol.readSyncMessage(dec, enc, bobDoc.doc, "remote");
      }
    });
    bobWs.send(encodeJsonFrame(WS_FRAME.AUTH, { ticket: bobTicket }));

    const aliceDoc = new CollaborativePdfDoc();
    const aliceWs = new WebSocket(wsUrl);
    await new Promise<void>((resolve) => aliceWs.once("open", resolve));
    aliceWs.send(encodeJsonFrame(WS_FRAME.AUTH, { ticket: aliceTicket }));

    await new Promise<void>((resolve) => setTimeout(resolve, 150));

    // Alice adds a new highlight and ships binary Yjs update over WS
    let updateToSend: Uint8Array = new Uint8Array();
    aliceDoc.doc.on("update", (u: Uint8Array) => {
      updateToSend = u;
    });
    const newAnnId = aliceDoc.addAnnotation({
      type: "HIGHLIGHT",
      authorActorId: aliceActorId,
      color: "#FDA4AF",
      anchor: {
        pdfRevisionId: sampleRevId,
        pageIndex: 1,
        pageRotation: 0,
        quads: [{ x: 0.1, y: 0.4, w: 0.5, h: 0.03 }],
        textPosition: { startChar: 10, endChar: 45 },
        textQuote: { exact: "Liability Cap clause", prefix: "", suffix: "" },
      },
    });

    const enc = encoding.createEncoder();
    syncProtocol.writeUpdate(enc, updateToSend);
    aliceWs.send(encodeBinaryFrame(WS_FRAME.SYNC, encoding.toUint8Array(enc)));

    await new Promise<void>((resolve) => setTimeout(resolve, 200));

    const bobSnapshot = bobDoc.getSnapshot();
    expect(bobSnapshot.annotations.some((a) => a.id === newAnnId)).toBe(true);

    aliceWs.close();
    bobWs.close();
  });

  it("exposes Railway healthcheck, feature flags, and parses multi-origin CORS config", async () => {
    const res = await app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      status: string;
      service: string;
      storage: string;
      featureFlags: string;
    };
    expect(body.status).toBe("ok");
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
  });

  it("uploads, reads, and range-streams via zero-AWS RailwayBucketStore with SigV4 signing", async () => {
    // 1. Verify Railway Storage Bucket virtual-hosted URL convention (https://<bucket>.t3.storageapi.dev/<key>)
    const prodBucket = new RailwayBucketStore({
      bucket: "foliosync-pdfs",
      endpoint: "https://t3.storageapi.dev",
      region: "auto",
      accessKeyId: "test-key",
      secretAccessKey: "test-secret",
    });
    const built = prodBucket.buildObjectUrl("pdfs/test.pdf");
    expect(built.url.toString()).toBe("https://foliosync-pdfs.t3.storageapi.dev/pdfs/test.pdf");

    // 2. Round-trip PUT, HEAD, GET, and HTTP 206 Range GET against local HTTP mock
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

      // Every request must carry a valid SigV4 Authorization header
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
    // 1. Register an outsider who is NOT a participant on sampleDocId
    const regRes = await app.inject({
      method: "POST",
      url: "/api/v1/auth/register",
      payload: {
        email: "outsider@example.com",
        password: "InitialPassword123!",
        fullName: "Elena Outsider",
      },
    });
    expect(regRes.statusCode).toBe(201);
    expect(regRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(regRes.headers["x-frame-options"]).toBe("DENY");
    const outsiderToken = (regRes.json() as { sessionToken: string }).sessionToken;

    // 2. Outsider must be blocked (403 ACCESS_DENIED) from viewing doc, streaming PDF, or minting WS ticket
    const deniedDoc = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${sampleDocId}`,
      headers: { "x-session-token": outsiderToken },
    });
    expect(deniedDoc.statusCode).toBe(403);

    const deniedFile = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${sampleDocId}/revisions/${sampleRevId}/file`,
      headers: { "x-session-token": outsiderToken },
    });
    expect(deniedFile.statusCode).toBe(403);

    const deniedTicket = await app.inject({
      method: "POST",
      url: `/api/v1/documents/${sampleDocId}/ws-ticket`,
      headers: { "x-session-token": outsiderToken },
    });
    expect(deniedTicket.statusCode).toBe(403);

    // 3. Owner (Alice) mints a revocable VIEWER share link
    const aliceToken = await loginDemo("alice@acme.io");
    const linkRes = await app.inject({
      method: "POST",
      url: `/api/v1/documents/${sampleDocId}/share-links`,
      headers: { "x-session-token": aliceToken },
      payload: { role: "VIEWER", expiresInHours: 24 },
    });
    expect(linkRes.statusCode).toBe(201);
    const { id: linkId, token: shareToken } = linkRes.json() as { id: string; token: string };

    // 4. Outsider redeems the share link and gains VIEWER access
    const redeemRes = await app.inject({
      method: "POST",
      url: `/api/v1/share-links/${shareToken}/redeem`,
      headers: { "x-session-token": outsiderToken },
    });
    expect(redeemRes.statusCode).toBe(200);
    expect((redeemRes.json() as { role: string }).role).toBe("VIEWER");

    const allowedDoc = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${sampleDocId}`,
      headers: { "x-session-token": outsiderToken },
    });
    expect(allowedDoc.statusCode).toBe(200);

    // 5. Owner revokes the share link -> subsequent redemption is rejected (404)
    const revokeRes = await app.inject({
      method: "DELETE",
      url: `/api/v1/documents/${sampleDocId}/share-links/${linkId}`,
      headers: { "x-session-token": aliceToken },
    });
    expect(revokeRes.statusCode).toBe(200);

    const revokedRedeem = await app.inject({
      method: "POST",
      url: `/api/v1/share-links/${shareToken}/redeem`,
      headers: { "x-session-token": outsiderToken },
    });
    expect(revokedRedeem.statusCode).toBe(404);

    // 6. Password reset invalidates old session and activates new password
    const resetReq = await app.inject({
      method: "POST",
      url: "/api/v1/auth/password-reset/request",
      payload: { email: "outsider@example.com" },
    });
    expect(resetReq.statusCode).toBe(200);
    const { devResetToken } = resetReq.json() as { devResetToken: string };
    expect(devResetToken).toBeTruthy();

    const confirmRes = await app.inject({
      method: "POST",
      url: "/api/v1/auth/password-reset/confirm",
      payload: { token: devResetToken, newPassword: "UpdatedPassword456!" },
    });
    expect(confirmRes.statusCode).toBe(200);

    // Old session must be revoked
    const staleMe = await app.inject({
      method: "GET",
      url: "/api/v1/auth/me",
      headers: { "x-session-token": outsiderToken },
    });
    expect(staleMe.statusCode).toBe(401);

    // Login with new password succeeds
    const newLogin = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { email: "outsider@example.com", password: "UpdatedPassword456!" },
    });
    expect(newLogin.statusCode).toBe(200);
  });

  it("strips dangerous PDF JavaScript triggers and enforces distributed lock exclusivity", async () => {
    // 1. Verify PDF catalog JavaScript / OpenAction stripping
    const pdf = await PDFDocument.create();
    pdf.addPage([612, 792]);
    pdf.catalog.set(PDFName.of("OpenAction"), pdf.context.obj({ S: PDFName.of("JavaScript") }));
    expect(pdf.catalog.has(PDFName.of("OpenAction"))).toBe(true);
    const stripped = stripDangerousPdfActions(pdf);
    expect(stripped).toBe(true);
    expect(pdf.catalog.has(PDFName.of("OpenAction"))).toBe(false);

    // 2. Verify distributed compaction mutex blocks concurrent acquisition until released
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
});
