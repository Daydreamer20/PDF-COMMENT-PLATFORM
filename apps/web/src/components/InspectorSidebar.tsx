"use client";

import React, { useMemo, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  GitBranch,
  Lock,
  MessageSquare,
  RotateCcw,
  Send,
  Shield,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import type {
  AnnotationSnapshot,
  SuggestionConflictCluster,
  SuggestionSnapshot,
  ThreadSnapshot,
} from "@pdf-collab/crdt-schema";
import {
  canAcceptSuggestions,
  canAnnotate,
  canManageDocument,
  EVALUATOR_AREA_LIST,
  getEvaluatorAreaMeta,
  type AnonymityPolicy,
  type EvaluatorArea,
  type ProjectedActorProfile,
  type RevisionSummary,
  type Role,
} from "@pdf-collab/shared-types";
import { useStudioStore } from "@/lib/studio-store";

interface InspectorSidebarProps {
  role: Role;
  selfActorId: string;
  anonymityPolicy: AnonymityPolicy;
  revisions: RevisionSummary[];
  annotations: AnnotationSnapshot[];
  threads: ThreadSnapshot[];
  suggestions: SuggestionSnapshot[];
  conflictClusters: SuggestionConflictCluster[];
  profiles: Map<string, ProjectedActorProfile>;
  onJumpToPage: (pageIndex: number, annotationId?: string, revisionId?: string) => void;
  onReplyThread: (threadId: string, body: string) => void;
  onToggleThreadResolve: (threadId: string, currentlyResolved: boolean) => void;
  onDeleteAnnotation: (annotationId: string) => void;
  onAcceptSuggestion: (suggestion: SuggestionSnapshot) => Promise<void>;
  onRejectSuggestion: (suggestion: SuggestionSnapshot) => Promise<void>;
  onRebaseSuggestion: (suggestion: SuggestionSnapshot) => void;
  onChangeAnonymityPolicy: (policy: AnonymityPolicy) => Promise<void>;
}

function ActorBadge({
  actorId,
  profiles,
  selfActorId,
}: {
  actorId: string;
  profiles: Map<string, ProjectedActorProfile>;
  selfActorId: string;
}) {
  const profile = profiles.get(actorId);
  const areaMeta = getEvaluatorAreaMeta(profile?.evaluatorArea);
  const color = areaMeta?.accentHex ?? profile?.color ?? "#64748b";
  const label = profile?.displayName ?? "Unknown";
  const isAnon = profile?.isAnonymous ?? true;
  const isMe = actorId === selfActorId;

  return (
    <div className="inline-flex flex-wrap items-center gap-1.5">
      <span
        className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[10px] font-bold text-white shadow-xs"
        style={{ backgroundColor: color }}
      >
        {profile?.initials ?? "??"}
      </span>
      <span className="text-xs font-semibold text-slate-800">
        {label}
        {isMe ? <span className="ml-1 font-normal text-slate-400">(You)</span> : null}
      </span>
      {areaMeta && (
        <span
          className="inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-bold leading-none"
          style={{
            backgroundColor: areaMeta.badgeBg,
            borderColor: areaMeta.badgeBorder,
            color: areaMeta.badgeText,
          }}
          title={areaMeta.fullLabel}
        >
          <span
            className="h-1.5 w-1.5 rounded-full"
            style={{ backgroundColor: areaMeta.accentHex }}
          />
          {areaMeta.shortLabel} · {areaMeta.name}
        </span>
      )}
      {isAnon && (
        <span
          className="inline-flex items-center gap-0.5 rounded bg-slate-100 px-1 py-0.5 text-[10px] font-medium text-slate-600"
          title="Server-enforced Initials Only mode: no full name or avatar sent over WebSocket"
        >
          <Shield className="h-2.5 w-2.5 text-emerald-600" />
          Anon
        </span>
      )}
    </div>
  );
}

export function InspectorSidebar({
  role,
  selfActorId,
  anonymityPolicy,
  revisions,
  annotations,
  threads,
  suggestions,
  conflictClusters,
  profiles,
  onJumpToPage,
  onReplyThread,
  onToggleThreadResolve,
  onDeleteAnnotation,
  onAcceptSuggestion,
  onRejectSuggestion,
  onRebaseSuggestion,
  onChangeAnonymityPolicy,
}: InspectorSidebarProps) {
  const sidebarTab = useStudioStore((s) => s.sidebarTab);
  const setSidebarTab = useStudioStore((s) => s.setSidebarTab);
  const selectedAnnotationId = useStudioStore((s) => s.selectedAnnotationId);

  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const [busySugId, setBusySugId] = useState<string | null>(null);
  const [areaFilter, setAreaFilter] = useState<"ALL" | EvaluatorArea>("ALL");

  const revNumberById = useMemo(
    () => new Map(revisions.map((r) => [r.id, r.revisionNumber])),
    [revisions]
  );

  const annMap = useMemo(() => new Map(annotations.map((a) => [a.id, a])), [annotations]);
  const activeThreads = useMemo(
    () =>
      threads.filter((t) => {
        const ann = annMap.get(t.annotationId);
        return ann && ann.deletedAt === null && ann.type !== "SUGGESTION_ANCHOR";
      }),
    [threads, annMap]
  );

  const threadMatchesArea = (t: ThreadSnapshot, target: "ALL" | EvaluatorArea): boolean => {
    if (target === "ALL") return true;
    const ann = annMap.get(t.annotationId);
    const rootArea = ann ? profiles.get(ann.authorActorId)?.evaluatorArea : null;
    if (rootArea === target) return true;
    return t.messages.some(
      (m) => m.deletedAt === null && profiles.get(m.authorActorId)?.evaluatorArea === target
    );
  };

  const filteredThreads = useMemo(
    () => activeThreads.filter((t) => threadMatchesArea(t, areaFilter)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [activeThreads, areaFilter, profiles, annMap]
  );

  const filteredClusters = useMemo(() => {
    if (areaFilter === "ALL") return conflictClusters;
    return conflictClusters
      .map((cluster) => ({
        ...cluster,
        suggestions: cluster.suggestions.filter(
          (s) => profiles.get(s.authorActorId)?.evaluatorArea === areaFilter
        ),
      }))
      .filter((c) => c.suggestions.length > 0);
  }, [conflictClusters, areaFilter, profiles]);

  const conflictingCount = useMemo(
    () => conflictClusters.filter((c) => c.isConflicting).length,
    [conflictClusters]
  );

  const resolvedSuggestions = useMemo(
    () =>
      suggestions.filter(
        (s) =>
          s.status !== "PENDING" &&
          (areaFilter === "ALL" || profiles.get(s.authorActorId)?.evaluatorArea === areaFilter)
      ),
    [suggestions, areaFilter, profiles]
  );

  const canEdit = canAnnotate(role);
  const canDecide = canAcceptSuggestions(role);
  const isOwner = canManageDocument(role);

  const handleAccept = async (sug: SuggestionSnapshot) => {
    setBusySugId(sug.id);
    try {
      await onAcceptSuggestion(sug);
    } finally {
      setBusySugId(null);
    }
  };

  const handleReject = async (sug: SuggestionSnapshot) => {
    setBusySugId(sug.id);
    try {
      await onRejectSuggestion(sug);
    } finally {
      setBusySugId(null);
    }
  };

  return (
    <aside className="flex h-full w-[380px] shrink-0 flex-col border-l border-slate-200 bg-white">
      {/* Tabs */}
      <div className="flex border-b border-slate-200 px-2 pt-2">
        <button
          onClick={() => setSidebarTab("SUGGESTIONS")}
          className={`relative flex flex-1 items-center justify-center gap-1.5 rounded-t-md px-2 py-2 text-xs font-semibold transition-colors ${
            sidebarTab === "SUGGESTIONS"
              ? "border-b-2 border-blue-600 text-blue-700"
              : "text-slate-500 hover:text-slate-800"
          }`}
        >
          <Sparkles className="h-3.5 w-3.5" />
          <span>Edits ({suggestions.length})</span>
          {conflictingCount > 0 && (
            <span className="rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-800">
              {conflictingCount}
            </span>
          )}
        </button>

        <button
          onClick={() => setSidebarTab("THREADS")}
          className={`flex flex-1 items-center justify-center gap-1.5 rounded-t-md px-2 py-2 text-xs font-semibold transition-colors ${
            sidebarTab === "THREADS"
              ? "border-b-2 border-blue-600 text-blue-700"
              : "text-slate-500 hover:text-slate-800"
          }`}
        >
          <MessageSquare className="h-3.5 w-3.5" />
          <span>Threads ({activeThreads.length})</span>
        </button>

        <button
          onClick={() => setSidebarTab("PRIVACY")}
          className={`flex flex-1 items-center justify-center gap-1.5 rounded-t-md px-2 py-2 text-xs font-semibold transition-colors ${
            sidebarTab === "PRIVACY"
              ? "border-b-2 border-blue-600 text-blue-700"
              : "text-slate-500 hover:text-slate-800"
          }`}
        >
          <Shield className="h-3.5 w-3.5" />
          <span>Privacy</span>
        </button>
      </div>

      {/* Evaluator Area Color Legend & Filter Strip (for Threads & Edits) */}
      {(sidebarTab === "THREADS" || sidebarTab === "SUGGESTIONS") && (
        <div className="border-b border-slate-200 bg-slate-50/80 px-3 py-2">
          <div className="flex flex-wrap items-center gap-1">
            <button
              type="button"
              onClick={() => setAreaFilter("ALL")}
              className={`rounded-full px-2 py-0.5 text-[10px] font-bold transition ${
                areaFilter === "ALL"
                  ? "bg-slate-900 text-white"
                  : "border border-slate-200 bg-white text-slate-600 hover:bg-slate-100"
              }`}
            >
              All Areas
            </button>
            {EVALUATOR_AREA_LIST.map((area) => {
              const active = areaFilter === area.code;
              const count =
                sidebarTab === "THREADS"
                  ? activeThreads.filter((t) => threadMatchesArea(t, area.code)).length
                  : suggestions.filter(
                      (s) => profiles.get(s.authorActorId)?.evaluatorArea === area.code
                    ).length;
              return (
                <button
                  type="button"
                  key={area.code}
                  title={area.fullLabel}
                  onClick={() => setAreaFilter(active ? "ALL" : area.code)}
                  style={{
                    backgroundColor: active ? area.accentHex : area.badgeBg,
                    borderColor: active ? area.accentHex : area.badgeBorder,
                    color: active ? "#ffffff" : area.badgeText,
                  }}
                  className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-bold transition"
                >
                  <span
                    className="h-1.5 w-1.5 rounded-full"
                    style={{ backgroundColor: active ? "#ffffff" : area.accentHex }}
                  />
                  <span>{area.compactCode}</span>
                  {count > 0 && <span className="opacity-85">({count})</span>}
                </button>
              );
            })}
          </div>
          {areaFilter !== "ALL" && (
            <div className="mt-1 text-[10px] font-medium text-slate-500">
              Showing: <strong>{getEvaluatorAreaMeta(areaFilter)?.fullLabel}</strong>
            </div>
          )}
        </div>
      )}

      {/* Scrollable Inspector Body */}
      <div className="flex-1 space-y-3 overflow-y-auto p-3">
        {/* ==================== SUGGESTIONS & CONFLICT CLUSTERS TAB ==================== */}
        {sidebarTab === "SUGGESTIONS" && (
          <>
            {filteredClusters.length === 0 && resolvedSuggestions.length === 0 && (
              <div className="rounded-lg border border-dashed border-slate-200 p-6 text-center">
                <Sparkles className="mx-auto mb-2 h-6 w-6 text-slate-300" />
                <p className="text-xs font-medium text-slate-600">
                  {areaFilter === "ALL"
                    ? "No content suggestions yet"
                    : `No suggestions from ${getEvaluatorAreaMeta(areaFilter)?.fullLabel}`}
                </p>
                <p className="mt-1 text-[11px] text-slate-400">
                  Select any text on the PDF and click <strong>Suggest Edit</strong> to propose a
                  redline change.
                </p>
              </div>
            )}

            {filteredClusters.map((cluster) => (
              <div
                key={cluster.clusterId}
                className={`rounded-xl border p-3 transition-all ${
                  cluster.isConflicting
                    ? "border-amber-300 bg-amber-50/60"
                    : "border-slate-200 bg-white"
                }`}
              >
                {cluster.isConflicting && (
                  <div className="mb-2.5 flex items-center justify-between rounded-lg bg-amber-100/90 px-2.5 py-1.5 text-[11px] font-semibold text-amber-900">
                    <span className="inline-flex items-center gap-1.5">
                      <AlertTriangle className="h-3.5 w-3.5 text-amber-700" />
                      Conflict Cluster · {cluster.suggestions.length} competing proposals
                    </span>
                    <span className="text-[10px] font-medium text-amber-800">
                      Page {cluster.pageIndex + 1}
                    </span>
                  </div>
                )}

                <div className="space-y-2.5">
                  {cluster.suggestions.map((sug) => {
                    const isSelected = selectedAnnotationId === sug.annotationId;
                    return (
                      <div
                        key={sug.id}
                        onClick={() =>
                          onJumpToPage(sug.anchor.pageIndex, sug.annotationId, sug.anchor.pdfRevisionId)
                        }
                        className={`cursor-pointer rounded-lg border bg-white p-2.5 shadow-2xs transition-all ${
                          isSelected
                            ? "border-blue-500 ring-2 ring-blue-100"
                            : "border-slate-200 hover:border-slate-300"
                        }`}
                      >
                        <div className="mb-2 flex items-center justify-between gap-2">
                          <ActorBadge
                            actorId={sug.authorActorId}
                            profiles={profiles}
                            selfActorId={selfActorId}
                          />
                          <div className="flex items-center gap-1">
                            {revisions.length > 1 && revNumberById.has(sug.anchor.pdfRevisionId) && (
                              <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] font-bold text-slate-600">
                                Rev {revNumberById.get(sug.anchor.pdfRevisionId)}
                              </span>
                            )}
                            <span className="rounded bg-orange-100 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-orange-800">
                              {sug.operation} · p.{sug.anchor.pageIndex + 1}
                            </span>
                          </div>
                        </div>

                        {/* Diff Preview */}
                        <div className="space-y-1 rounded-md bg-slate-50 p-2 font-mono text-[11px]">
                          {sug.originalText && (
                            <div className="text-rose-700 line-through decoration-rose-400">
                              - {sug.originalText}
                            </div>
                          )}
                          {sug.operation !== "DELETE" && (
                            <div className="font-semibold text-emerald-700">
                              + {sug.proposedText}
                            </div>
                          )}
                        </div>

                        {canDecide && (
                          <div className="mt-2.5 flex items-center gap-1.5">
                            <button
                              disabled={busySugId === sug.id}
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleAccept(sug);
                              }}
                              className="inline-flex flex-1 items-center justify-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1.5 text-[11px] font-semibold text-white transition hover:bg-emerald-700 disabled:opacity-50"
                            >
                              <Check className="h-3.5 w-3.5" />
                              {busySugId === sug.id ? "Committing..." : "Accept (OCC)"}
                            </button>
                            <button
                              disabled={busySugId === sug.id}
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleReject(sug);
                              }}
                              className="inline-flex items-center justify-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-medium text-slate-600 transition hover:bg-slate-50 disabled:opacity-50"
                            >
                              <X className="h-3.5 w-3.5" />
                              Reject
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}

            {/* Accepted / Superseded / Rejected History */}
            {resolvedSuggestions.length > 0 && (
              <div className="pt-2">
                <div className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  Resolved & Superseded ({resolvedSuggestions.length})
                </div>
                <div className="space-y-2">
                  {resolvedSuggestions.map((sug) => (
                    <div
                      key={sug.id}
                      onClick={() =>
                        onJumpToPage(sug.anchor.pageIndex, sug.annotationId, sug.anchor.pdfRevisionId)
                      }
                      className="cursor-pointer rounded-lg border border-slate-200 bg-slate-50/70 p-2.5"
                    >
                      <div className="mb-1.5 flex items-center justify-between">
                        <ActorBadge
                          actorId={sug.authorActorId}
                          profiles={profiles}
                          selfActorId={selfActorId}
                        />
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                            sug.status === "ACCEPTED"
                              ? "bg-emerald-100 text-emerald-800"
                              : sug.status === "CONFLICT_SUPERSEDED"
                                ? "bg-amber-100 text-amber-800"
                                : "bg-slate-200 text-slate-600"
                          }`}
                        >
                          {sug.status === "ACCEPTED"
                            ? `ACCEPTED #${sug.commitSeq ?? ""}`
                            : sug.status === "CONFLICT_SUPERSEDED"
                              ? "SUPERSEDED"
                              : "REJECTED"}
                        </span>
                      </div>
                      <div className="rounded bg-white p-1.5 font-mono text-[11px] text-slate-600">
                        <span className="line-through opacity-60">{sug.originalText}</span>
                        {sug.operation !== "DELETE" && (
                          <span className="ml-1.5 font-semibold text-emerald-700">
                            → {sug.proposedText}
                          </span>
                        )}
                      </div>

                      {sug.status === "CONFLICT_SUPERSEDED" && canEdit && (
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            onRebaseSuggestion(sug);
                          }}
                          className="mt-2 inline-flex items-center gap-1 rounded-md border border-amber-300 bg-amber-50 px-2.5 py-1 text-[11px] font-semibold text-amber-900 hover:bg-amber-100"
                        >
                          <GitBranch className="h-3 w-3" />
                          Rebase Proposal
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </>
        )}

        {/* ==================== COMMENT THREADS TAB ==================== */}
        {sidebarTab === "THREADS" && (
          <>
            {filteredThreads.length === 0 && (
              <div className="rounded-lg border border-dashed border-slate-200 p-6 text-center">
                <MessageSquare className="mx-auto mb-2 h-6 w-6 text-slate-300" />
                <p className="text-xs font-medium text-slate-600">
                  {areaFilter === "ALL"
                    ? "No comment threads yet"
                    : `No comment threads from ${getEvaluatorAreaMeta(areaFilter)?.fullLabel}`}
                </p>
                <p className="mt-1 text-[11px] text-slate-400">
                  Highlight text or switch to the Comment Pin tool to start a real-time thread.
                </p>
              </div>
            )}

            {filteredThreads.map((thread) => {
              const ann = annMap.get(thread.annotationId);
              if (!ann) return null;
              const isSelected = selectedAnnotationId === ann.id;
              const isResolved = thread.effectiveStatus === "RESOLVED";
              const draft = replyDrafts[thread.id] ?? "";
              const rootProfile = profiles.get(ann.authorActorId);
              const rootArea = getEvaluatorAreaMeta(rootProfile?.evaluatorArea);

              const threadRevNum = revNumberById.get(ann.anchor.pdfRevisionId);
              return (
                <div
                  key={thread.id}
                  onClick={() => onJumpToPage(ann.anchor.pageIndex, ann.id, ann.anchor.pdfRevisionId)}
                  className={`cursor-pointer rounded-xl border p-3 transition-all ${
                    isSelected
                      ? "border-blue-500 bg-blue-50/20 ring-2 ring-blue-100"
                      : "border-slate-200 bg-white hover:border-slate-300"
                  }`}
                  style={
                    rootArea
                      ? { borderLeftWidth: "4px", borderLeftColor: rootArea.accentHex }
                      : undefined
                  }
                >
                  {/* Quoted excerpt */}
                  <div className="mb-2 flex items-start justify-between gap-2">
                    <div
                      className="line-clamp-2 flex-1 border-l-3 pl-2 text-[11px] italic text-slate-600"
                      style={{ borderColor: rootArea?.accentHex ?? ann.color }}
                    >
                      &ldquo;{ann.anchor.textQuote.exact}&rdquo;
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {revisions.length > 1 && threadRevNum && (
                        <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] font-bold text-slate-600">
                          Rev {threadRevNum}
                        </span>
                      )}
                      <span className="text-[10px] font-medium text-slate-400">
                        p.{ann.anchor.pageIndex + 1}
                      </span>
                      {canDecide && (
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            onToggleThreadResolve(thread.id, isResolved);
                          }}
                          title={isResolved ? "Reopen thread" : "Resolve thread"}
                          className={`rounded p-1 transition ${
                            isResolved
                              ? "bg-emerald-100 text-emerald-700 hover:bg-emerald-200"
                              : "text-slate-400 hover:bg-slate-100 hover:text-emerald-700"
                          }`}
                        >
                          {isResolved ? (
                            <RotateCcw className="h-3.5 w-3.5" />
                          ) : (
                            <CheckCircle2 className="h-3.5 w-3.5" />
                          )}
                        </button>
                      )}
                      {canEdit && ann.authorActorId === selfActorId && (
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            onDeleteAnnotation(ann.id);
                          }}
                          title="Soft-delete highlight"
                          className="rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </div>

                  {thread.reopenedByReply && (
                    <div className="mb-2 rounded bg-blue-50 px-2 py-1 text-[10px] font-medium text-blue-700">
                      Auto-reopened by concurrent reply (Reply-Wins causal merge)
                    </div>
                  )}

                  {isResolved && (
                    <div className="mb-2 inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-700">
                      <CheckCircle2 className="h-3 w-3" /> Resolved
                    </div>
                  )}

                  {/* Messages */}
                  <div className="space-y-2">
                    {thread.messages
                      .filter((m) => m.deletedAt === null)
                      .map((msg) => (
                        <div key={msg.id} className="rounded-lg bg-slate-50 px-2.5 py-2">
                          <div className="mb-1 flex items-center justify-between">
                            <ActorBadge
                              actorId={msg.authorActorId}
                              profiles={profiles}
                              selfActorId={selfActorId}
                            />
                            <span className="text-[10px] text-slate-400">
                              {new Date(msg.createdAt).toLocaleTimeString([], {
                                hour: "2-digit",
                                minute: "2-digit",
                              })}
                            </span>
                          </div>
                          <p className="text-xs leading-relaxed text-slate-700">{msg.body}</p>
                        </div>
                      ))}
                  </div>

                  {/* Reply Input */}
                  {canEdit && (
                    <form
                      onClick={(e) => e.stopPropagation()}
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (!draft.trim()) return;
                        onReplyThread(thread.id, draft.trim());
                        setReplyDrafts((prev) => ({ ...prev, [thread.id]: "" }));
                      }}
                      className="mt-2.5 flex items-center gap-1.5"
                    >
                      <input
                        value={draft}
                        onChange={(e) =>
                          setReplyDrafts((prev) => ({ ...prev, [thread.id]: e.target.value }))
                        }
                        placeholder="Reply in real time..."
                        className="flex-1 rounded-md border border-slate-200 px-2.5 py-1.5 text-xs outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
                      />
                      <button
                        type="submit"
                        disabled={!draft.trim()}
                        className="inline-flex h-7 w-7 items-center justify-center rounded-md bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-40"
                      >
                        <Send className="h-3.5 w-3.5" />
                      </button>
                    </form>
                  )}
                </div>
              );
            })}
          </>
        )}

        {/* ==================== PRIVACY & WIRE DIRECTORY TAB ==================== */}
        {sidebarTab === "PRIVACY" && (
          <div className="space-y-3">
            <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-3">
              <div className="flex items-center gap-1.5 text-xs font-bold text-emerald-900">
                <Shield className="h-4 w-4 text-emerald-600" />
                Server-Enforced Zero-Leakage Privacy
              </div>
              <p className="mt-1 text-[11px] leading-relaxed text-emerald-800">
                CRDT annotations store only opaque document-scoped <code className="font-mono">actorId</code>{" "}
                tokens. When a participant switches to <strong>Initials Only</strong>, the server strips
                their full name, email, and avatar before broadcasting any WebSocket frames.
              </p>
            </div>

            {isOwner && (
              <div className="rounded-xl border border-slate-200 bg-white p-3">
                <div className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-slate-800">
                  <Lock className="h-3.5 w-3.5 text-slate-500" />
                  Document Anonymity Policy (Owner)
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  {(["STANDARD", "STRICT_BLIND_REVIEW"] as const).map((policy) => (
                    <button
                      key={policy}
                      onClick={() => void onChangeAnonymityPolicy(policy)}
                      className={`rounded-lg border px-2 py-2 text-left text-[11px] transition ${
                        anonymityPolicy === policy
                          ? "border-blue-600 bg-blue-50 font-semibold text-blue-800"
                          : "border-slate-200 text-slate-600 hover:bg-slate-50"
                      }`}
                    >
                      <div>{policy === "STANDARD" ? "Standard Toggle" : "Blind Review"}</div>
                      <div className="mt-0.5 text-[10px] font-normal opacity-75">
                        {policy === "STANDARD"
                          ? "Users choose own mode"
                          : "Force initials for all"}
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="rounded-xl border border-slate-200 bg-white p-3">
              <div className="mb-2 text-xs font-semibold text-slate-800">
                Evaluator Area Color Legend
              </div>
              <div className="space-y-1.5">
                {EVALUATOR_AREA_LIST.map((area) => (
                  <div
                    key={area.code}
                    className="flex items-center justify-between rounded-lg border px-2.5 py-1.5 text-[11px] font-semibold"
                    style={{
                      backgroundColor: area.badgeBg,
                      borderColor: area.badgeBorder,
                      color: area.badgeText,
                    }}
                  >
                    <span className="inline-flex items-center gap-2">
                      <span
                        className="h-3 w-3 rounded-full ring-2 ring-white"
                        style={{ backgroundColor: area.accentHex }}
                      />
                      {area.shortLabel} — {area.name}
                    </span>
                    <span
                      className="h-3 w-6 rounded border border-black/10"
                      style={{ backgroundColor: area.highlightHex }}
                      title="PDF Highlight Tint"
                    />
                  </div>
                ))}
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-3">
              <div className="mb-2 text-xs font-semibold text-slate-800">
                Live Wire Participant Directory ({profiles.size})
              </div>
              <div className="space-y-2">
                {Array.from(profiles.values()).map((p) => (
                  <div
                    key={p.actorId}
                    className="rounded-lg border border-slate-100 bg-slate-50 p-2 text-[11px]"
                  >
                    <div className="flex items-center justify-between">
                      <ActorBadge
                        actorId={p.actorId}
                        profiles={profiles}
                        selfActorId={selfActorId}
                      />
                      <span className="rounded bg-slate-200/70 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-slate-700">
                        {p.role}
                      </span>
                    </div>
                    <div className="mt-1.5 flex items-center justify-between font-mono text-[10px] text-slate-500">
                      <span>actorId: {p.actorId.slice(0, 12)}…</span>
                      <span>avatar: {p.avatarUrl ? "visible" : "null (redacted)"}</span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}
