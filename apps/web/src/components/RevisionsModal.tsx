"use client";

import React, { useEffect, useState } from "react";
import {
  CheckCircle2,
  Clock,
  FilePlus2,
  GitCommitHorizontal,
  Layers,
  Send,
  Upload,
  X,
} from "lucide-react";
import type { RevisionSummary, Role, SystemRole } from "@pdf-collab/shared-types";
import { apiClient } from "@/lib/api-client";

interface RevisionsModalProps {
  documentId: string;
  activeRevisionId: string;
  viewingRevisionId: string;
  revisions: RevisionSummary[];
  systemRole: SystemRole;
  docRole: Role;
  onClose: () => void;
  onRevisionsUpdated: (revisions: RevisionSummary[], publishedRevisionId?: string) => void;
  onSelectViewingRevision: (revisionId: string) => void;
  onJumpToPage: (pageIndex: number, annotationId?: string, revisionId?: string) => void;
  onToast: (toast: { tone: "info" | "success" | "warning" | "error"; title: string; detail?: string }) => void;
}

export function RevisionsModal({
  documentId,
  activeRevisionId,
  viewingRevisionId,
  revisions,
  systemRole,
  docRole,
  onClose,
  onRevisionsUpdated,
  onSelectViewingRevision,
  onJumpToPage,
  onToast,
}: RevisionsModalProps) {
  const canUploadRevision =
    systemRole !== "EVALUATOR" && (docRole === "OWNER" || docRole === "EDITOR");
  const canPublishRevision =
    systemRole !== "EVALUATOR" && (docRole === "OWNER" || docRole === "EDITOR");

  const [uploadMode, setUploadMode] = useState<"pages" | "full">("pages");
  const [targetPages, setTargetPages] = useState("");
  const [releaseNote, setReleaseNote] = useState("");
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [publishingId, setPublishingId] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);

  // Poll any PROCESSING revision while this modal is open so Draft -> Ready updates live
  const hasProcessing = revisions.some((r) => r.status === "PROCESSING");
  useEffect(() => {
    if (!hasProcessing) return;
    let cancelled = false;
    const timer = setInterval(async () => {
      try {
        const res = await apiClient.listRevisions(documentId);
        if (!cancelled) {
          onRevisionsUpdated(res.revisions);
        }
      } catch {
        // ignore transient poll errors
      }
    }, 1500);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [hasProcessing, documentId, onRevisionsUpdated]);

  const latestPageCount = revisions.at(-1)?.pageCount ?? 1;

  const handleUploadSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedFile) {
      setUploadError("Select a PDF file to upload.");
      return;
    }
    if (uploadMode === "pages" && !targetPages.trim()) {
      setUploadError("Specify which page number(s) to replace (e.g. 12 or 12-15).");
      return;
    }

    setUploadError(null);
    setUploading(true);
    try {
      const res = await apiClient.uploadRevision(documentId, {
        file: selectedFile,
        mode: uploadMode,
        targetPages: uploadMode === "pages" ? targetPages.trim() : undefined,
        releaseNote: releaseNote.trim() || undefined,
      });

      const listRes = await apiClient.listRevisions(documentId);
      onRevisionsUpdated(listRes.revisions);
      setSelectedFile(null);
      setTargetPages("");
      setReleaseNote("");

      onToast({
        tone: "success",
        title: `Draft Revision ${res.revision.revisionNumber} uploaded`,
        detail:
          res.revision.status === "PROCESSING"
            ? "Sanitizing & indexing changed pages in background. Evaluators remain undisturbed until you publish."
            : `${res.revision.changedPages.length} page(s) updated. Preview it privately, then click Publish when ready.`,
      });
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : "Failed to upload revision");
    } finally {
      setUploading(false);
    }
  };

  const handlePublish = async (rev: RevisionSummary) => {
    setPublishingId(rev.id);
    try {
      await apiClient.publishRevision(documentId, rev.id);
      const listRes = await apiClient.listRevisions(documentId);
      onRevisionsUpdated(listRes.revisions, rev.id);
      onSelectViewingRevision(rev.id);
      onToast({
        tone: "success",
        title: `Revision ${rev.revisionNumber} published to Evaluators`,
        detail:
          rev.changedPages.length > 0
            ? `Updated pages (${rev.changedPages.map((p) => p + 1).join(", ")}) now have a swipe carousel comparing Rev 1 ↔ Rev ${rev.revisionNumber}.`
            : "Evaluators have been notified cleanly with an option to switch.",
      });
    } catch (err) {
      onToast({
        tone: "error",
        title: "Could not publish revision",
        detail: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setPublishingId(null);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4 backdrop-blur-xs">
      <div className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-6 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-[#0f294a] text-white">
              <Layers className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-bold text-slate-900">
                Page Revisions &amp; Controlled Release
              </h2>
              <p className="text-[11px] text-slate-500">
                Original pages are always preserved. Changed pages automatically show a swipe
                carousel to compare versions side-by-side without moving earlier comments.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close revisions modal"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-5 overflow-y-auto p-6">
          {/* Upload New Draft Revision (Authors / Editors / System Admin only) */}
          {canUploadRevision && (
            <form
              onSubmit={handleUploadSubmit}
              className="rounded-xl border border-slate-200 bg-slate-50/80 p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-bold text-slate-900">
                  <FilePlus2 className="h-4 w-4 text-[#0f294a]" />
                  Upload New Draft Revision (Hidden from Evaluators until Published)
                </div>

                <div className="inline-flex rounded-lg border border-slate-200 bg-white p-0.5 text-[11px] font-semibold">
                  <button
                    type="button"
                    onClick={() => setUploadMode("pages")}
                    className={`rounded-md px-2.5 py-1 transition ${
                      uploadMode === "pages"
                        ? "bg-[#0f294a] text-white"
                        : "text-slate-600 hover:text-slate-900"
                    }`}
                  >
                    Replace Specific Page(s)
                  </button>
                  <button
                    type="button"
                    onClick={() => setUploadMode("full")}
                    className={`rounded-md px-2.5 py-1 transition ${
                      uploadMode === "full"
                        ? "bg-[#0f294a] text-white"
                        : "text-slate-600 hover:text-slate-900"
                    }`}
                  >
                    Full Revised PDF
                  </button>
                </div>
              </div>

              <div className="mt-3 space-y-3">
                {uploadMode === "pages" ? (
                  <div>
                    <label
                      htmlFor="lrqas-rev-target-pages"
                      className="mb-1 block text-[11px] font-semibold text-slate-700"
                    >
                      Target Page Number(s) to Replace (1–{latestPageCount})
                    </label>
                    <input
                      id="lrqas-rev-target-pages"
                      name="targetPages"
                      value={targetPages}
                      onChange={(e) => setTargetPages(e.target.value)}
                      placeholder="e.g. 12  or  12-15  or  4, 12, 19"
                      className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs outline-none focus:border-[#0f294a]"
                    />
                    <p className="mt-1 text-[10px] text-slate-500">
                      Upload a PDF containing strictly the replacement page(s) in order. All other
                      pages remain byte-identical.
                    </p>
                  </div>
                ) : (
                  <p className="rounded-lg border border-blue-100 bg-blue-50/70 px-3 py-2 text-[11px] text-blue-900">
                    LRQAS automatically fingerprints every page (text + layout) and enables the
                    swipe carousel strictly on pages that changed compared to the previous revision.
                  </p>
                )}

                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <label
                      htmlFor="lrqas-rev-file"
                      className="mb-1 block text-[11px] font-semibold text-slate-700"
                    >
                      Revised PDF File
                    </label>
                    <input
                      id="lrqas-rev-file"
                      name="revisionFile"
                      type="file"
                      accept="application/pdf"
                      onChange={(e) => setSelectedFile(e.target.files?.[0] ?? null)}
                      className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-700 file:mr-2 file:rounded-md file:border-0 file:bg-slate-100 file:px-2.5 file:py-1 file:text-[11px] file:font-semibold file:text-slate-700 hover:file:bg-slate-200"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="lrqas-rev-note"
                      className="mb-1 block text-[11px] font-semibold text-slate-700"
                    >
                      Revision Summary / Release Note (Optional)
                    </label>
                    <input
                      id="lrqas-rev-note"
                      name="releaseNote"
                      value={releaseNote}
                      onChange={(e) => setReleaseNote(e.target.value)}
                      placeholder="e.g. Fixed Area 2 content diagram on p. 12"
                      className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs outline-none focus:border-[#0f294a]"
                    />
                  </div>
                </div>

                {uploadError && (
                  <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700">
                    {uploadError}
                  </div>
                )}

                <div className="flex justify-end">
                  <button
                    type="submit"
                    disabled={uploading}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[#0f294a] px-4 py-2 text-xs font-semibold text-white hover:bg-[#173c6b] disabled:opacity-50"
                  >
                    <Upload className="h-3.5 w-3.5" />
                    {uploading ? "Uploading Draft…" : "Upload as Draft Revision"}
                  </button>
                </div>
              </div>
            </form>
          )}

          {/* Revision History List */}
          <div>
            <div className="mb-2.5 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
              Revision History ({revisions.length})
            </div>

            <div className="space-y-2.5">
              {[...revisions].reverse().map((rev) => {
                const isActivePublished = rev.id === activeRevisionId;
                const isViewing = rev.id === viewingRevisionId;
                const isDraft = !rev.isPublished;
                return (
                  <div
                    key={rev.id}
                    className={`rounded-xl border p-3.5 transition ${
                      isViewing
                        ? "border-[#0f294a] bg-blue-50/30 ring-2 ring-[#0f294a]/10"
                        : "border-slate-200 bg-white"
                    }`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="inline-flex items-center gap-1 text-xs font-bold text-slate-900">
                            <GitCommitHorizontal className="h-4 w-4 text-[#0f294a]" />
                            Revision {rev.revisionNumber}
                            {rev.revisionNumber === 1 ? " (Original)" : ""}
                          </span>

                          {rev.status === "PROCESSING" ? (
                            <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-800">
                              <Clock className="h-3 w-3 animate-spin" />
                              Processing…
                            </span>
                          ) : rev.status === "FAILED" ? (
                            <span className="rounded-full bg-rose-100 px-2 py-0.5 text-[10px] font-bold text-rose-800">
                              Processing Failed
                            </span>
                          ) : isDraft ? (
                            <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-900">
                              Draft (Editors Only)
                            </span>
                          ) : isActivePublished ? (
                            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-800">
                              <CheckCircle2 className="h-3 w-3" />
                              Published · Active
                            </span>
                          ) : (
                            <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-semibold text-slate-600">
                              Published · Archived
                            </span>
                          )}

                          {isViewing && (
                            <span className="rounded-full bg-[#0f294a] px-2 py-0.5 text-[10px] font-semibold text-white">
                              Viewing Now
                            </span>
                          )}
                        </div>

                        {rev.releaseNote && (
                          <p className="mt-1 text-xs text-slate-700">{rev.releaseNote}</p>
                        )}

                        <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500">
                          <span>{rev.pageCount} pages</span>
                          <span>·</span>
                          <span>{new Date(rev.createdAt).toLocaleString()}</span>
                        </div>

                        {rev.changedPages.length > 0 && (
                          <div className="mt-2 flex flex-wrap items-center gap-1">
                            <span className="text-[10px] font-semibold text-slate-500">
                              Updated pages:
                            </span>
                            {rev.changedPages.slice(0, 12).map((pageIdx) => (
                              <button
                                key={pageIdx}
                                type="button"
                                disabled={rev.status !== "READY"}
                                onClick={() => {
                                  onSelectViewingRevision(rev.id);
                                  onJumpToPage(pageIdx, undefined, rev.id);
                                  onClose();
                                }}
                                className="rounded bg-blue-50 px-1.5 py-0.5 font-mono text-[10px] font-bold text-blue-700 hover:bg-blue-100 disabled:opacity-40"
                              >
                                p.{pageIdx + 1}
                              </button>
                            ))}
                            {rev.changedPages.length > 12 && (
                              <span className="text-[10px] text-slate-400">
                                +{rev.changedPages.length - 12} more
                              </span>
                            )}
                          </div>
                        )}
                      </div>

                      <div className="flex items-center gap-1.5">
                        {rev.status === "READY" && !isViewing && (
                          <button
                            type="button"
                            onClick={() => {
                              onSelectViewingRevision(rev.id);
                              onClose();
                            }}
                            className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-slate-700 hover:bg-slate-50"
                          >
                            {isDraft ? "Preview Draft" : "View"}
                          </button>
                        )}

                        {canPublishRevision && isDraft && rev.status === "READY" && (
                          <button
                            type="button"
                            disabled={publishingId === rev.id}
                            onClick={() => void handlePublish(rev)}
                            className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                          >
                            <Send className="h-3 w-3" />
                            {publishingId === rev.id ? "Publishing…" : "Publish to Evaluators"}
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
