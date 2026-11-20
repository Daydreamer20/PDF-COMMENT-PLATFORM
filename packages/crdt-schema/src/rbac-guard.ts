import * as Y from "yjs";
import { canAnnotate, type Role } from "@pdf-collab/shared-types";
import { CollaborativePdfDoc } from "./doc.js";

export interface UpdateValidationResult {
  allowed: boolean;
  reason?: string;
}

/**
 * Server-side security guard invoked before applying an untrusted client Yjs
 * binary update to the authoritative room Y.Doc.
 *
 * Enforces:
 * 1. VIEWER role cannot mutate CRDT state.
 * 2. Clients cannot forge authorActorId on newly created annotations, messages, or suggestions.
 * 3. Clients cannot directly transition a suggestion out of PENDING or forge commitSeq
 *    (suggestion acceptance/rejection must execute via the PostgreSQL OCC API).
 */
export function validateYjsUpdateForActor(
  currentStateUpdate: Uint8Array,
  incomingUpdate: Uint8Array,
  actorId: string,
  role: Role
): UpdateValidationResult {
  if (!canAnnotate(role)) {
    return { allowed: false, reason: "VIEWER role is read-only and cannot mutate document state." };
  }

  const beforeDoc = new Y.Doc();
  if (currentStateUpdate.byteLength > 0) {
    Y.applyUpdate(beforeDoc, currentStateUpdate);
  }
  const before = new CollaborativePdfDoc(beforeDoc).getSnapshot();

  const afterDoc = new Y.Doc();
  if (currentStateUpdate.byteLength > 0) {
    Y.applyUpdate(afterDoc, currentStateUpdate);
  }
  try {
    Y.applyUpdate(afterDoc, incomingUpdate);
  } catch {
    return { allowed: false, reason: "Malformed Yjs binary update frame." };
  }
  const after = new CollaborativePdfDoc(afterDoc).getSnapshot();

  const beforeAnnIds = new Set(before.annotations.map((a) => a.id));
  for (const ann of after.annotations) {
    if (!beforeAnnIds.has(ann.id) && ann.authorActorId !== actorId) {
      return { allowed: false, reason: "Annotation authorActorId spoofing detected." };
    }
  }

  const beforeMsgIds = new Set(
    before.threads.flatMap((t) => t.messages.map((m) => `${t.id}:${m.id}`))
  );
  for (const thread of after.threads) {
    for (const msg of thread.messages) {
      if (!beforeMsgIds.has(`${thread.id}:${msg.id}`) && msg.authorActorId !== actorId) {
        return { allowed: false, reason: "Comment message authorActorId spoofing detected." };
      }
    }
  }

  const beforeSugMap = new Map(before.suggestions.map((s) => [s.id, s]));
  for (const sug of after.suggestions) {
    const prev = beforeSugMap.get(sug.id);
    if (!prev) {
      if (sug.authorActorId !== actorId) {
        return { allowed: false, reason: "Suggestion authorActorId spoofing detected." };
      }
      if (sug.status !== "PENDING" || sug.commitSeq !== null) {
        return {
          allowed: false,
          reason: "New suggestions must start in PENDING state without a commitSeq.",
        };
      }
    } else if (sug.status !== prev.status || sug.commitSeq !== prev.commitSeq) {
      return {
        allowed: false,
        reason: "Suggestion status transitions must go through the transactional OCC API.",
      };
    }
  }

  return { allowed: true };
}
