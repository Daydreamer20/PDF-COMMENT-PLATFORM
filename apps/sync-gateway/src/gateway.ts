import crypto from "node:crypto";
import type http from "node:http";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import * as decoding from "lib0/decoding";

const syncTracer = trace.getTracer("foliosync.sync-gateway");
import * as encoding from "lib0/encoding";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import { WebSocket, WebSocketServer } from "ws";
import {
  decodeFrame,
  decodeJsonPayload,
  encodeBinaryFrame,
  encodeJsonFrame,
  getEvaluatorAreaMeta,
  PresenceCursorPayloadSchema,
  WS_FRAME,
  type AnonymityPolicy,
  type DirectoryEvent,
  type EvaluatorArea,
  type PresenceCursorPayload,
  type PrivacyMode,
  type ProjectedActorProfile,
  type Role,
} from "@pdf-collab/shared-types";
import { CollaborativePdfDoc, validateYjsUpdateForActor } from "@pdf-collab/crdt-schema";
import {
  and,
  type AppDb,
  asc,
  desc,
  documentParticipants,
  documents,
  documentYjsSnapshots,
  documentYjsUpdates,
  eq,
  lte,
  suggestions,
  users,
} from "@pdf-collab/db";
import { extractInitials } from "@pdf-collab/shared-types";
import {
  docBackplaneChannel,
  MemoryDistributedLock,
  type BackplaneMessage,
  type IDistributedLock,
  type IRealtimeBackplane,
  type ITicketStore,
} from "./backplane.js";

const MAX_WS_FRAME_BYTES = 256 * 1024; // 256 KB DoS limit
const COMPACTION_THRESHOLD_UPDATES = 150;
const DISTANT_PAGE_CURSOR_THROTTLE_MS = 1800;

interface ClientSession {
  ws: WebSocket;
  connectionId: string;
  documentId: string;
  userId: string;
  actorId: string;
  role: Role;
  privacyMode: PrivacyMode;
  viewportPages: [number, number];
  lastDistantRelayAt: Map<string, number>;
  lastPresence: PresenceCursorPayload | null;
  lastHeartbeatAt: number;
  awarenessCountWindow: { count: number; resetAt: number };
  syncCountWindow: { count: number; resetAt: number };
}

interface DocumentRoom {
  documentId: string;
  crdt: CollaborativePdfDoc;
  clients: Set<ClientSession>;
  pendingWalUpdates: Array<{ update: Buffer; actorId: string | null }>;
  walFlushTimer: ReturnType<typeof setTimeout> | null;
  walCountSinceSnapshot: number;
  unsubscribeBackplane: () => void;
}

export interface SyncGatewayOptions {
  db: AppDb;
  ticketStore: ITicketStore;
  backplane: IRealtimeBackplane;
  distributedLock?: IDistributedLock;
  port?: number;
  host?: string;
  server?: http.Server;
}

export function projectParticipantProfile(input: {
  actorId: string;
  fullName: string;
  avatarUrl: string | null;
  role: Role;
  privacyMode: PrivacyMode;
  anonymityPolicy: AnonymityPolicy;
  assignedColor: string;
  disambiguator: string | null;
  evaluatorArea?: EvaluatorArea | string | null;
}): ProjectedActorProfile {
  const initials = extractInitials(input.fullName);
  const areaMeta = getEvaluatorAreaMeta(input.evaluatorArea);
  const effectiveColor = areaMeta ? areaMeta.accentHex : input.assignedColor;
  const evaluatorArea = areaMeta ? areaMeta.code : null;
  const effectiveAnonymous =
    input.privacyMode === "INITIALS_ONLY" || input.anonymityPolicy === "STRICT_BLIND_REVIEW";

  if (effectiveAnonymous) {
    const label = input.disambiguator ? `${initials} · ${input.disambiguator}` : initials;
    return {
      actorId: input.actorId,
      displayName: label,
      initials,
      avatarUrl: null, // Strictly strip avatar photo in initials mode
      color: effectiveColor,
      disambiguator: input.disambiguator,
      role: input.role,
      evaluatorArea,
      isAnonymous: true,
    };
  }

  return {
    actorId: input.actorId,
    displayName: input.fullName,
    initials,
    avatarUrl: input.avatarUrl,
    color: effectiveColor,
    disambiguator: input.disambiguator,
    role: input.role,
    evaluatorArea,
    isAnonymous: false,
  };
}

export class PdfSyncGateway {
  readonly nodeId = crypto.randomUUID();
  private readonly db: AppDb;
  private readonly ticketStore: ITicketStore;
  private readonly backplane: IRealtimeBackplane;
  private readonly distributedLock: IDistributedLock;
  private readonly rooms = new Map<string, DocumentRoom>();
  private wss: WebSocketServer | null = null;
  private heartbeatInterval: ReturnType<typeof setInterval> | null = null;
  private boundPort = 0;

  constructor(options: SyncGatewayOptions) {
    this.db = options.db;
    this.ticketStore = options.ticketStore;
    this.backplane = options.backplane;
    this.distributedLock = options.distributedLock ?? new MemoryDistributedLock();
  }

  get port(): number {
    return this.boundPort;
  }

  getStats(): { nodeId: string; activeRooms: number; activeConnections: number } {
    let activeConnections = 0;
    for (const room of this.rooms.values()) {
      activeConnections += room.clients.size;
    }
    return {
      nodeId: this.nodeId,
      activeRooms: this.rooms.size,
      activeConnections,
    };
  }

  async start(options: {
    port?: number;
    host?: string;
    server?: http.Server;
    path?: string;
  }): Promise<number> {
    this.wss = options.server
      ? new WebSocketServer({
          server: options.server,
          path: options.path,
          maxPayload: MAX_WS_FRAME_BYTES,
        })
      : new WebSocketServer({
          port: options.port ?? 4001,
          host: options.host ?? "0.0.0.0",
          path: options.path,
          maxPayload: MAX_WS_FRAME_BYTES,
        });

    this.wss.on("connection", (ws) => {
      this.handleConnection(ws);
    });

    if (!options.server) {
      await new Promise<void>((resolve, reject) => {
        this.wss!.once("listening", () => resolve());
        this.wss!.once("error", (err) => reject(err));
      });
      const addr = this.wss.address();
      this.boundPort = typeof addr === "object" && addr ? addr.port : options.port ?? 4001;
    }

    // Evict stale ghost cursors every 10s
    this.heartbeatInterval = setInterval(() => {
      const now = Date.now();
      for (const room of this.rooms.values()) {
        for (const client of room.clients) {
          if (now - client.lastHeartbeatAt > 45_000) {
            client.ws.terminate();
          }
        }
      }
    }, 10_000);

    return this.boundPort;
  }

  async stop(): Promise<void> {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }

    for (const room of this.rooms.values()) {
      await this.flushWal(room);
      room.unsubscribeBackplane();
      for (const client of room.clients) {
        client.ws.close(1001, "Server shutting down");
      }
    }
    this.rooms.clear();

    if (this.wss) {
      await new Promise<void>((resolve) => {
        this.wss!.close(() => resolve());
      });
      this.wss = null;
    }
  }

  private handleConnection(ws: WebSocket): void {
    let session: ClientSession | null = null;
    const authTimeout = setTimeout(() => {
      if (!session) {
        this.sendError(ws, "AUTH_TIMEOUT", "Authentication handshake timed out.");
        ws.close(4001, "Auth timeout");
      }
    }, 8_000);

    ws.on("message", async (raw) => {
      try {
        const bytes =
          raw instanceof Buffer
            ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
            : Array.isArray(raw)
              ? new Uint8Array(Buffer.concat(raw))
              : new Uint8Array(raw as ArrayBuffer);

        if (bytes.byteLength > MAX_WS_FRAME_BYTES) {
          this.sendError(ws, "PAYLOAD_TOO_LARGE", "Frame exceeds 256KB maximum.");
          return;
        }

        const { type, payload } = decodeFrame(bytes);

        if (!session) {
          if (type !== WS_FRAME.AUTH) {
            this.sendError(ws, "UNAUTHENTICATED", "First WebSocket frame must be AUTH.");
            ws.close(4003, "Unauthenticated");
            return;
          }
          clearTimeout(authTimeout);
          const { ticket } = decodeJsonPayload<{ ticket: string }>(payload);
          const claims = await this.ticketStore.consume(ticket);
          if (!claims) {
            this.sendError(ws, "INVALID_TICKET", "WebSocket ticket is invalid or expired.");
            ws.close(4003, "Invalid ticket");
            return;
          }

          session = {
            ws,
            connectionId: crypto.randomUUID(),
            documentId: claims.documentId,
            userId: claims.userId,
            actorId: claims.actorId,
            role: claims.role,
            privacyMode: claims.privacyMode,
            viewportPages: [0, 2],
            lastDistantRelayAt: new Map(),
            lastPresence: null,
            lastHeartbeatAt: Date.now(),
            awarenessCountWindow: { count: 0, resetAt: Date.now() + 1000 },
            syncCountWindow: { count: 0, resetAt: Date.now() + 1000 },
          };

          await this.joinRoom(session);
          return;
        }

        session.lastHeartbeatAt = Date.now();

        switch (type) {
          case WS_FRAME.SYNC:
            await this.handleSyncFrame(session, payload);
            break;
          case WS_FRAME.AWARENESS:
            this.handleAwarenessFrame(session, payload);
            break;
          case WS_FRAME.HEARTBEAT:
            ws.send(encodeJsonFrame(WS_FRAME.HEARTBEAT, { ts: Date.now() }));
            break;
          default:
            this.sendError(ws, "UNKNOWN_FRAME", "Unsupported frame discriminator.");
        }
      } catch (err) {
        this.sendError(
          ws,
          "PROTOCOL_ERROR",
          err instanceof Error ? err.message : "Failed to process frame"
        );
      }
    });

    ws.on("close", () => {
      clearTimeout(authTimeout);
      if (session) {
        void this.leaveRoom(session);
      }
    });
  }

  private async getOrLoadRoom(documentId: string): Promise<DocumentRoom> {
    const existing = this.rooms.get(documentId);
    if (existing) return existing;

    const crdt = new CollaborativePdfDoc();

    // Hydrate latest snapshot + subsequent WAL updates from PostgreSQL
    const snapshots = await this.db
      .select()
      .from(documentYjsSnapshots)
      .where(eq(documentYjsSnapshots.documentId, documentId))
      .orderBy(desc(documentYjsSnapshots.version))
      .limit(1);

    if (snapshots[0]?.stateBlob) {
      Y.applyUpdate(crdt.doc, new Uint8Array(snapshots[0].stateBlob), "db-hydrate");
    }

    const updates = await this.db
      .select()
      .from(documentYjsUpdates)
      .where(eq(documentYjsUpdates.documentId, documentId))
      .orderBy(asc(documentYjsUpdates.seq));

    for (const row of updates) {
      Y.applyUpdate(crdt.doc, new Uint8Array(row.updateBlob), "db-hydrate");
    }

    const room: DocumentRoom = {
      documentId,
      crdt,
      clients: new Set(),
      pendingWalUpdates: [],
      walFlushTimer: null,
      walCountSinceSnapshot: updates.length,
      unsubscribeBackplane: () => {},
    };

    room.unsubscribeBackplane = this.backplane.subscribe(
      docBackplaneChannel(documentId),
      (msg: BackplaneMessage) => {
        if (msg.originNodeId === this.nodeId) return;
        this.handleBackplaneMessage(room, msg);
      }
    );

    this.rooms.set(documentId, room);
    return room;
  }

  private handleBackplaneMessage(room: DocumentRoom, msg: BackplaneMessage): void {
    if (msg.kind === "YJS_UPDATE") {
      const update = new Uint8Array(Buffer.from(msg.updateBase64, "base64"));
      Y.applyUpdate(room.crdt.doc, update, "backplane");
      this.broadcastYjsUpdate(room, update, null);
      return;
    }

    if (msg.kind === "DIRECTORY_EVENT") {
      // Update cached privacyMode on any local connection belonging to patched actor
      if (msg.event.type === "DIRECTORY_PATCH") {
        for (const client of room.clients) {
          if (client.actorId === msg.event.profile.actorId) {
            client.privacyMode = msg.event.profile.isAnonymous ? "INITIALS_ONLY" : "FULL_NAME";
          }
        }
      }
      const frame = encodeJsonFrame(WS_FRAME.DIRECTORY, msg.event);
      for (const client of room.clients) {
        if (client.ws.readyState === WebSocket.OPEN) {
          client.ws.send(frame);
        }
      }
      return;
    }

    if (msg.kind === "SERVER_SUGGESTION_DECISION") {
      const generatedUpdates: Uint8Array[] = [];
      const capture = (u: Uint8Array, origin: unknown) => {
        if (origin === "server-occ") generatedUpdates.push(u);
      };
      room.crdt.doc.on("update", capture);
      try {
        for (const d of msg.decisions) {
          room.crdt.applyServerSuggestionDecision(d);
        }
      } finally {
        room.crdt.doc.off("update", capture);
      }

      for (const u of generatedUpdates) {
        this.enqueueWalUpdate(room, u, null);
        this.broadcastYjsUpdate(room, u, null);
      }
    }
  }

  private async buildDirectorySnapshot(
    documentId: string,
    selfActorId: string,
    selfPrivacyMode: PrivacyMode
  ): Promise<DirectoryEvent> {
    const [docRow] = await this.db
      .select()
      .from(documents)
      .where(eq(documents.id, documentId))
      .limit(1);

    const anonymityPolicy = (docRow?.anonymityPolicy as AnonymityPolicy) ?? "STANDARD";

    const rows = await this.db
      .select({
        actorId: documentParticipants.actorId,
        role: documentParticipants.role,
        privacyMode: documentParticipants.privacyMode,
        assignedColor: documentParticipants.assignedColor,
        disambiguator: documentParticipants.disambiguator,
        fullName: users.fullName,
        avatarUrl: users.avatarUrl,
        evaluatorArea: users.evaluatorArea,
      })
      .from(documentParticipants)
      .innerJoin(users, eq(documentParticipants.userId, users.id))
      .where(eq(documentParticipants.documentId, documentId));

    const profiles = rows.map((row) =>
      projectParticipantProfile({
        actorId: row.actorId,
        fullName: row.fullName,
        avatarUrl: row.avatarUrl,
        role: row.role as Role,
        privacyMode: row.privacyMode as PrivacyMode,
        anonymityPolicy,
        assignedColor: row.assignedColor,
        disambiguator: row.disambiguator,
        evaluatorArea: row.evaluatorArea,
      })
    );

    return {
      type: "DIRECTORY_SNAPSHOT",
      profiles,
      selfActorId,
      selfPrivacyMode,
      anonymityPolicy,
    };
  }

  private async joinRoom(session: ClientSession): Promise<void> {
    const room = await this.getOrLoadRoom(session.documentId);
    room.clients.add(session);

    // 1. Send Server-Projected Directory Snapshot (ZERO PII for anonymous peers)
    const directorySnapshot = await this.buildDirectorySnapshot(
      session.documentId,
      session.actorId,
      session.privacyMode
    );
    session.ws.send(encodeJsonFrame(WS_FRAME.DIRECTORY, directorySnapshot));

    // 2. Send Yjs SyncStep1 + immediate full state SyncStep2 so client hydrates fast
    const encStep1 = encoding.createEncoder();
    syncProtocol.writeSyncStep1(encStep1, room.crdt.doc);
    session.ws.send(encodeBinaryFrame(WS_FRAME.SYNC, encoding.toUint8Array(encStep1)));

    const encStep2 = encoding.createEncoder();
    syncProtocol.writeSyncStep2(encStep2, room.crdt.doc);
    session.ws.send(encodeBinaryFrame(WS_FRAME.SYNC, encoding.toUint8Array(encStep2)));

    // 3. Send current presence state of existing peers to newly joined client
    for (const peer of room.clients) {
      if (peer !== session && peer.lastPresence) {
        session.ws.send(encodeJsonFrame(WS_FRAME.AWARENESS, peer.lastPresence));
      }
    }
  }

  private async leaveRoom(session: ClientSession): Promise<void> {
    const room = this.rooms.get(session.documentId);
    if (!room) return;
    room.clients.delete(session);

    // Check if the same actor still has another active tab in the room
    const stillActive = Array.from(room.clients).some((c) => c.actorId === session.actorId);
    if (!stillActive) {
      const removeEvent: DirectoryEvent = {
        type: "PRESENCE_REMOVE",
        actorId: session.actorId,
      };
      const frame = encodeJsonFrame(WS_FRAME.DIRECTORY, removeEvent);
      for (const peer of room.clients) {
        if (peer.ws.readyState === WebSocket.OPEN) {
          peer.ws.send(frame);
        }
      }
    }

    if (room.clients.size === 0) {
      await this.flushWal(room);
      if (room.walCountSinceSnapshot > 0) {
        await this.compactRoomSnapshot(room);
      }
      room.unsubscribeBackplane();
      this.rooms.delete(room.documentId);
    }
  }

  private checkRateLimit(win: { count: number; resetAt: number }, maxPerSec: number): boolean {
    const now = Date.now();
    if (now > win.resetAt) {
      win.count = 0;
      win.resetAt = now + 1000;
    }
    win.count += 1;
    return win.count <= maxPerSec;
  }

  private async handleSyncFrame(session: ClientSession, payload: Uint8Array): Promise<void> {
    if (!this.checkRateLimit(session.syncCountWindow, 40)) {
      this.sendError(session.ws, "RATE_LIMITED", "Too many CRDT sync updates per second.");
      return;
    }

    const room = this.rooms.get(session.documentId);
    if (!room) return;

    const decoder = decoding.createDecoder(payload);
    const messageType = decoding.readVarUint(decoder);

    if (messageType === syncProtocol.messageYjsSyncStep1) {
      const sv = decoding.readVarUint8Array(decoder);
      const encoder = encoding.createEncoder();
      syncProtocol.writeSyncStep2(encoder, room.crdt.doc, sv);
      session.ws.send(encodeBinaryFrame(WS_FRAME.SYNC, encoding.toUint8Array(encoder)));
      return;
    }

    if (
      messageType === syncProtocol.messageYjsSyncStep2 ||
      messageType === syncProtocol.messageYjsUpdate
    ) {
      const update = decoding.readVarUint8Array(decoder);
      if (update.byteLength === 0) return;

      // Server-side RBAC, actor spoofing, and OCC status guard
      const currentState = Y.encodeStateAsUpdate(room.crdt.doc);
      const validation = validateYjsUpdateForActor(
        currentState,
        update,
        session.actorId,
        session.role
      );
      if (!validation.allowed) {
        this.sendError(session.ws, "FORBIDDEN_MUTATION", validation.reason ?? "Mutation rejected.");
        // Re-sync authoritative state back to the offending client so local UI reverts cleanly
        const revertEncoder = encoding.createEncoder();
        syncProtocol.writeSyncStep2(revertEncoder, room.crdt.doc);
        session.ws.send(encodeBinaryFrame(WS_FRAME.SYNC, encoding.toUint8Array(revertEncoder)));
        return;
      }

      const beforeSuggestionIds = new Set(room.crdt.getSnapshot().suggestions.map((s) => s.id));
      Y.applyUpdate(room.crdt.doc, update, session.connectionId);

      // Index any newly created PENDING suggestions into PostgreSQL for OCC acceptance
      const afterSnap = room.crdt.getSnapshot();
      const newlyAddedSuggestions = afterSnap.suggestions.filter(
        (s) => !beforeSuggestionIds.has(s.id)
      );
      for (const s of newlyAddedSuggestions) {
        await this.db
          .insert(suggestions)
          .values({
            id: s.id,
            documentId: room.documentId,
            revisionId: s.anchor.pdfRevisionId,
            annotationId: s.annotationId,
            threadId: s.threadId,
            authorActorId: s.authorActorId,
            pageIndex: s.anchor.pageIndex,
            startChar: s.anchor.textPosition.startChar,
            endChar: s.anchor.textPosition.endChar,
            quadsJson: s.anchor.quads,
            operation: s.operation,
            originalText: s.originalText,
            proposedText: s.proposedText,
            status: "PENDING",
            supersededById: null,
            commitSeq: null,
            version: 1,
          })
          .onConflictDoNothing();
      }

      this.enqueueWalUpdate(room, update, session.actorId);
      this.broadcastYjsUpdate(room, update, session.connectionId);

      // Fan out to any other Sync Gateway nodes via Redis/Memory backplane
      await this.backplane.publish(docBackplaneChannel(room.documentId), {
        kind: "YJS_UPDATE",
        documentId: room.documentId,
        originNodeId: this.nodeId,
        updateBase64: Buffer.from(update).toString("base64"),
      });
    }
  }

  /**
   * Ephemeral Awareness relay with:
   * - Server-forced actorId (prevents cursor identity spoofing)
   * - Viewport-based spatial interest management (full-rate on overlapping pages,
   *   throttled page-location heartbeats to distant pages)
   */
  private handleAwarenessFrame(session: ClientSession, payload: Uint8Array): void {
    if (!this.checkRateLimit(session.awarenessCountWindow, 45)) {
      return; // Silently drop excess pointer bursts
    }

    const room = this.rooms.get(session.documentId);
    if (!room) return;

    const raw = decodeJsonPayload<Record<string, unknown>>(payload);
    // Force authoritative server-side actorId so clients can never spoof identity or inject PII
    const parsed = PresenceCursorPayloadSchema.safeParse({
      ...raw,
      actorId: session.actorId,
      updatedAt: Date.now(),
    });
    if (!parsed.success) return;

    const presence = parsed.data;
    session.viewportPages = presence.viewportPages;
    session.lastPresence = presence;

    const fullFrame = encodeJsonFrame(WS_FRAME.AWARENESS, presence);
    const now = Date.now();

    for (const peer of room.clients) {
      if (peer === session || peer.ws.readyState !== WebSocket.OPEN) continue;

      const senderPage = presence.pageIndex;
      const [peerStart, peerEnd] = peer.viewportPages;
      const isNearby =
        senderPage === null || (senderPage >= peerStart - 1 && senderPage <= peerEnd + 1);

      if (isNearby) {
        peer.ws.send(fullFrame);
      } else {
        const lastSent = peer.lastDistantRelayAt.get(session.actorId) ?? 0;
        if (now - lastSent >= DISTANT_PAGE_CURSOR_THROTTLE_MS) {
          peer.lastDistantRelayAt.set(session.actorId, now);
          const summaryFrame = encodeJsonFrame(WS_FRAME.AWARENESS, {
            ...presence,
            normX: null,
            normY: null,
            selectionQuads: undefined,
          });
          peer.ws.send(summaryFrame);
        }
      }
    }
  }

  private broadcastYjsUpdate(
    room: DocumentRoom,
    update: Uint8Array,
    excludeConnectionId: string | null
  ): void {
    const encoder = encoding.createEncoder();
    syncProtocol.writeUpdate(encoder, update);
    const frame = encodeBinaryFrame(WS_FRAME.SYNC, encoding.toUint8Array(encoder));

    for (const peer of room.clients) {
      if (peer.connectionId === excludeConnectionId) continue;
      if (peer.ws.readyState === WebSocket.OPEN) {
        peer.ws.send(frame);
      }
    }
  }

  private enqueueWalUpdate(room: DocumentRoom, update: Uint8Array, actorId: string | null): void {
    room.pendingWalUpdates.push({ update: Buffer.from(update), actorId });
    if (room.pendingWalUpdates.length >= 25) {
      void this.flushWal(room);
      return;
    }
    if (!room.walFlushTimer) {
      room.walFlushTimer = setTimeout(() => {
        room.walFlushTimer = null;
        void this.flushWal(room);
      }, 300);
    }
  }

  private async flushWal(room: DocumentRoom): Promise<void> {
    if (room.walFlushTimer) {
      clearTimeout(room.walFlushTimer);
      room.walFlushTimer = null;
    }
    if (room.pendingWalUpdates.length === 0) return;

    const batch = room.pendingWalUpdates.splice(0, room.pendingWalUpdates.length);
    await this.db.insert(documentYjsUpdates).values(
      batch.map((item) => ({
        documentId: room.documentId,
        updateBlob: item.update,
        actorId: item.actorId,
      }))
    );

    room.walCountSinceSnapshot += batch.length;
    if (room.walCountSinceSnapshot >= COMPACTION_THRESHOLD_UPDATES) {
      await this.compactRoomSnapshot(room);
    }
  }

  private async compactRoomSnapshot(room: DocumentRoom): Promise<void> {
    const release = await this.distributedLock.acquire(
      `doc:${room.documentId}:compact_lock`,
      15_000
    );
    if (!release) {
      // Another sync-gateway replica is actively compacting this document
      return;
    }

    return syncTracer.startActiveSpan(
      "crdt.compact_snapshot",
      {
        attributes: {
          "document.id": room.documentId,
          "crdt.wal_count": room.walCountSinceSnapshot,
        },
      },
      async (span) => {
        try {
          // Re-read latest snapshot + WAL rows up to current max seq so multi-replica
          // concurrent updates are merged atomically and never lost during pruning.
          const mergedDoc = new Y.Doc();
          const latest = await this.db
            .select()
            .from(documentYjsSnapshots)
            .where(eq(documentYjsSnapshots.documentId, room.documentId))
            .orderBy(desc(documentYjsSnapshots.version))
            .limit(1);
          if (latest[0]?.stateBlob) {
            Y.applyUpdate(mergedDoc, new Uint8Array(latest[0].stateBlob));
          }

          const walRows = await this.db
            .select()
            .from(documentYjsUpdates)
            .where(eq(documentYjsUpdates.documentId, room.documentId))
            .orderBy(asc(documentYjsUpdates.seq));

          if (walRows.length === 0) {
            room.walCountSinceSnapshot = 0;
            return;
          }

          let maxCompactedSeq = 0;
          for (const row of walRows) {
            Y.applyUpdate(mergedDoc, new Uint8Array(row.updateBlob));
            if (row.seq > maxCompactedSeq) maxCompactedSeq = row.seq;
          }
          // Also include live in-memory state in case local doc holds uncompacted ops
          Y.applyUpdate(mergedDoc, Y.encodeStateAsUpdate(room.crdt.doc));

          const merged = Buffer.from(Y.encodeStateAsUpdate(mergedDoc));
          const nextVersion = (latest[0]?.version ?? 0) + 1;

          await this.db.insert(documentYjsSnapshots).values({
            id: crypto.randomUUID(),
            documentId: room.documentId,
            version: nextVersion,
            stateBlob: merged,
          });

          // Only prune WAL entries strictly <= maxCompactedSeq (preserves concurrent writes!)
          await this.db
            .delete(documentYjsUpdates)
            .where(
              and(
                eq(documentYjsUpdates.documentId, room.documentId),
                lte(documentYjsUpdates.seq, maxCompactedSeq)
              )
            );

          room.walCountSinceSnapshot = 0;
          span.setAttribute("crdt.snapshot_version", nextVersion);
          span.setAttribute("crdt.snapshot_bytes", merged.byteLength);
          span.setAttribute("crdt.compacted_wal_rows", walRows.length);
        } catch (err) {
          span.recordException(err as Error);
          span.setStatus({ code: SpanStatusCode.ERROR, message: (err as Error).message });
          throw err;
        } finally {
          await release();
          span.end();
        }
      }
    );
  }

  private sendError(ws: WebSocket, code: string, message: string): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(encodeJsonFrame(WS_FRAME.ERROR, { code, message }));
    }
  }
}
