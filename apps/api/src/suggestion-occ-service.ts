import { SpanStatusCode, trace } from "@opentelemetry/api";
import {
  and,
  type AppDb,
  auditLogs,
  documents,
  eq,
  ne,
  sql,
  suggestions,
} from "@pdf-collab/db";

const occTracer = trace.getTracer("foliosync.occ");
import {
  generateUuidV7,
  quadsIntersect,
  type NormalizedQuad,
  type SuggestionOperation,
  type SuggestionStatus,
} from "@pdf-collab/shared-types";
import { docBackplaneChannel, type IRealtimeBackplane } from "@pdf-collab/sync-gateway";

export class OccConflictError extends Error {
  readonly statusCode = 409;
  readonly details: Record<string, unknown>;

  constructor(message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "OccConflictError";
    this.details = details;
  }
}

function spansOverlap(
  a: { startChar: number; endChar: number; quads: NormalizedQuad[] },
  b: { startChar: number; endChar: number; quads: NormalizedQuad[] }
): boolean {
  if (a.endChar > a.startChar && b.endChar > b.startChar) {
    if (a.startChar < b.endChar && b.startChar < a.endChar) return true;
  } else if (a.startChar === a.endChar && b.endChar > b.startChar) {
    if (a.startChar >= b.startChar && a.startChar <= b.endChar) return true;
  } else if (b.startChar === b.endChar && a.endChar > a.startChar) {
    if (b.startChar >= a.startChar && b.startChar <= a.endChar) return true;
  }

  for (const qa of a.quads) {
    for (const qb of b.quads) {
      if (quadsIntersect(qa, qb)) return true;
    }
  }
  return false;
}

/**
 * In-process per-document mutex supplementing PostgreSQL FOR UPDATE locks.
 * Guarantees strict single-writer serialization even on embedded PGlite where
 * concurrent async promises share one WASM connection.
 */
const docMutexes = new Map<string, Promise<void>>();

async function withDocumentLock<T>(documentId: string, fn: () => Promise<T>): Promise<T> {
  const previous = docMutexes.get(documentId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  docMutexes.set(documentId, chained);

  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (docMutexes.get(documentId) === chained) {
      docMutexes.delete(documentId);
    }
  }
}

export interface AcceptSuggestionResult {
  accepted: {
    id: string;
    status: SuggestionStatus;
    commitSeq: number;
    version: number;
  };
  supersededIds: string[];
}

/**
 * Executes atomic Optimistic Concurrency Control (OCC) acceptance of a content
 * change suggestion inside a PostgreSQL transaction:
 * 1. Acquires document lock (`SELECT ... FOR UPDATE`).
 * 2. Validates optimistic version & PENDING status.
 * 3. Rejects with 409 Conflict if any already-ACCEPTED suggestion overlaps the span.
 * 4. Marks target suggestion ACCEPTED with incremented commitSeq.
 * 5. Atomically transitions all overlapping PENDING suggestions to CONFLICT_SUPERSEDED.
 * 6. Publishes authoritative CRDT decision + directory event to Sync Gateway.
 */
export async function acceptSuggestionWithOcc(
  db: AppDb,
  backplane: IRealtimeBackplane,
  input: {
    documentId: string;
    suggestionId: string;
    expectedVersion?: number;
    editorUserId: string;
    editorActorId: string;
  }
): Promise<AcceptSuggestionResult> {
  return occTracer.startActiveSpan(
    "suggestion.accept_occ",
    {
      attributes: {
        "document.id": input.documentId,
        "suggestion.id": input.suggestionId,
      },
    },
    async (span) => {
      try {
        const result = await withDocumentLock(input.documentId, async () => {
    return db.transaction(async (tx) => {
      // Lock the document row to serialize concurrent acceptance races across pods
      await tx.execute(sql`SELECT id FROM documents WHERE id = ${input.documentId} FOR UPDATE`);

      const [docRow] = await tx
        .select()
        .from(documents)
        .where(eq(documents.id, input.documentId))
        .limit(1);
      if (!docRow) throw new Error("Document not found");

      const [target] = await tx
        .select()
        .from(suggestions)
        .where(
          and(
            eq(suggestions.id, input.suggestionId),
            eq(suggestions.documentId, input.documentId)
          )
        )
        .limit(1);
      if (!target) throw new Error("Suggestion not found");

      if (target.status !== "PENDING") {
        throw new OccConflictError(
          `Suggestion is already ${target.status} and cannot be accepted.`,
          {
            suggestionId: target.id,
            currentStatus: target.status,
            supersededById: target.supersededById,
            commitSeq: target.commitSeq,
          }
        );
      }

      if (input.expectedVersion !== undefined && target.version !== input.expectedVersion) {
        throw new OccConflictError("Optimistic version mismatch.", {
          expectedVersion: input.expectedVersion,
          actualVersion: target.version,
        });
      }

      const targetQuads = (target.quadsJson as NormalizedQuad[]) ?? [];
      const pageSuggestions = await tx
        .select()
        .from(suggestions)
        .where(
          and(
            eq(suggestions.documentId, input.documentId),
            eq(suggestions.pageIndex, target.pageIndex),
            ne(suggestions.id, target.id)
          )
        );

      // Guard: ensure no already-ACCEPTED suggestion occupies an overlapping span
      const conflictingAccepted = pageSuggestions.find(
        (other) =>
          other.status === "ACCEPTED" &&
          spansOverlap(
            { startChar: target.startChar, endChar: target.endChar, quads: targetQuads },
            {
              startChar: other.startChar,
              endChar: other.endChar,
              quads: (other.quadsJson as NormalizedQuad[]) ?? [],
            }
          )
      );

      if (conflictingAccepted) {
        throw new OccConflictError(
          "An overlapping suggestion was already accepted on this text span.",
          {
            winningSuggestionId: conflictingAccepted.id,
            winningCommitSeq: conflictingAccepted.commitSeq,
          }
        );
      }

      const nextCommitSeq = docRow.currentCommitSeq + 1;
      const nextVersion = target.version + 1;

      await tx
        .update(documents)
        .set({ currentCommitSeq: nextCommitSeq, updatedAt: new Date() })
        .where(eq(documents.id, input.documentId));

      await tx
        .update(suggestions)
        .set({
          status: "ACCEPTED",
          commitSeq: nextCommitSeq,
          version: nextVersion,
          updatedAt: new Date(),
        })
        .where(eq(suggestions.id, target.id));

      // Transition all overlapping PENDING siblings to CONFLICT_SUPERSEDED
      const overlappingPending = pageSuggestions.filter(
        (other) =>
          other.status === "PENDING" &&
          spansOverlap(
            { startChar: target.startChar, endChar: target.endChar, quads: targetQuads },
            {
              startChar: other.startChar,
              endChar: other.endChar,
              quads: (other.quadsJson as NormalizedQuad[]) ?? [],
            }
          )
      );

      const supersededDecisions: Array<{
        suggestionId: string;
        status: SuggestionStatus;
        supersededById: string | null;
        commitSeq: number | null;
        version: number;
      }> = [];

      for (const sibling of overlappingPending) {
        const siblingNextVersion = sibling.version + 1;
        await tx
          .update(suggestions)
          .set({
            status: "CONFLICT_SUPERSEDED",
            supersededById: target.id,
            version: siblingNextVersion,
            updatedAt: new Date(),
          })
          .where(eq(suggestions.id, sibling.id));

        supersededDecisions.push({
          suggestionId: sibling.id,
          status: "CONFLICT_SUPERSEDED",
          supersededById: target.id,
          commitSeq: null,
          version: siblingNextVersion,
        });
      }

      await tx.insert(auditLogs).values({
        documentId: input.documentId,
        realUserId: input.editorUserId,
        actorId: input.editorActorId,
        action: "SUGGESTION_ACCEPTED",
        metadata: {
          suggestionId: target.id,
          commitSeq: nextCommitSeq,
          supersededIds: overlappingPending.map((s) => s.id),
        },
      });

      return {
        accepted: {
          id: target.id,
          status: "ACCEPTED" as SuggestionStatus,
          commitSeq: nextCommitSeq,
          version: nextVersion,
        },
        supersededIds: overlappingPending.map((s) => s.id),
        allDecisions: [
          {
            suggestionId: target.id,
            status: "ACCEPTED" as SuggestionStatus,
            supersededById: null,
            commitSeq: nextCommitSeq,
            version: nextVersion,
          },
          ...supersededDecisions,
        ],
      };
    });
  });

  // Propagate authoritative decision into live Y.Doc + notify connected peers
  await backplane.publish(docBackplaneChannel(input.documentId), {
    kind: "SERVER_SUGGESTION_DECISION",
    documentId: input.documentId,
    originNodeId: "api-control-plane",
    decisions: result.allDecisions,
  });

  await backplane.publish(docBackplaneChannel(input.documentId), {
    kind: "DIRECTORY_EVENT",
    documentId: input.documentId,
    originNodeId: "api-control-plane",
    event: {
      type: "SUGGESTION_STATE_CHANGED",
      suggestionId: result.accepted.id,
      status: "ACCEPTED",
      supersededById: null,
      commitSeq: result.accepted.commitSeq,
      affectedIds: result.supersededIds,
    },
  });

        span.setAttribute("occ.commit_seq", result.accepted.commitSeq);
        span.setAttribute("occ.superseded_count", result.supersededIds.length);
        return {
          accepted: result.accepted,
          supersededIds: result.supersededIds,
        };
      } catch (err) {
        span.recordException(err as Error);
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: err instanceof Error ? err.message : "OCC accept failed",
        });
        throw err;
      } finally {
        span.end();
      }
    }
  );
}

export async function rejectSuggestionWithOcc(
  db: AppDb,
  backplane: IRealtimeBackplane,
  input: {
    documentId: string;
    suggestionId: string;
    editorUserId: string;
    editorActorId: string;
  }
): Promise<{ id: string; status: SuggestionStatus; version: number }> {
  const updated = await withDocumentLock(input.documentId, async () => {
    const [target] = await db
      .select()
      .from(suggestions)
      .where(
        and(
          eq(suggestions.id, input.suggestionId),
          eq(suggestions.documentId, input.documentId)
        )
      )
      .limit(1);
    if (!target) throw new Error("Suggestion not found");

    const nextVersion = target.version + 1;
    await db
      .update(suggestions)
      .set({ status: "REJECTED", version: nextVersion, updatedAt: new Date() })
      .where(eq(suggestions.id, target.id));

    await db.insert(auditLogs).values({
      documentId: input.documentId,
      realUserId: input.editorUserId,
      actorId: input.editorActorId,
      action: "SUGGESTION_REJECTED",
      metadata: { suggestionId: target.id },
    });

    return { id: target.id, status: "REJECTED" as SuggestionStatus, version: nextVersion };
  });

  await backplane.publish(docBackplaneChannel(input.documentId), {
    kind: "SERVER_SUGGESTION_DECISION",
    documentId: input.documentId,
    originNodeId: "api-control-plane",
    decisions: [
      {
        suggestionId: updated.id,
        status: "REJECTED",
        supersededById: null,
        commitSeq: null,
        version: updated.version,
      },
    ],
  });

  return updated;
}

export async function registerSuggestionMetadata(
  db: AppDb,
  input: {
    id?: string;
    documentId: string;
    revisionId: string;
    annotationId: string;
    threadId: string;
    authorActorId: string;
    pageIndex: number;
    startChar: number;
    endChar: number;
    quads: NormalizedQuad[];
    operation: SuggestionOperation;
    originalText: string;
    proposedText: string;
  }
) {
  const id = input.id ?? generateUuidV7();
  await db
    .insert(suggestions)
    .values({
      id,
      documentId: input.documentId,
      revisionId: input.revisionId,
      annotationId: input.annotationId,
      threadId: input.threadId,
      authorActorId: input.authorActorId,
      pageIndex: input.pageIndex,
      startChar: input.startChar,
      endChar: input.endChar,
      quadsJson: input.quads,
      operation: input.operation,
      originalText: input.originalText,
      proposedText: input.proposedText,
      status: "PENDING",
      supersededById: null,
      commitSeq: null,
      version: 1,
    })
    .onConflictDoNothing();
  return id;
}
