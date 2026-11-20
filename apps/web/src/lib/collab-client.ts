import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { IndexeddbPersistence } from "y-indexeddb";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import { CollaborativePdfDoc, type DocumentCrdtState } from "@pdf-collab/crdt-schema";
import {
  decodeFrame,
  decodeJsonPayload,
  encodeBinaryFrame,
  encodeJsonFrame,
  WS_FRAME,
  type ActiveTool,
  type AnonymityPolicy,
  type DirectoryEvent,
  type NormalizedQuad,
  type PresenceCursorPayload,
  type PrivacyMode,
  type ProjectedActorProfile,
} from "@pdf-collab/shared-types";
import { apiClient } from "./api-client";

export type ConnectionState = "CONNECTING" | "CONNECTED" | "RECONNECTING" | "OFFLINE";

/**
 * Zero-React-re-render cursor store for 60fps interpolated remote cursors.
 * Incoming 20-30 Hz WebSocket awareness packets mutate this map directly,
 * while page cursor overlays animate via requestAnimationFrame + translate3d.
 */
export class RemoteCursorBus {
  readonly cursors = new Map<string, PresenceCursorPayload>();
  private readonly listeners = new Set<() => void>();

  upsert(payload: PresenceCursorPayload): void {
    this.cursors.set(payload.actorId, payload);
    for (const fn of this.listeners) fn();
  }

  remove(actorId: string): void {
    if (this.cursors.delete(actorId)) {
      for (const fn of this.listeners) fn();
    }
  }

  clear(): void {
    this.cursors.clear();
    for (const fn of this.listeners) fn();
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}

export interface CollabCallbacks {
  onConnectionChange: (state: ConnectionState) => void;
  onCrdtStateChange: (snapshot: DocumentCrdtState) => void;
  onDirectoryChange: (
    profiles: Map<string, ProjectedActorProfile>,
    anonymityPolicy: AnonymityPolicy
  ) => void;
  onActivePresenceSummary: (activeActors: Map<string, { pageIndex: number | null; idle: boolean }>) => void;
  onServerError: (code: string, message: string) => void;
  onSuggestionEvent?: (event: Extract<DirectoryEvent, { type: "SUGGESTION_STATE_CHANGED" }>) => void;
  onRevisionPublished?: (event: Extract<DirectoryEvent, { type: "REVISION_PUBLISHED" }>) => void;
}

export class CollaborativeSessionClient {
  readonly documentId: string;
  readonly selfActorId: string;
  readonly crdt: CollaborativePdfDoc;
  readonly cursorBus = new RemoteCursorBus();

  private readonly callbacks: CollabCallbacks;
  private readonly profiles = new Map<string, ProjectedActorProfile>();
  private readonly activePresenceSummary = new Map<string, { pageIndex: number | null; idle: boolean }>();
  private anonymityPolicy: AnonymityPolicy = "STANDARD";
  private ws: WebSocket | null = null;
  private idb: IndexeddbPersistence | null = null;
  private destroyed = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private lastAwarenessSentAt = 0;
  private lastSentCoords: { pageIndex: number | null; normX: number | null; normY: number | null } = {
    pageIndex: null,
    normX: null,
    normY: null,
  };
  private currentViewportPages: [number, number] = [0, 2];

  constructor(
    documentId: string,
    selfActorId: string,
    initialProfiles: ProjectedActorProfile[],
    initialPolicy: AnonymityPolicy,
    callbacks: CollabCallbacks
  ) {
    this.documentId = documentId;
    this.selfActorId = selfActorId;
    this.callbacks = callbacks;
    this.anonymityPolicy = initialPolicy;
    for (const p of initialProfiles) {
      this.profiles.set(p.actorId, p);
    }

    this.crdt = new CollaborativePdfDoc();

    // Offline resilience via IndexedDB
    if (typeof window !== "undefined") {
      this.idb = new IndexeddbPersistence(`lrqas-doc-${documentId}`, this.crdt.doc);
      this.idb.on("synced", () => {
        this.callbacks.onCrdtStateChange(this.crdt.getSnapshot());
      });
    }

    this.crdt.doc.on("update", (update: Uint8Array, origin: unknown) => {
      this.callbacks.onCrdtStateChange(this.crdt.getSnapshot());

      if (origin === "remote" || origin === "idb" || origin === this.idb) return;
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        const enc = encoding.createEncoder();
        syncProtocol.writeUpdate(enc, update);
        this.ws.send(encodeBinaryFrame(WS_FRAME.SYNC, encoding.toUint8Array(enc)));
      }
    });
  }

  start(): void {
    this.destroyed = false;
    void this.connect();
  }

  destroy(): void {
    this.destroyed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.ws) {
      this.ws.close(1000, "Client unmount");
      this.ws = null;
    }
    if (this.idb) {
      void this.idb.destroy();
      this.idb = null;
    }
    this.cursorBus.clear();
  }

  updateViewportPages(startPage: number, endPage: number): void {
    this.currentViewportPages = [Math.max(0, startPage), Math.max(startPage, endPage)];
  }

  /**
   * Throttled (~25 Hz / 40ms) ephemeral presence broadcast with micro-movement suppression.
   */
  sendCursorPresence(input: {
    pageIndex: number | null;
    normX: number | null;
    normY: number | null;
    activeTool: ActiveTool;
    selectionQuads?: NormalizedQuad[];
    force?: boolean;
  }): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

    const now = performance.now();
    if (!input.force && now - this.lastAwarenessSentAt < 40) return;

    if (
      !input.force &&
      input.pageIndex === this.lastSentCoords.pageIndex &&
      input.normX !== null &&
      this.lastSentCoords.normX !== null &&
      input.normY !== null &&
      this.lastSentCoords.normY !== null &&
      Math.abs(input.normX - this.lastSentCoords.normX) < 0.001 &&
      Math.abs(input.normY - this.lastSentCoords.normY) < 0.001 &&
      (!input.selectionQuads || input.selectionQuads.length === 0)
    ) {
      return;
    }

    this.lastAwarenessSentAt = now;
    this.lastSentCoords = {
      pageIndex: input.pageIndex,
      normX: input.normX,
      normY: input.normY,
    };

    const payload: PresenceCursorPayload = {
      actorId: this.selfActorId,
      pageIndex: input.pageIndex,
      normX: input.normX,
      normY: input.normY,
      selectionQuads: input.selectionQuads,
      activeTool: input.activeTool,
      viewportPages: this.currentViewportPages,
      idle: false,
      updatedAt: Date.now(),
    };
    this.ws.send(encodeJsonFrame(WS_FRAME.AWARENESS, payload));
  }

  private async connect(): Promise<void> {
    if (this.destroyed) return;
    this.callbacks.onConnectionChange(this.reconnectAttempt === 0 ? "CONNECTING" : "RECONNECTING");

    try {
      const { ticket, wsUrl } = await apiClient.getWsTicket(this.documentId);
      if (this.destroyed) return;

      const ws = new WebSocket(wsUrl);
      ws.binaryType = "arraybuffer";
      this.ws = ws;

      ws.onopen = () => {
        if (this.destroyed) {
          ws.close();
          return;
        }
        this.reconnectAttempt = 0;
        // First-frame single-use ticket authentication (no token in query URL)
        ws.send(encodeJsonFrame(WS_FRAME.AUTH, { ticket }));

        // Initiate state-vector sync to push any offline IndexedDB mutations
        const svEnc = encoding.createEncoder();
        syncProtocol.writeSyncStep1(svEnc, this.crdt.doc);
        ws.send(encodeBinaryFrame(WS_FRAME.SYNC, encoding.toUint8Array(svEnc)));

        this.callbacks.onConnectionChange("CONNECTED");

        if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(encodeJsonFrame(WS_FRAME.HEARTBEAT, { ts: Date.now() }));
          }
        }, 15_000);
      };

      ws.onmessage = (event) => {
        if (!(event.data instanceof ArrayBuffer)) return;
        const bytes = new Uint8Array(event.data);
        const { type, payload } = decodeFrame(bytes);

        if (type === WS_FRAME.SYNC) {
          const dec = decoding.createDecoder(payload);
          const enc = encoding.createEncoder();
          syncProtocol.readSyncMessage(dec, enc, this.crdt.doc, "remote");
          if (encoding.length(enc) > 0 && ws.readyState === WebSocket.OPEN) {
            ws.send(encodeBinaryFrame(WS_FRAME.SYNC, encoding.toUint8Array(enc)));
          }
          return;
        }

        if (type === WS_FRAME.AWARENESS) {
          const presence = decodeJsonPayload<PresenceCursorPayload>(payload);
          if (presence.actorId === this.selfActorId) return;
          this.cursorBus.upsert(presence);

          const prevSummary = this.activePresenceSummary.get(presence.actorId);
          if (
            !prevSummary ||
            prevSummary.pageIndex !== presence.pageIndex ||
            prevSummary.idle !== presence.idle
          ) {
            this.activePresenceSummary.set(presence.actorId, {
              pageIndex: presence.pageIndex,
              idle: presence.idle,
            });
            this.callbacks.onActivePresenceSummary(new Map(this.activePresenceSummary));
          }
          return;
        }

        if (type === WS_FRAME.DIRECTORY) {
          const dirEvent = decodeJsonPayload<DirectoryEvent>(payload);
          if (dirEvent.type === "DIRECTORY_SNAPSHOT") {
            this.profiles.clear();
            for (const p of dirEvent.profiles) this.profiles.set(p.actorId, p);
            this.anonymityPolicy = dirEvent.anonymityPolicy;
            this.callbacks.onDirectoryChange(new Map(this.profiles), this.anonymityPolicy);
          } else if (dirEvent.type === "DIRECTORY_PATCH") {
            this.profiles.set(dirEvent.profile.actorId, dirEvent.profile);
            this.callbacks.onDirectoryChange(new Map(this.profiles), this.anonymityPolicy);
          } else if (dirEvent.type === "PRESENCE_REMOVE") {
            this.cursorBus.remove(dirEvent.actorId);
            if (this.activePresenceSummary.delete(dirEvent.actorId)) {
              this.callbacks.onActivePresenceSummary(new Map(this.activePresenceSummary));
            }
          } else if (dirEvent.type === "SUGGESTION_STATE_CHANGED") {
            this.callbacks.onSuggestionEvent?.(dirEvent);
          } else if (dirEvent.type === "REVISION_PUBLISHED") {
            this.callbacks.onRevisionPublished?.(dirEvent);
          }
          return;
        }

        if (type === WS_FRAME.ERROR) {
          const errPayload = decodeJsonPayload<{ code: string; message: string }>(payload);
          this.callbacks.onServerError(errPayload.code, errPayload.message);
        }
      };

      ws.onclose = () => {
        if (this.heartbeatTimer) {
          clearInterval(this.heartbeatTimer);
          this.heartbeatTimer = null;
        }
        if (this.destroyed) return;
        this.scheduleReconnect();
      };

      ws.onerror = () => {
        // onclose triggers reconnect
      };
    } catch {
      if (!this.destroyed) this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    this.callbacks.onConnectionChange(navigator.onLine ? "RECONNECTING" : "OFFLINE");
    const delayMs = Math.min(10_000, 1000 * 2 ** Math.min(this.reconnectAttempt, 4));
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      void this.connect();
    }, delayMs);
  }
}
