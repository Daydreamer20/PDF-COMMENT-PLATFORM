import * as Y from "yjs";
import {
  generateUuidV7,
  type AnnotationType,
  type HybridPdfAnchor,
  type SuggestionOperation,
  type SuggestionStatus,
  type ThreadStatus,
} from "@pdf-collab/shared-types";

export interface AnnotationSnapshot {
  id: string;
  type: AnnotationType;
  authorActorId: string;
  color: string;
  anchor: HybridPdfAnchor;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
}

export interface ThreadMessageSnapshot {
  id: string;
  authorActorId: string;
  body: string;
  createdAt: number;
  editedAt: number | null;
  deletedAt: number | null;
}

export interface ThreadSnapshot {
  id: string;
  annotationId: string;
  status: ThreadStatus;
  effectiveStatus: ThreadStatus;
  reopenedByReply: boolean;
  statusChangedAt: number;
  statusChangedBy: string;
  messages: ThreadMessageSnapshot[];
}

export interface SuggestionSnapshot {
  id: string;
  threadId: string;
  annotationId: string;
  authorActorId: string;
  operation: SuggestionOperation;
  anchor: HybridPdfAnchor;
  originalText: string;
  proposedText: string;
  status: SuggestionStatus;
  supersededById: string | null;
  commitSeq: number | null;
  version: number;
  createdAt: number;
  updatedAt: number;
}

export interface DocumentCrdtState {
  annotations: AnnotationSnapshot[];
  threads: ThreadSnapshot[];
  suggestions: SuggestionSnapshot[];
}

/**
 * Evaluates effective thread state using a Reply-Wins causal rule:
 * if any non-deleted reply timestamp exceeds the last status transition timestamp,
 * a concurrently resolved thread automatically reopens so questions are never lost.
 */
export function evaluateEffectiveThreadStatus(
  status: ThreadStatus,
  statusChangedAt: number,
  messages: ThreadMessageSnapshot[]
): { effectiveStatus: ThreadStatus; reopenedByReply: boolean } {
  if (status === "OPEN") {
    return { effectiveStatus: "OPEN", reopenedByReply: false };
  }
  const latestReplyAt = messages
    .filter((m) => m.deletedAt === null)
    .reduce((max, m) => Math.max(max, m.createdAt), 0);

  if (latestReplyAt > statusChangedAt) {
    return { effectiveStatus: "OPEN", reopenedByReply: true };
  }
  return { effectiveStatus: "RESOLVED", reopenedByReply: false };
}

/**
 * Typed wrapper around a document's Y.Doc.
 * Strictly stores opaque authorActorId (zero PII) so CRDT binary history
 * can never leak full names or emails after a privacy toggle.
 */
export class CollaborativePdfDoc {
  readonly doc: Y.Doc;
  readonly annotationsMap: Y.Map<Y.Map<unknown>>;
  readonly threadsMap: Y.Map<Y.Map<unknown>>;
  readonly suggestionsMap: Y.Map<Y.Map<unknown>>;

  constructor(doc?: Y.Doc) {
    this.doc = doc ?? new Y.Doc();
    this.annotationsMap = this.doc.getMap<Y.Map<unknown>>("annotations");
    this.threadsMap = this.doc.getMap<Y.Map<unknown>>("threads");
    this.suggestionsMap = this.doc.getMap<Y.Map<unknown>>("suggestions");
  }

  addAnnotation(input: {
    id?: string;
    type: AnnotationType;
    authorActorId: string;
    color: string;
    anchor: HybridPdfAnchor;
    createdAt?: number;
  }): string {
    const id = input.id ?? generateUuidV7();
    const now = input.createdAt ?? Date.now();
    this.doc.transact(() => {
      const rec = new Y.Map<unknown>();
      rec.set("id", id);
      rec.set("type", input.type);
      rec.set("authorActorId", input.authorActorId);
      rec.set("color", input.color);
      rec.set("anchor", JSON.stringify(input.anchor));
      rec.set("createdAt", now);
      rec.set("updatedAt", now);
      rec.set("deletedAt", null);
      this.annotationsMap.set(id, rec);
    }, "local");
    return id;
  }

  updateAnnotationColor(annotationId: string, color: string): void {
    const rec = this.annotationsMap.get(annotationId);
    if (!rec) return;
    this.doc.transact(() => {
      rec.set("color", color);
      rec.set("updatedAt", Date.now());
    }, "local");
  }

  softDeleteAnnotation(annotationId: string): void {
    const rec = this.annotationsMap.get(annotationId);
    if (!rec) return;
    const now = Date.now();
    this.doc.transact(() => {
      rec.set("deletedAt", now);
      rec.set("updatedAt", now);
    }, "local");
  }

  restoreAnnotation(annotationId: string): void {
    const rec = this.annotationsMap.get(annotationId);
    if (!rec) return;
    this.doc.transact(() => {
      rec.set("deletedAt", null);
      rec.set("updatedAt", Date.now());
    }, "local");
  }

  createThread(input: {
    id?: string;
    annotationId: string;
    authorActorId: string;
    initialBody: string;
    createdAt?: number;
  }): { threadId: string; messageId: string } {
    const threadId = input.id ?? generateUuidV7();
    const messageId = generateUuidV7();
    const now = input.createdAt ?? Date.now();

    this.doc.transact(() => {
      const thread = new Y.Map<unknown>();
      thread.set("id", threadId);
      thread.set("annotationId", input.annotationId);
      thread.set("status", "OPEN");
      thread.set("statusChangedAt", now);
      thread.set("statusChangedBy", input.authorActorId);

      const messages = new Y.Map<Y.Map<unknown>>();
      const msg = new Y.Map<unknown>();
      msg.set("id", messageId);
      msg.set("authorActorId", input.authorActorId);
      const bodyText = new Y.Text();
      bodyText.insert(0, input.initialBody);
      msg.set("body", bodyText);
      msg.set("createdAt", now);
      msg.set("editedAt", null);
      msg.set("deletedAt", null);
      messages.set(messageId, msg);

      thread.set("messages", messages);
      this.threadsMap.set(threadId, thread);
    }, "local");

    return { threadId, messageId };
  }

  addReply(input: {
    threadId: string;
    authorActorId: string;
    body: string;
    messageId?: string;
    createdAt?: number;
  }): string | null {
    const thread = this.threadsMap.get(input.threadId);
    if (!thread) return null;
    const messages = thread.get("messages") as Y.Map<Y.Map<unknown>> | undefined;
    if (!messages) return null;

    const messageId = input.messageId ?? generateUuidV7();
    const now = input.createdAt ?? Date.now();

    this.doc.transact(() => {
      const msg = new Y.Map<unknown>();
      msg.set("id", messageId);
      msg.set("authorActorId", input.authorActorId);
      const bodyText = new Y.Text();
      bodyText.insert(0, input.body);
      msg.set("body", bodyText);
      msg.set("createdAt", now);
      msg.set("editedAt", null);
      msg.set("deletedAt", null);
      messages.set(messageId, msg);
    }, "local");

    return messageId;
  }

  setThreadStatus(threadId: string, status: ThreadStatus, actorId: string, timestamp?: number): void {
    const thread = this.threadsMap.get(threadId);
    if (!thread) return;
    this.doc.transact(() => {
      thread.set("status", status);
      thread.set("statusChangedAt", timestamp ?? Date.now());
      thread.set("statusChangedBy", actorId);
    }, "local");
  }

  createSuggestion(input: {
    id?: string;
    annotationId?: string;
    threadId?: string;
    authorActorId: string;
    operation: SuggestionOperation;
    anchor: HybridPdfAnchor;
    originalText: string;
    proposedText: string;
    rationale?: string;
    createdAt?: number;
  }): { suggestionId: string; annotationId: string; threadId: string } {
    const suggestionId = input.id ?? generateUuidV7();
    const annotationId = input.annotationId ?? generateUuidV7();
    const threadId = input.threadId ?? generateUuidV7();
    const now = input.createdAt ?? Date.now();

    this.doc.transact(() => {
      // Anchor overlay mark
      const ann = new Y.Map<unknown>();
      ann.set("id", annotationId);
      ann.set("type", "SUGGESTION_ANCHOR");
      ann.set("authorActorId", input.authorActorId);
      ann.set("color", "#FB923C");
      ann.set("anchor", JSON.stringify(input.anchor));
      ann.set("createdAt", now);
      ann.set("updatedAt", now);
      ann.set("deletedAt", null);
      this.annotationsMap.set(annotationId, ann);

      // Discussion thread
      const thread = new Y.Map<unknown>();
      thread.set("id", threadId);
      thread.set("annotationId", annotationId);
      thread.set("status", "OPEN");
      thread.set("statusChangedAt", now);
      thread.set("statusChangedBy", input.authorActorId);
      const messages = new Y.Map<Y.Map<unknown>>();
      if (input.rationale?.trim()) {
        const msgId = generateUuidV7();
        const msg = new Y.Map<unknown>();
        msg.set("id", msgId);
        msg.set("authorActorId", input.authorActorId);
        const body = new Y.Text();
        body.insert(0, input.rationale.trim());
        msg.set("body", body);
        msg.set("createdAt", now);
        msg.set("editedAt", null);
        msg.set("deletedAt", null);
        messages.set(msgId, msg);
      }
      thread.set("messages", messages);
      this.threadsMap.set(threadId, thread);

      // Suggestion record
      const sug = new Y.Map<unknown>();
      sug.set("id", suggestionId);
      sug.set("threadId", threadId);
      sug.set("annotationId", annotationId);
      sug.set("authorActorId", input.authorActorId);
      sug.set("operation", input.operation);
      sug.set("anchor", JSON.stringify(input.anchor));
      sug.set("originalText", input.originalText);
      const proposed = new Y.Text();
      proposed.insert(0, input.proposedText);
      sug.set("proposedText", proposed);
      sug.set("status", "PENDING");
      sug.set("supersededById", null);
      sug.set("commitSeq", null);
      sug.set("version", 1);
      sug.set("createdAt", now);
      sug.set("updatedAt", now);
      this.suggestionsMap.set(suggestionId, sug);
    }, "local");

    return { suggestionId, annotationId, threadId };
  }

  /**
   * Server-authoritative mutation applied by Sync Gateway after PostgreSQL
   * Serializable OCC transaction succeeds.
   */
  applyServerSuggestionDecision(input: {
    suggestionId: string;
    status: SuggestionStatus;
    supersededById: string | null;
    commitSeq: number | null;
    version: number;
  }): void {
    const sug = this.suggestionsMap.get(input.suggestionId);
    if (!sug) return;
    this.doc.transact(() => {
      sug.set("status", input.status);
      sug.set("supersededById", input.supersededById);
      sug.set("commitSeq", input.commitSeq);
      sug.set("version", input.version);
      sug.set("updatedAt", Date.now());
    }, "server-occ");
  }

  getSnapshot(): DocumentCrdtState {
    const annotations: AnnotationSnapshot[] = [];
    this.annotationsMap.forEach((rec) => {
      try {
        const anchorRaw = rec.get("anchor");
        const anchor = typeof anchorRaw === "string" ? (JSON.parse(anchorRaw) as HybridPdfAnchor) : (anchorRaw as HybridPdfAnchor);
        if (!anchor) return;
        annotations.push({
          id: String(rec.get("id") ?? ""),
          type: (rec.get("type") as AnnotationType) ?? "HIGHLIGHT",
          authorActorId: String(rec.get("authorActorId") ?? ""),
          color: String(rec.get("color") ?? "#FDE047"),
          anchor,
          createdAt: Number(rec.get("createdAt") ?? 0),
          updatedAt: Number(rec.get("updatedAt") ?? 0),
          deletedAt: rec.get("deletedAt") === null || rec.get("deletedAt") === undefined ? null : Number(rec.get("deletedAt")),
        });
      } catch {
        // Ignore partially-replicated records
      }
    });
    annotations.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));

    const threads: ThreadSnapshot[] = [];
    this.threadsMap.forEach((rec) => {
      const rawMessages = rec.get("messages") as Y.Map<Y.Map<unknown>> | undefined;
      const messages: ThreadMessageSnapshot[] = [];
      if (rawMessages && typeof rawMessages.forEach === "function") {
        rawMessages.forEach((m) => {
          const bodyVal = m.get("body");
          const body = bodyVal instanceof Y.Text ? bodyVal.toString() : String(bodyVal ?? "");
          messages.push({
            id: String(m.get("id") ?? ""),
            authorActorId: String(m.get("authorActorId") ?? ""),
            body,
            createdAt: Number(m.get("createdAt") ?? 0),
            editedAt: m.get("editedAt") == null ? null : Number(m.get("editedAt")),
            deletedAt: m.get("deletedAt") == null ? null : Number(m.get("deletedAt")),
          });
        });
      }
      messages.sort(
        (a, b) =>
          a.createdAt - b.createdAt ||
          a.authorActorId.localeCompare(b.authorActorId) ||
          a.id.localeCompare(b.id)
      );
      const status = (rec.get("status") as ThreadStatus) ?? "OPEN";
      const statusChangedAt = Number(rec.get("statusChangedAt") ?? 0);
      const { effectiveStatus, reopenedByReply } = evaluateEffectiveThreadStatus(
        status,
        statusChangedAt,
        messages
      );

      threads.push({
        id: String(rec.get("id") ?? ""),
        annotationId: String(rec.get("annotationId") ?? ""),
        status,
        effectiveStatus,
        reopenedByReply,
        statusChangedAt,
        statusChangedBy: String(rec.get("statusChangedBy") ?? ""),
        messages,
      });
    });

    const suggestions: SuggestionSnapshot[] = [];
    this.suggestionsMap.forEach((rec) => {
      try {
        const anchorRaw = rec.get("anchor");
        const anchor = typeof anchorRaw === "string" ? (JSON.parse(anchorRaw) as HybridPdfAnchor) : (anchorRaw as HybridPdfAnchor);
        if (!anchor) return;
        const propVal = rec.get("proposedText");
        const proposedText = propVal instanceof Y.Text ? propVal.toString() : String(propVal ?? "");
        suggestions.push({
          id: String(rec.get("id") ?? ""),
          threadId: String(rec.get("threadId") ?? ""),
          annotationId: String(rec.get("annotationId") ?? ""),
          authorActorId: String(rec.get("authorActorId") ?? ""),
          operation: (rec.get("operation") as SuggestionOperation) ?? "REPLACE",
          anchor,
          originalText: String(rec.get("originalText") ?? ""),
          proposedText,
          status: (rec.get("status") as SuggestionStatus) ?? "PENDING",
          supersededById: rec.get("supersededById") == null ? null : String(rec.get("supersededById")),
          commitSeq: rec.get("commitSeq") == null ? null : Number(rec.get("commitSeq")),
          version: Number(rec.get("version") ?? 1),
          createdAt: Number(rec.get("createdAt") ?? 0),
          updatedAt: Number(rec.get("updatedAt") ?? 0),
        });
      } catch {
        // Ignore partially-replicated records
      }
    });
    suggestions.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));

    return { annotations, threads, suggestions };
  }
}
