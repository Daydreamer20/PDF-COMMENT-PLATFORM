"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowLeft,
  Check,
  Download,
  Eye,
  EyeOff,
  Highlighter,
  Layers,
  MessageSquarePlus,
  MousePointer2,
  Share2,
  Shield,
  Sparkles,
  Wifi,
  WifiOff,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import {
  buildSuggestionConflictClusters,
  type DocumentCrdtState,
  type SuggestionSnapshot,
} from "@pdf-collab/crdt-schema";
import {
  canAnnotate,
  defaultDocumentRoleForSystemRole,
  getEvaluatorAreaMeta,
  HIGHLIGHT_COLORS,
  SYSTEM_ROLE_LABELS,
  type AnonymityPolicy,
  type HybridPdfAnchor,
  type PrivacyMode,
  type ProjectedActorProfile,
  type RevisionSummary,
  type SuggestionOperation,
} from "@pdf-collab/shared-types";
import {
  apiClient,
  buildAuthHeaders,
  type DirectoryUserRecord,
  type DocumentDetailResponse,
} from "@/lib/api-client";
import {
  CollaborativeSessionClient,
  RemoteCursorBus,
  type ConnectionState,
} from "@/lib/collab-client";
import { useStudioStore } from "@/lib/studio-store";
import { InspectorSidebar } from "./InspectorSidebar";
import { PdfPageCanvas } from "./PdfPageCanvas";
import { RevisionsModal } from "./RevisionsModal";

export function StudioClient({ documentId }: { documentId: string }) {
  const router = useRouter();
  const [docMeta, setDocMeta] = useState<DocumentDetailResponse | null>(null);
  const docMetaRef = useRef<DocumentDetailResponse | null>(null);
  docMetaRef.current = docMeta;

  const [revisions, setRevisions] = useState<RevisionSummary[]>([]);
  const [viewingRevisionId, setViewingRevisionId] = useState<string>("");
  const [pageRevisionOverrides, setPageRevisionOverrides] = useState<Record<number, string>>({});
  const [pdfDocsByRevId, setPdfDocsByRevId] = useState<Map<string, PDFDocumentProxy>>(new Map());
  const [showRevisionsModal, setShowRevisionsModal] = useState(false);
  const [pendingPublishedBanner, setPendingPublishedBanner] = useState<{
    revisionId: string;
    revisionNumber: number;
    changedPages: number[];
    releaseNote: string | null;
  } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pageJumpInput, setPageJumpInput] = useState("1");
  const [currentVisiblePage, setCurrentVisiblePage] = useState(1);

  const loadingRevIdsRef = useRef<Set<string>>(new Set());
  const pdfDocsRef = useRef<Map<string, PDFDocumentProxy>>(new Map());
  pdfDocsRef.current = pdfDocsByRevId;
  const fallbackCursorBusRef = useRef<RemoteCursorBus | null>(null);
  if (!fallbackCursorBusRef.current) {
    fallbackCursorBusRef.current = new RemoteCursorBus();
  }
  const [activeCursorBus, setActiveCursorBus] = useState<RemoteCursorBus>(
    () => fallbackCursorBusRef.current!
  );

  const [connState, setConnState] = useState<ConnectionState>("CONNECTING");
  const [crdtState, setCrdtState] = useState<DocumentCrdtState>({
    annotations: [],
    threads: [],
    suggestions: [],
  });
  const [profiles, setProfiles] = useState<Map<string, ProjectedActorProfile>>(new Map());
  const [activePresence, setActivePresence] = useState<
    Map<string, { pageIndex: number | null; idle: boolean }>
  >(new Map());
  const [privacyMode, setPrivacyMode] = useState<PrivacyMode>("FULL_NAME");
  const [anonymityPolicy, setAnonymityPolicy] = useState<AnonymityPolicy>("STANDARD");
  const [togglingPrivacy, setTogglingPrivacy] = useState(false);

  // Suggestion / Comment modal states
  const [composerMode, setComposerMode] = useState<null | "COMMENT" | "SUGGEST">(null);
  const [composerAnchor, setComposerAnchor] = useState<HybridPdfAnchor | null>(null);
  const [commentBody, setCommentBody] = useState("");
  const [sugOperation, setSugOperation] = useState<SuggestionOperation>("REPLACE");
  const [sugProposed, setSugProposed] = useState("");
  const [sugRationale, setSugRationale] = useState("");

  // Export & Share dropdowns
  const [showExportMenu, setShowExportMenu] = useState(false);
  const [showShareModal, setShowShareModal] = useState(false);
  const [directoryUsers, setDirectoryUsers] = useState<DirectoryUserRecord[]>([]);
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<"EDITOR" | "COMMENTER" | "VIEWER">("COMMENTER");
  const [shareLinkRole, setShareLinkRole] = useState<"EDITOR" | "COMMENTER" | "VIEWER">("COMMENTER");
  const [generatedShareUrl, setGeneratedShareUrl] = useState<string | null>(null);

  const myDocRole = docMeta?.me.role ?? null;
  useEffect(() => {
    if (!showShareModal || myDocRole !== "OWNER") return;
    apiClient
      .listDirectoryUsers()
      .then((res) => setDirectoryUsers(res.users))
      .catch(() => setDirectoryUsers([]));
  }, [showShareModal, myDocRole]);

  const sessionRef = useRef<CollaborativeSessionClient | null>(null);
  const visiblePagesRef = useRef<Set<number>>(new Set([0]));
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  const activeTool = useStudioStore((s) => s.activeTool);
  const setActiveTool = useStudioStore((s) => s.setActiveTool);
  const highlightColor = useStudioStore((s) => s.highlightColor);
  const setHighlightColor = useStudioStore((s) => s.setHighlightColor);
  const zoom = useStudioStore((s) => s.zoom);
  const setZoom = useStudioStore((s) => s.setZoom);
  const viewMode = useStudioStore((s) => s.viewMode);
  const setViewMode = useStudioStore((s) => s.setViewMode);
  const selectionDraft = useStudioStore((s) => s.selectionDraft);
  const setSelectionDraft = useStudioStore((s) => s.setSelectionDraft);
  const overlapStackIds = useStudioStore((s) => s.overlapStackIds);
  const overlapStackPos = useStudioStore((s) => s.overlapStackPos);
  const setOverlapStack = useStudioStore((s) => s.setOverlapStack);
  const selectAnnotation = useStudioStore((s) => s.selectAnnotation);
  const pushToast = useStudioStore((s) => s.pushToast);
  const toasts = useStudioStore((s) => s.toasts);
  const dismissToast = useStudioStore((s) => s.dismissToast);

  // 1. Fetch document metadata & participant claims
  useEffect(() => {
    let cancelled = false;
    async function boot() {
      try {
        const meta = await apiClient.getDocument(documentId);
        if (cancelled) return;
        setDocMeta(meta);
        setRevisions(meta.revisions ?? []);
        setViewingRevisionId(meta.document.activeRevisionId);
        setPrivacyMode(meta.me.privacyMode);
        setAnonymityPolicy(meta.document.anonymityPolicy);
        setProfiles(new Map(meta.directory.map((p) => [p.actorId, p])));
        // Auto-default highlight/comment color to this evaluator's assigned Area color code
        const myAreaMeta = getEvaluatorAreaMeta(meta.me.evaluatorArea);
        if (myAreaMeta) {
          useStudioStore.getState().setHighlightColor(myAreaMeta.highlightHex);
        }
      } catch (err) {
        if (cancelled) return;
        const status = (err as { status?: number }).status;
        if (status === 401) {
          router.push("/");
          return;
        }
        setLoadError(err instanceof Error ? err.message : "Failed to load document");
      }
    }
    void boot();
    return () => {
      cancelled = true;
    };
  }, [documentId, router]);

  const docIdKey = docMeta?.document.id ?? null;
  const activeRevIdKey = docMeta?.document.activeRevisionId ?? null;
  const docStatusKey = docMeta?.document.status ?? null;
  const selfActorIdKey = docMeta?.me.actorId ?? null;

  // 1b. Poll revision processing status until pdf-worker finishes sanitizing & linearizing
  useEffect(() => {
    if (!docIdKey || !activeRevIdKey || docStatusKey !== "PROCESSING") return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const pollDocId = docIdKey;
    const pollRevId = activeRevIdKey;

    async function pollStatus() {
      try {
        const st = await apiClient.getRevisionStatus(pollDocId, pollRevId);
        if (cancelled) return;
        if (st.status === "READY") {
          setDocMeta((prev) =>
            prev
              ? {
                  ...prev,
                  document: {
                    ...prev.document,
                    status: "READY",
                    pageCount: st.pageCount,
                    pageDimensions: st.pageDimensions,
                    byteSize: st.byteSize,
                  },
                }
              : prev
          );
          const listRes = await apiClient.listRevisions(pollDocId).catch(() => null);
          if (listRes && !cancelled) setRevisions(listRes.revisions);
          return;
        }
        if (st.status === "FAILED") {
          setDocMeta((prev) =>
            prev ? { ...prev, document: { ...prev.document, status: "FAILED" } } : prev
          );
          setLoadError(
            "PDF sanitization failed. Please ensure the file is not password-protected or corrupted and upload again."
          );
          return;
        }
      } catch {
        // Retry transiently while worker finishes
      }
      if (!cancelled) {
        timer = setTimeout(() => void pollStatus(), 1200);
      }
    }

    timer = setTimeout(() => void pollStatus(), 800);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [docIdKey, activeRevIdKey, docStatusKey]);

  // 2. Lazy Multi-Revision PDF.js Loader (Web Worker + HTTP 206 Range Streaming + Scripting Disabled)
  const ensureRevisionPdfLoaded = useCallback(
    async (revId: string) => {
      const docId = docMetaRef.current?.document.id;
      if (!docId || !revId) return;
      if (pdfDocsRef.current.has(revId) || loadingRevIdsRef.current.has(revId)) return;

      loadingRevIdsRef.current.add(revId);
      try {
        const pdfjs = await import("pdfjs-dist");
        pdfjs.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";

        const url = apiClient.getPdfStreamUrl(docId, revId);
        const task = pdfjs.getDocument({
          url,
          withCredentials: true,
          httpHeaders: buildAuthHeaders(),
          disableRange: false,
          disableStream: false,
          // Security hardening: disable embedded PDF JavaScript execution
          isEvalSupported: false,
        });

        const proxy = await task.promise;
        setPdfDocsByRevId((prev) => {
          const next = new Map(prev);
          next.set(revId, proxy);
          return next;
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "PDF renderer failed to load file";
        if (msg.includes("(409)") && revId === docMetaRef.current?.document.activeRevisionId) {
          setDocMeta((prev) =>
            prev ? { ...prev, document: { ...prev.document, status: "PROCESSING" } } : prev
          );
          return;
        }
        if (revId === docMetaRef.current?.document.activeRevisionId) {
          setLoadError(msg);
        } else {
          pushToast({ tone: "error", title: "Could not load page revision", detail: msg });
        }
      } finally {
        loadingRevIdsRef.current.delete(revId);
      }
    },
    [pushToast]
  );

  // Load currently selected viewing revision PDF proxy as soon as READY
  const activeViewingRevision = useMemo(
    () => revisions.find((r) => r.id === viewingRevisionId) ?? revisions.at(-1) ?? null,
    [revisions, viewingRevisionId]
  );

  const activeViewingRevStatus = activeViewingRevision?.status ?? docStatusKey;
  useEffect(() => {
    if (!docIdKey || !viewingRevisionId || activeViewingRevStatus !== "READY") return;
    void ensureRevisionPdfLoaded(viewingRevisionId);
  }, [docIdKey, viewingRevisionId, activeViewingRevStatus, ensureRevisionPdfLoaded]);

  // Destroy all cached PDF.js proxies cleanly on unmount
  useEffect(() => {
    return () => {
      for (const proxy of pdfDocsRef.current.values()) {
        void proxy.destroy();
      }
    };
  }, []);

  // 3. Connect Multiplexed Yjs + Awareness + Privacy Directory WebSocket Client
  useEffect(() => {
    const meta = docMetaRef.current;
    if (!meta || !docIdKey || !selfActorIdKey) return;

    const client = new CollaborativeSessionClient(
      meta.document.id,
      meta.me.actorId,
      meta.directory,
      meta.document.anonymityPolicy,
      {
        onConnectionChange: setConnState,
        onCrdtStateChange: setCrdtState,
        onDirectoryChange: (nextProfiles, nextPolicy) => {
          setProfiles(nextProfiles);
          setAnonymityPolicy(nextPolicy);
          const selfProj = nextProfiles.get(selfActorIdKey);
          if (selfProj) {
            setPrivacyMode(selfProj.isAnonymous ? "INITIALS_ONLY" : "FULL_NAME");
          }
        },
        onActivePresenceSummary: setActivePresence,
        onServerError: (code, message) => {
          pushToast({ tone: "error", title: `Sync rejected (${code})`, detail: message });
        },
        onSuggestionEvent: (ev) => {
          if (ev.status === "ACCEPTED") {
            pushToast({
              tone: "info",
              title: `Suggestion accepted (#${ev.commitSeq ?? ""})`,
              detail:
                ev.affectedIds.length > 0
                  ? `${ev.affectedIds.length} overlapping proposal(s) marked superseded.`
                  : undefined,
            });
          }
        },
        onRevisionPublished: (ev) => {
          void apiClient.listRevisions(meta.document.id).then((res) => {
            setRevisions(res.revisions);
            setDocMeta((prev) =>
              prev
                ? {
                    ...prev,
                    document: { ...prev.document, activeRevisionId: ev.revisionId },
                  }
                : prev
            );
          });
          setPendingPublishedBanner({
            revisionId: ev.revisionId,
            revisionNumber: ev.revisionNumber,
            changedPages: ev.changedPages,
            releaseNote: ev.releaseNote,
          });
        },
      }
    );

    sessionRef.current = client;
    setActiveCursorBus(client.cursorBus);
    client.start();

    return () => {
      client.destroy();
      sessionRef.current = null;
      if (fallbackCursorBusRef.current) {
        setActiveCursorBus(fallbackCursorBusRef.current);
      }
    };
  }, [docIdKey, selfActorIdKey, pushToast]);

  const conflictClusters = useMemo(
    () => buildSuggestionConflictClusters(crdtState.suggestions),
    [crdtState.suggestions]
  );

  const handleVisibilityChange = useCallback((pageIndex: number, isVisible: boolean) => {
    if (isVisible) visiblePagesRef.current.add(pageIndex);
    else visiblePagesRef.current.delete(pageIndex);

    const pages = Array.from(visiblePagesRef.current);
    if (pages.length > 0) {
      const minPage = Math.min(...pages);
      const maxPage = Math.max(...pages);
      setCurrentVisiblePage(minPage + 1);
      setPageJumpInput(String(minPage + 1));
      sessionRef.current?.updateViewportPages(minPage, maxPage);
    }
  }, []);

  const handlePointerMovePage = useCallback(
    (pageIndex: number, normX: number, normY: number) => {
      sessionRef.current?.sendCursorPresence({
        pageIndex,
        normX,
        normY,
        activeTool,
      });
    },
    [activeTool]
  );

  const handleTogglePrivacy = async () => {
    if (!docMeta || togglingPrivacy) return;
    const nextMode: PrivacyMode = privacyMode === "FULL_NAME" ? "INITIALS_ONLY" : "FULL_NAME";
    setTogglingPrivacy(true);
    try {
      const res = await apiClient.updateMyPrivacy(docMeta.document.id, nextMode, false);
      setPrivacyMode(res.privacyMode);
      pushToast({
        tone: "success",
        title:
          nextMode === "INITIALS_ONLY"
            ? `Anonymity enabled — peers now see "${res.projectedProfile.displayName}"`
            : `Full Name visible — peers now see "${res.projectedProfile.displayName}"`,
        detail:
          nextMode === "INITIALS_ONLY"
            ? "Full name & avatar stripped server-side from all live frames."
            : undefined,
      });
    } catch (err) {
      pushToast({
        tone: "error",
        title: "Privacy toggle failed",
        detail: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setTogglingPrivacy(false);
    }
  };

  const handleJumpToPage = useCallback(
    (pageIndex: number, annotationId?: string, revisionId?: string) => {
      if (revisionId) {
        setPageRevisionOverrides((prev) => ({ ...prev, [pageIndex]: revisionId }));
        void ensureRevisionPdfLoaded(revisionId);
      }
      const pageEl = scrollContainerRef.current?.querySelector(
        `[data-page-index="${pageIndex}"]`
      );
      pageEl?.scrollIntoView({ behavior: "smooth", block: "center" });
      if (annotationId) selectAnnotation(annotationId, true);
    },
    [selectAnnotation, ensureRevisionPdfLoaded]
  );

  const handleSelectPageRevision = useCallback(
    (pageIndex: number, revId: string) => {
      setPageRevisionOverrides((prev) => ({ ...prev, [pageIndex]: revId }));
      void ensureRevisionPdfLoaded(revId);
    },
    [ensureRevisionPdfLoaded]
  );

  const handleSelectViewingRevision = useCallback(
    (revId: string) => {
      setViewingRevisionId(revId);
      setPageRevisionOverrides({});
      setPendingPublishedBanner(null);
      void ensureRevisionPdfLoaded(revId);
    },
    [ensureRevisionPdfLoaded]
  );

  const handleTextSelected = useCallback(
    (anchor: HybridPdfAnchor, clientX: number, clientY: number, pageRect: DOMRect) => {
      if (!docMeta || !canAnnotate(docMeta.me.role)) return;

      // Instant highlight mode when Highlight tool is active
      if (activeTool === "HIGHLIGHT") {
        const annId = sessionRef.current?.crdt.addAnnotation({
          type: "HIGHLIGHT",
          authorActorId: docMeta.me.actorId,
          color: highlightColor,
          anchor,
        });
        window.getSelection()?.removeAllRanges();
        if (annId) selectAnnotation(annId, true);
        return;
      }

      if (activeTool === "SUGGEST") {
        setComposerAnchor(anchor);
        setSugOperation("REPLACE");
        setSugProposed(anchor.textQuote.exact);
        setSugRationale("");
        setComposerMode("SUGGEST");
        window.getSelection()?.removeAllRanges();
        return;
      }

      setSelectionDraft({
        anchor,
        pageRectTop: pageRect.top,
        pageRectLeft: pageRect.left,
        clientX,
        clientY,
      });
    },
    [activeTool, docMeta, highlightColor, selectAnnotation, setSelectionDraft]
  );

  const handleQuickHighlight = (colorHex: string) => {
    if (!selectionDraft || !docMeta || !sessionRef.current) return;
    const annId = sessionRef.current.crdt.addAnnotation({
      type: "HIGHLIGHT",
      authorActorId: docMeta.me.actorId,
      color: colorHex,
      anchor: selectionDraft.anchor,
    });
    setHighlightColor(colorHex);
    setSelectionDraft(null);
    window.getSelection()?.removeAllRanges();
    selectAnnotation(annId, true);
  };

  const openCommentComposer = (anchor: HybridPdfAnchor) => {
    setSelectionDraft(null);
    window.getSelection()?.removeAllRanges();
    setComposerAnchor(anchor);
    setCommentBody("");
    setComposerMode("COMMENT");
  };

  const openSuggestionComposer = (anchor: HybridPdfAnchor, initialProposed?: string) => {
    setSelectionDraft(null);
    window.getSelection()?.removeAllRanges();
    setComposerAnchor(anchor);
    setSugOperation("REPLACE");
    setSugProposed(initialProposed ?? anchor.textQuote.exact);
    setSugRationale("");
    setComposerMode("SUGGEST");
  };

  const submitComposer = (e: React.FormEvent) => {
    e.preventDefault();
    if (!composerAnchor || !docMeta || !sessionRef.current) return;

    if (composerMode === "COMMENT") {
      if (!commentBody.trim()) return;
      const annId = sessionRef.current.crdt.addAnnotation({
        type: composerAnchor.textPosition.endChar === 0 ? "AREA_NOTE" : "HIGHLIGHT",
        authorActorId: docMeta.me.actorId,
        color: highlightColor,
        anchor: composerAnchor,
      });
      sessionRef.current.crdt.createThread({
        annotationId: annId,
        authorActorId: docMeta.me.actorId,
        initialBody: commentBody.trim(),
      });
      useStudioStore.getState().setSidebarTab("THREADS");
      selectAnnotation(annId, true);
    } else if (composerMode === "SUGGEST") {
      const { annotationId } = sessionRef.current.crdt.createSuggestion({
        authorActorId: docMeta.me.actorId,
        operation: sugOperation,
        anchor: composerAnchor,
        originalText: composerAnchor.textQuote.exact,
        proposedText: sugOperation === "DELETE" ? "" : sugProposed,
        rationale: sugRationale,
      });
      useStudioStore.getState().setSidebarTab("SUGGESTIONS");
      selectAnnotation(annotationId, true);
    }

    setComposerMode(null);
    setComposerAnchor(null);
  };

  const handleAcceptSuggestion = async (sug: SuggestionSnapshot) => {
    if (!docMeta) return;
    try {
      const res = await apiClient.acceptSuggestion(docMeta.document.id, sug.id, sug.version);
      pushToast({
        tone: "success",
        title: `Accepted suggestion (#${res.accepted.commitSeq})`,
        detail:
          res.supersededIds.length > 0
            ? `${res.supersededIds.length} conflicting proposal(s) automatically superseded.`
            : "Synced atomically to all collaborators.",
      });
    } catch (err) {
      const status = (err as { status?: number }).status;
      pushToast({
        tone: status === 409 ? "warning" : "error",
        title: status === 409 ? "Concurrent Conflict (409 OCC)" : "Accept failed",
        detail: err instanceof Error ? err.message : undefined,
      });
    }
  };

  const handleRejectSuggestion = async (sug: SuggestionSnapshot) => {
    if (!docMeta) return;
    try {
      await apiClient.rejectSuggestion(docMeta.document.id, sug.id);
      pushToast({ tone: "info", title: "Suggestion rejected" });
    } catch (err) {
      pushToast({
        tone: "error",
        title: "Reject failed",
        detail: err instanceof Error ? err.message : undefined,
      });
    }
  };

  const handleRebaseSuggestion = (sug: SuggestionSnapshot) => {
    openSuggestionComposer(sug.anchor, sug.proposedText);
    setSugRationale(`Rebased after competing proposal was accepted.`);
  };

  const handleExport = async (mode: "annotated" | "flattened") => {
    if (!docMeta) return;
    setShowExportMenu(false);
    try {
      await apiClient.downloadExport(docMeta.document.id, mode);
      pushToast({
        tone: "success",
        title:
          mode === "annotated"
            ? "Exported ISO 32000-2 Annotated PDF"
            : "Exported Flattened Accepted Revision",
      });
    } catch (err) {
      pushToast({
        tone: "error",
        title: "Export failed",
        detail: err instanceof Error ? err.message : undefined,
      });
    }
  };

  const readyRevisionsUpToView = useMemo(() => {
    const viewIdx = revisions.findIndex((r) => r.id === viewingRevisionId);
    const slice = viewIdx >= 0 ? revisions.slice(0, viewIdx + 1) : revisions;
    return slice.filter((r) => r.status === "READY");
  }, [revisions, viewingRevisionId]);

  const updatedPagesInView = useMemo(() => {
    const set = new Set<number>();
    for (const r of readyRevisionsUpToView) {
      if (r.revisionNumber > 1) {
        for (const p of r.changedPages) set.add(p);
      }
    }
    return Array.from(set).sort((a, b) => a - b);
  }, [readyRevisionsUpToView]);

  const draftRevisionsCount = useMemo(
    () => revisions.filter((r) => !r.isPublished).length,
    [revisions]
  );

  if (loadError) {
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-3 p-6 text-center">
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-6 py-4 text-sm text-rose-800">
          {loadError}
        </div>
        <Link href="/" className="text-xs font-semibold text-blue-600 hover:underline">
          ← Back to Workspace
        </Link>
      </div>
    );
  }

  if (!docMeta) {
    return (
      <div className="flex h-screen items-center justify-center text-sm font-medium text-slate-500">
        Loading collaborative PDF workspace…
      </div>
    );
  }

  const selfProjected = profiles.get(docMeta.me.actorId);
  const canEdit = canAnnotate(docMeta.me.role);
  const pdfDoc = pdfDocsByRevId.get(viewingRevisionId) ?? null;

  const pageDims = activeViewingRevision?.pageDimensions?.length
    ? activeViewingRevision.pageDimensions
    : docMeta.document.pageDimensions;
  const pageCount = pdfDoc?.numPages ?? activeViewingRevision?.pageCount ?? docMeta.document.pageCount;

  const activePeers = Array.from(profiles.values()).filter(
    (p) => p.actorId === docMeta.me.actorId || activePresence.has(p.actorId)
  );

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-[#eef1f5]">
      {/* ==================== TOP STUDIO HEADER ==================== */}
      <header className="z-40 flex h-14 shrink-0 items-center justify-between gap-3 border-b border-slate-200 bg-white px-4 shadow-2xs">
        <div className="flex min-w-0 items-center gap-3">
          <Link
            href="/"
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50"
            title="Back to Dashboard"
          >
            <ArrowLeft className="h-4 w-4" />
          </Link>
          <div className="min-w-0">
            <h1 className="truncate text-sm font-bold text-slate-900">{docMeta.document.title}</h1>
            <div className="flex items-center gap-2 text-[11px] text-slate-500">
              <span
                className={`inline-flex items-center gap-1 font-medium ${
                  connState === "CONNECTED"
                    ? "text-emerald-700"
                    : connState === "OFFLINE"
                      ? "text-rose-600"
                      : "text-amber-600"
                }`}
              >
                {connState === "CONNECTED" ? (
                  <Wifi className="h-3 w-3" />
                ) : (
                  <WifiOff className="h-3 w-3" />
                )}
                {connState === "CONNECTED" ? "Live Yjs Sync" : connState}
              </span>
              <span>·</span>
              <span>
                {SYSTEM_ROLE_LABELS[docMeta.me.systemRole]} ({docMeta.me.role})
              </span>
              {(() => {
                const areaMeta = getEvaluatorAreaMeta(docMeta.me.evaluatorArea);
                if (!areaMeta) return null;
                return (
                  <>
                    <span>·</span>
                    <span
                      className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-bold"
                      style={{
                        backgroundColor: areaMeta.badgeBg,
                        borderColor: areaMeta.badgeBorder,
                        color: areaMeta.badgeText,
                      }}
                    >
                      <span
                        className="h-2 w-2 rounded-full"
                        style={{ backgroundColor: areaMeta.accentHex }}
                      />
                      {areaMeta.shortLabel} — {areaMeta.name}
                    </span>
                  </>
                );
              })()}
              {anonymityPolicy === "STRICT_BLIND_REVIEW" && (
                <>
                  <span>·</span>
                  <span className="font-semibold text-emerald-700">Blind Review Active</span>
                </>
              )}
            </div>
          </div>
        </div>

        {/* Center: View Mode & Live Privacy Toggle */}
        <div className="flex items-center gap-2.5">
          {/* Markup vs Accepted Preview */}
          <div className="flex items-center rounded-lg bg-slate-100 p-0.5 text-xs">
            <button
              onClick={() => setViewMode("MARKUP")}
              className={`rounded-md px-2.5 py-1 font-medium transition ${
                viewMode === "MARKUP"
                  ? "bg-white text-slate-900 shadow-2xs"
                  : "text-slate-500 hover:text-slate-800"
              }`}
            >
              Markup View
            </button>
            <button
              onClick={() => setViewMode("PREVIEW_ACCEPTED")}
              className={`rounded-md px-2.5 py-1 font-medium transition ${
                viewMode === "PREVIEW_ACCEPTED"
                  ? "bg-white text-emerald-800 shadow-2xs"
                  : "text-slate-500 hover:text-slate-800"
              }`}
            >
              Preview Accepted
            </button>
          </div>

          {/* LIVE PRIVACY MODE TOGGLE (Full Name <-> Initials Only) */}
          <button
            data-testid="privacy-toggle-btn"
            disabled={togglingPrivacy || anonymityPolicy === "STRICT_BLIND_REVIEW"}
            onClick={() => void handleTogglePrivacy()}
            className={`inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-semibold transition ${
              privacyMode === "INITIALS_ONLY" || anonymityPolicy === "STRICT_BLIND_REVIEW"
                ? "border-emerald-300 bg-emerald-50 text-emerald-900 hover:bg-emerald-100"
                : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
            }`}
            title="Toggle server-enforced anonymity during live sessions"
          >
            {privacyMode === "INITIALS_ONLY" || anonymityPolicy === "STRICT_BLIND_REVIEW" ? (
              <EyeOff className="h-3.5 w-3.5 text-emerald-600" />
            ) : (
              <Eye className="h-3.5 w-3.5 text-blue-600" />
            )}
            <span>
              Peers see:{" "}
              <strong className="font-bold">
                {selfProjected?.displayName ?? docMeta.me.fullName}
              </strong>
            </span>
            <span className="rounded bg-black/5 px-1.5 py-0.5 text-[10px] uppercase tracking-wide">
              {privacyMode === "INITIALS_ONLY" ? "Initials" : "Full Name"}
            </span>
          </button>
        </div>

        {/* Right: Active Presence Stack + Export + Share */}
        <div className="flex items-center gap-2">
          {/* Active Collaborators */}
          <div className="flex items-center -space-x-1.5 pr-1">
            {activePeers.map((peer) => {
              const loc = activePresence.get(peer.actorId);
              const isSelf = peer.actorId === docMeta.me.actorId;
              return (
                <button
                  key={peer.actorId}
                  onClick={() => {
                    if (!isSelf && loc?.pageIndex !== null && loc?.pageIndex !== undefined) {
                      handleJumpToPage(loc.pageIndex);
                    }
                  }}
                  title={
                    isSelf
                      ? `${peer.displayName} (You)`
                      : `${peer.displayName}${loc?.pageIndex != null ? ` · Page ${loc.pageIndex + 1} (click to follow)` : ""}`
                  }
                  className="relative flex h-8 w-8 items-center justify-center rounded-full text-xs font-bold text-white ring-2 ring-white transition hover:z-10 hover:scale-105"
                  style={{ backgroundColor: peer.color }}
                >
                  {peer.initials}
                  {peer.isAnonymous && (
                    <span className="absolute -bottom-0.5 -right-0.5 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-emerald-600 ring-1 ring-white">
                      <Shield className="h-2 w-2 text-white" />
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {/* Revisions & Updated-Pages Controls */}
          {updatedPagesInView.length > 0 && (
            <button
              type="button"
              onClick={() => {
                const nextChanged =
                  updatedPagesInView.find((p) => p + 1 > currentVisiblePage) ??
                  updatedPagesInView[0];
                if (nextChanged !== undefined) {
                  handleJumpToPage(nextChanged);
                }
              }}
              title={`Jump to updated pages: ${updatedPagesInView.map((p) => `p.${p + 1}`).join(", ")}`}
              className="inline-flex items-center gap-1 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1.5 text-xs font-semibold text-amber-900 hover:bg-amber-100"
            >
              <Layers className="h-3.5 w-3.5 text-amber-700" />
              <span>{updatedPagesInView.length} updated</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => setShowRevisionsModal(true)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            <Layers className="h-3.5 w-3.5 text-[#0f294a]" />
            <span>Rev {activeViewingRevision?.revisionNumber ?? 1}</span>
            {draftRevisionsCount > 0 && (
              <span className="rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-900">
                {draftRevisionsCount} Draft
              </span>
            )}
          </button>

          {/* Export Dropdown */}
          <div className="relative">
            <button
              onClick={() => setShowExportMenu((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              <Download className="h-3.5 w-3.5" />
              Export
            </button>
            {showExportMenu && (
              <div className="absolute right-0 mt-1.5 w-64 rounded-xl border border-slate-200 bg-white p-1.5 shadow-lg">
                <button
                  onClick={() => void handleExport("annotated")}
                  className="flex w-full flex-col rounded-lg px-3 py-2 text-left hover:bg-slate-50"
                >
                  <span className="text-xs font-semibold text-slate-900">
                    Annotated PDF (ISO 32000-2)
                  </span>
                  <span className="text-[11px] text-slate-500">
                    Embeds highlights & privacy-safe comment notes
                  </span>
                </button>
                <button
                  onClick={() => void handleExport("flattened")}
                  className="flex w-full flex-col rounded-lg px-3 py-2 text-left hover:bg-slate-50"
                >
                  <span className="text-xs font-semibold text-slate-900">
                    Flattened Revision (Accepted Edits)
                  </span>
                  <span className="text-[11px] text-slate-500">
                    Bakes accepted content suggestions into PDF
                  </span>
                </button>
              </div>
            )}
          </div>

          <button
            onClick={() => setShowShareModal(true)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700"
          >
            <Share2 className="h-3.5 w-3.5" />
            Share
          </button>
        </div>
      </header>

      {/* ==================== NON-DISRUPTIVE LIVE REVISION PUBLISHED BANNER ==================== */}
      {pendingPublishedBanner && pendingPublishedBanner.revisionId !== viewingRevisionId && (
        <div className="z-30 flex flex-wrap items-center justify-between gap-3 border-b border-blue-200 bg-blue-50 px-4 py-2 text-xs text-blue-950">
          <div className="flex items-center gap-2">
            <Layers className="h-4 w-4 shrink-0 text-blue-700" />
            <span>
              <strong>Revision {pendingPublishedBanner.revisionNumber}</strong> has been published
              {pendingPublishedBanner.changedPages.length > 0
                ? ` (${pendingPublishedBanner.changedPages.length} page${pendingPublishedBanner.changedPages.length === 1 ? "" : "s"} updated: ${pendingPublishedBanner.changedPages
                    .slice(0, 6)
                    .map((p) => `p.${p + 1}`)
                    .join(", ")}${pendingPublishedBanner.changedPages.length > 6 ? "…" : ""})`
                : ""}
              {pendingPublishedBanner.releaseNote ? ` — "${pendingPublishedBanner.releaseNote}"` : ""}.
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => handleSelectViewingRevision(pendingPublishedBanner.revisionId)}
              className="rounded-lg bg-[#0f294a] px-3 py-1 text-[11px] font-semibold text-white hover:bg-[#173c6b]"
            >
              Switch to Rev {pendingPublishedBanner.revisionNumber}
            </button>
            <button
              type="button"
              onClick={() => setPendingPublishedBanner(null)}
              className="rounded-lg border border-blue-200 bg-white px-2.5 py-1 text-[11px] font-medium text-blue-800 hover:bg-blue-100"
            >
              Finish on Rev {activeViewingRevision?.revisionNumber ?? 1}
            </button>
          </div>
        </div>
      )}

      {/* ==================== MAIN BODY (CANVAS + INSPECTOR) ==================== */}
      <div className="relative flex flex-1 overflow-hidden">
        {/* Floating Left/Top Tool Dock */}
        <div className="pointer-events-none absolute left-4 top-4 z-30 flex flex-col gap-2">
          <div className="pointer-events-auto flex flex-col items-center gap-1 rounded-xl border border-slate-200/90 bg-white/95 p-1.5 shadow-md backdrop-blur">
            {[
              { id: "SELECT" as const, icon: MousePointer2, label: "Select text" },
              { id: "HIGHLIGHT" as const, icon: Highlighter, label: "Quick highlight", editOnly: true },
              { id: "COMMENT" as const, icon: MessageSquarePlus, label: "Drop comment pin", editOnly: true },
              { id: "SUGGEST" as const, icon: Sparkles, label: "Suggest content edit", editOnly: true },
            ].map((tool) => {
              if (tool.editOnly && !canEdit) return null;
              const Icon = tool.icon;
              return (
                <button
                  key={tool.id}
                  onClick={() => setActiveTool(tool.id)}
                  title={tool.label}
                  className={`flex h-9 w-9 items-center justify-center rounded-lg transition ${
                    activeTool === tool.id
                      ? "bg-blue-600 text-white shadow-xs"
                      : "text-slate-600 hover:bg-slate-100"
                  }`}
                >
                  <Icon className="h-4 w-4" />
                </button>
              );
            })}

            <div className="my-1 h-px w-6 bg-slate-200" />

            {/* Highlight Color Swatches */}
            <div className="flex flex-col gap-1.5 py-1">
              {HIGHLIGHT_COLORS.map((c) => (
                <button
                  key={c.id}
                  title={c.label}
                  onClick={() => setHighlightColor(c.hex)}
                  className={`h-4 w-4 rounded-full border border-black/15 transition ${
                    highlightColor === c.hex ? "scale-125 ring-2 ring-blue-500 ring-offset-1" : ""
                  }`}
                  style={{ backgroundColor: c.hex }}
                />
              ))}
            </div>

            <div className="my-1 h-px w-6 bg-slate-200" />

            {/* Zoom Controls */}
            <button
              onClick={() => setZoom(zoom + 0.15)}
              title="Zoom In"
              className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-600 hover:bg-slate-100"
            >
              <ZoomIn className="h-4 w-4" />
            </button>
            <span className="font-mono text-[10px] font-semibold text-slate-500">
              {Math.round(zoom * 100)}%
            </span>
            <button
              onClick={() => setZoom(zoom - 0.15)}
              title="Zoom Out"
              className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-600 hover:bg-slate-100"
            >
              <ZoomOut className="h-4 w-4" />
            </button>

            {pageCount > 1 && (
              <>
                <div className="my-1 h-px w-6 bg-slate-200" />
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const parsed = parseInt(pageJumpInput, 10);
                    if (!Number.isNaN(parsed)) {
                      const clamped = Math.max(1, Math.min(pageCount, parsed));
                      handleJumpToPage(clamped - 1);
                      setPageJumpInput(String(clamped));
                    }
                  }}
                  className="flex flex-col items-center gap-0.5 py-0.5"
                  title={`Jump to page (1–${pageCount})`}
                >
                  <input
                    id="lrqas-page-jump"
                    name="pageJump"
                    type="text"
                    inputMode="numeric"
                    aria-label="Jump to page"
                    value={pageJumpInput}
                    onChange={(e) => setPageJumpInput(e.target.value.replace(/[^0-9]/g, ""))}
                    onBlur={() => setPageJumpInput(String(currentVisiblePage))}
                    className="w-9 rounded border border-slate-200 bg-slate-50 px-1 py-0.5 text-center font-mono text-[10px] font-semibold text-slate-800 outline-none focus:border-blue-500 focus:bg-white"
                  />
                  <span className="font-mono text-[9px] text-slate-400">/ {pageCount}</span>
                </form>
              </>
            )}
          </div>
        </div>

        {/* Virtualized PDF Document Desk */}
        <main
          ref={scrollContainerRef}
          onClick={() => {
            if (showExportMenu) setShowExportMenu(false);
          }}
          className="flex-1 overflow-y-auto px-16 py-10"
        >
          {docMeta.document.status === "PROCESSING" ? (
            <div className="flex h-full flex-col items-center justify-center text-center">
              <div className="max-w-md rounded-2xl border border-slate-200 bg-white p-8 shadow-sm">
                <div className="mx-auto mb-4 h-10 w-10 animate-spin rounded-full border-3 border-slate-200 border-t-[#0f294a]" />
                <h2 className="text-sm font-bold text-slate-900">
                  Sanitizing &amp; Optimizing Learning Resource PDF…
                </h2>
                <p className="mt-2 text-xs leading-relaxed text-slate-500">
                  Stripping active scripts, linearizing pages for fast streaming, and indexing page
                  geometry. Large textbooks may take a few seconds — the studio will open
                  automatically as soon as processing completes.
                </p>
              </div>
            </div>
          ) : !pdfDoc ? (
            <div className="flex h-full items-center justify-center text-sm text-slate-500">
              Streaming PDF pages via HTTP Range Requests…
            </div>
          ) : (
            Array.from({ length: pageCount }, (_, idx) => {
              const dims = pageDims[idx] ?? { width: 612, height: 792 };
              // Build chronological version list strictly for this page:
              // Rev 1 (Original) + every subsequent ready revision where this page changed.
              const pageVersions: RevisionSummary[] = [];
              for (const rev of readyRevisionsUpToView) {
                if (idx >= rev.pageCount) continue;
                if (
                  rev.revisionNumber === 1 ||
                  rev.changedPages.includes(idx) ||
                  pageVersions.length === 0
                ) {
                  pageVersions.push(rev);
                }
              }
              const defaultPageRevId =
                pageVersions.at(-1)?.id ?? viewingRevisionId ?? docMeta.document.activeRevisionId;
              const overrideRevId = pageRevisionOverrides[idx];
              const activePageRevId =
                overrideRevId && pageVersions.some((v) => v.id === overrideRevId)
                  ? overrideRevId
                  : defaultPageRevId;

              return (
                <PdfPageCanvas
                  key={idx}
                  pdfDoc={pdfDoc}
                  pdfDocsByRevId={pdfDocsByRevId}
                  revisionId={activePageRevId}
                  pageVersions={pageVersions}
                  pageIndex={idx}
                  baseWidth={dims.width}
                  baseHeight={dims.height}
                  zoom={zoom}
                  annotations={crdtState.annotations}
                  suggestions={crdtState.suggestions}
                  conflictClusters={conflictClusters}
                  profiles={profiles}
                  cursorBus={activeCursorBus}
                  canEdit={canEdit}
                  onSelectPageRevision={handleSelectPageRevision}
                  onEnsureRevisionPdfLoaded={ensureRevisionPdfLoaded}
                  onVisibilityChange={handleVisibilityChange}
                  onPointerMovePage={handlePointerMovePage}
                  onTextSelected={handleTextSelected}
                  onCreateAreaNote={openCommentComposer}
                />
              );
            })
          )}
        </main>

        {/* Right Inspector Sidebar */}
        <InspectorSidebar
          role={docMeta.me.role}
          selfActorId={docMeta.me.actorId}
          anonymityPolicy={anonymityPolicy}
          revisions={revisions}
          annotations={crdtState.annotations}
          threads={crdtState.threads}
          suggestions={crdtState.suggestions}
          conflictClusters={conflictClusters}
          profiles={profiles}
          onJumpToPage={handleJumpToPage}
          onReplyThread={(threadId, body) => {
            sessionRef.current?.crdt.addReply({
              threadId,
              authorActorId: docMeta.me.actorId,
              body,
            });
          }}
          onToggleThreadResolve={(threadId, currentlyResolved) => {
            sessionRef.current?.crdt.setThreadStatus(
              threadId,
              currentlyResolved ? "OPEN" : "RESOLVED",
              docMeta.me.actorId
            );
          }}
          onDeleteAnnotation={(annotationId) => {
            sessionRef.current?.crdt.softDeleteAnnotation(annotationId);
            pushToast({ tone: "info", title: "Annotation soft-deleted (tombstone preserved)" });
          }}
          onAcceptSuggestion={handleAcceptSuggestion}
          onRejectSuggestion={handleRejectSuggestion}
          onRebaseSuggestion={handleRebaseSuggestion}
          onChangeAnonymityPolicy={async (policy) => {
            try {
              await apiClient.updateAnonymityPolicy(docMeta.document.id, policy);
              setAnonymityPolicy(policy);
              pushToast({
                tone: "success",
                title:
                  policy === "STRICT_BLIND_REVIEW"
                    ? "Strict Blind Review enforced for all participants"
                    : "Standard per-user privacy mode restored",
              });
            } catch (err) {
              pushToast({
                tone: "error",
                title: "Could not update anonymity policy",
                detail: err instanceof Error ? err.message : undefined,
              });
            }
          }}
        />
      </div>

      {/* ==================== FLOATING TEXT SELECTION ACTION BAR ==================== */}
      {selectionDraft && canEdit && (
        <div
          className="fixed z-50 flex -translate-x-1/2 -translate-y-full items-center gap-1.5 rounded-xl border border-slate-200 bg-slate-900 px-2.5 py-1.5 text-white shadow-xl"
          style={{
            left: Math.max(180, Math.min(window.innerWidth - 220, selectionDraft.clientX)),
            top: Math.max(70, selectionDraft.clientY - 10),
          }}
        >
          <div className="flex items-center gap-1 pr-1">
            {HIGHLIGHT_COLORS.map((c) => (
              <button
                key={c.id}
                onClick={() => handleQuickHighlight(c.hex)}
                title={`Highlight (${c.label})`}
                className="h-4 w-4 rounded-full border border-white/40 transition hover:scale-125"
                style={{ backgroundColor: c.hex }}
              />
            ))}
          </div>
          <div className="h-4 w-px bg-slate-700" />
          <button
            onClick={() => openCommentComposer(selectionDraft.anchor)}
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium hover:bg-slate-800"
          >
            <MessageSquarePlus className="h-3.5 w-3.5 text-sky-400" />
            Comment
          </button>
          <button
            onClick={() => openSuggestionComposer(selectionDraft.anchor)}
            className="inline-flex items-center gap-1 rounded-md bg-orange-500 px-2 py-1 text-xs font-semibold text-white hover:bg-orange-600"
          >
            <Sparkles className="h-3.5 w-3.5" />
            Suggest Edit
          </button>
        </div>
      )}

      {/* ==================== OVERLAPPING ANNOTATIONS STACK POPOVER ==================== */}
      {overlapStackIds && overlapStackPos && (
        <div
          className="fixed z-50 w-72 rounded-xl border border-slate-200 bg-white p-2 shadow-xl"
          style={{
            left: Math.min(window.innerWidth - 300, overlapStackPos.x + 8),
            top: Math.min(window.innerHeight - 240, overlapStackPos.y + 8),
          }}
        >
          <div className="mb-1.5 flex items-center justify-between px-1.5 text-[11px] font-bold text-slate-700">
            <span className="inline-flex items-center gap-1">
              <Layers className="h-3.5 w-3.5 text-blue-600" />
              {overlapStackIds.length} Overlapping Annotations
            </span>
            <button onClick={() => setOverlapStack(null)} className="text-slate-400 hover:text-slate-600">
              ✕
            </button>
          </div>
          <div className="space-y-1">
            {overlapStackIds.map((id) => {
              const ann = crdtState.annotations.find((a) => a.id === id);
              if (!ann) return null;
              const author = profiles.get(ann.authorActorId)?.displayName ?? "Reviewer";
              return (
                <button
                  key={id}
                  onClick={() => {
                    selectAnnotation(id, true);
                    setOverlapStack(null);
                    useStudioStore
                      .getState()
                      .setSidebarTab(ann.type === "SUGGESTION_ANCHOR" ? "SUGGESTIONS" : "THREADS");
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs hover:bg-slate-50"
                >
                  <span
                    className="h-3 w-3 shrink-0 rounded-full border border-black/15"
                    style={{ backgroundColor: ann.color }}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-semibold text-slate-800">{author}</div>
                    <div className="truncate text-[11px] text-slate-500">
                      {ann.anchor.textQuote.exact}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* ==================== COMMENT / SUGGESTION COMPOSER MODAL ==================== */}
      {composerMode && composerAnchor && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/35 p-4 backdrop-blur-xs">
          <form
            onSubmit={submitComposer}
            className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-5 shadow-2xl"
          >
            <h2 className="text-sm font-bold text-slate-900">
              {composerMode === "COMMENT" ? "Add Inline Comment Thread" : "Suggest Content Change"}
            </h2>
            <p className="mt-1 line-clamp-2 rounded-lg border-l-3 border-blue-500 bg-slate-50 px-2.5 py-1.5 text-xs italic text-slate-600">
              &ldquo;{composerAnchor.textQuote.exact}&rdquo;
            </p>

            {composerMode === "COMMENT" ? (
              <textarea
                autoFocus
                rows={3}
                value={commentBody}
                onChange={(e) => setCommentBody(e.target.value)}
                placeholder="Write a comment for collaborators..."
                className="mt-3 w-full rounded-lg border border-slate-200 p-2.5 text-xs outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
              />
            ) : (
              <div className="mt-3 space-y-3">
                <div className="grid grid-cols-3 gap-1.5">
                  {(["REPLACE", "INSERT", "DELETE"] as const).map((op) => (
                    <button
                      type="button"
                      key={op}
                      onClick={() => setSugOperation(op)}
                      className={`rounded-lg border py-1.5 text-xs font-semibold transition ${
                        sugOperation === op
                          ? "border-orange-500 bg-orange-50 text-orange-800"
                          : "border-slate-200 text-slate-600 hover:bg-slate-50"
                      }`}
                    >
                      {op}
                    </button>
                  ))}
                </div>
                {sugOperation !== "DELETE" && (
                  <div>
                    <label className="mb-1 block text-[11px] font-semibold text-slate-700">
                      Proposed Replacement / Inserted Text
                    </label>
                    <textarea
                      autoFocus
                      rows={3}
                      value={sugProposed}
                      onChange={(e) => setSugProposed(e.target.value)}
                      className="w-full rounded-lg border border-slate-200 p-2.5 font-mono text-xs outline-none focus:border-orange-500 focus:ring-2 focus:ring-orange-100"
                    />
                  </div>
                )}
                <div>
                  <label className="mb-1 block text-[11px] font-semibold text-slate-700">
                    Rationale (Optional)
                  </label>
                  <input
                    value={sugRationale}
                    onChange={(e) => setSugRationale(e.target.value)}
                    placeholder="Why are you suggesting this edit?"
                    className="w-full rounded-lg border border-slate-200 px-2.5 py-2 text-xs outline-none focus:border-orange-500"
                  />
                </div>
              </div>
            )}

            <div className="mt-4 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setComposerMode(null);
                  setComposerAnchor(null);
                }}
                className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="rounded-lg bg-blue-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-blue-700"
              >
                {composerMode === "COMMENT" ? "Post Comment" : "Submit Suggestion"}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* ==================== SHARE & COLLABORATORS MODAL ==================== */}
      {showShareModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/35 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-5 shadow-2xl">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-bold text-slate-900">Share Collaborative Session</h2>
              <button
                onClick={() => setShowShareModal(false)}
                className="text-slate-400 hover:text-slate-600"
              >
                ✕
              </button>
            </div>
            <p className="mt-1 text-xs text-slate-500">
              Document access is strictly ACL-enforced. Generate a revocable share link below or
              assign a collaborator directly by email.
            </p>

            {docMeta.me.role === "OWNER" ? (
              <div className="mt-3 space-y-2 rounded-xl border border-slate-200 bg-slate-50 p-3">
                <div className="text-xs font-semibold text-slate-800">
                  Create Revocable Share Link (7-day expiry)
                </div>
                <div className="flex items-center gap-2">
                  <select
                    id="lrqas-share-link-role"
                    name="shareLinkRole"
                    aria-label="Share link role"
                    value={shareLinkRole}
                    onChange={(e) =>
                      setShareLinkRole(e.target.value as "EDITOR" | "COMMENTER" | "VIEWER")
                    }
                    className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs"
                  >
                    <option value="VIEWER">VIEWER (Read-only)</option>
                    <option value="COMMENTER">COMMENTER (Highlights & Suggestions)</option>
                    <option value="EDITOR">EDITOR (Accept/Reject OCC)</option>
                  </select>
                  <button
                    type="button"
                    onClick={async () => {
                      try {
                        const created = await apiClient.createShareLink(
                          docMeta.document.id,
                          shareLinkRole,
                          24 * 7
                        );
                        const fullUrl = `${window.location.origin}/share/${created.token}`;
                        setGeneratedShareUrl(fullUrl);
                        await navigator.clipboard.writeText(fullUrl).catch(() => {});
                        pushToast({
                          tone: "success",
                          title: `Revocable ${created.role} share link created & copied`,
                        });
                      } catch (err) {
                        pushToast({
                          tone: "error",
                          title: "Could not create share link",
                          detail: err instanceof Error ? err.message : undefined,
                        });
                      }
                    }}
                    className="flex-1 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800"
                  >
                    Generate Link
                  </button>
                </div>
                {generatedShareUrl && (
                  <div className="flex items-center gap-2 pt-1">
                    <input
                      id="lrqas-generated-share-url"
                      name="generatedShareUrl"
                      aria-label="Generated share URL"
                      readOnly
                      value={generatedShareUrl}
                      className="flex-1 rounded-lg border border-emerald-200 bg-white px-2.5 py-1.5 font-mono text-[11px] text-emerald-900"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard.writeText(generatedShareUrl);
                        pushToast({ tone: "success", title: "Share link copied!" });
                      }}
                      className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700"
                    >
                      <Check className="h-3.5 w-3.5" />
                      Copy
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <div className="mt-3 rounded-lg bg-slate-50 p-3 text-xs text-slate-600">
                Only document owners can mint revocable share links or invite new collaborators.
              </div>
            )}

            {docMeta.me.role === "OWNER" && (
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (!inviteEmail.trim()) return;
                  try {
                    await apiClient.inviteParticipant(
                      docMeta.document.id,
                      inviteEmail.trim(),
                      inviteRole
                    );
                    setInviteEmail("");
                    pushToast({ tone: "success", title: "Reviewer assigned to learning resource" });
                  } catch (err) {
                    pushToast({
                      tone: "error",
                      title: "Assignment failed",
                      detail: err instanceof Error ? err.message : undefined,
                    });
                  }
                }}
                className="mt-4 space-y-2.5 border-t border-slate-100 pt-4"
              >
                <div className="text-xs font-semibold text-slate-800">
                  Assign LRQAS Personnel (Evaluator, Author, Editor)
                </div>

                {directoryUsers.length > 0 && (
                  <select
                    id="lrqas-directory-picker"
                    name="directoryPicker"
                    aria-label="Select LRQAS user from directory"
                    value={directoryUsers.some((u) => u.email === inviteEmail) ? inviteEmail : ""}
                    onChange={(e) => {
                      const chosen = directoryUsers.find((u) => u.email === e.target.value);
                      if (chosen) {
                        setInviteEmail(chosen.email);
                        const defRole = defaultDocumentRoleForSystemRole(chosen.systemRole);
                        setInviteRole(defRole === "OWNER" ? "EDITOR" : defRole);
                      }
                    }}
                    className="w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-800 outline-none focus:border-blue-500"
                  >
                    <option value="">Select from provisioned LRQAS directory…</option>
                    {directoryUsers.map((u) => {
                      const areaMeta = getEvaluatorAreaMeta(u.evaluatorArea);
                      return (
                        <option key={u.id} value={u.email}>
                          {u.fullName} — {SYSTEM_ROLE_LABELS[u.systemRole]}
                          {areaMeta ? ` · ${areaMeta.shortLabel} (${areaMeta.name})` : ""} ({u.email})
                        </option>
                      );
                    })}
                  </select>
                )}

                <div className="flex gap-2">
                  <input
                    id="lrqas-invite-email"
                    name="inviteEmail"
                    aria-label="Collaborator email address"
                    type="email"
                    value={inviteEmail}
                    onChange={(e) => setInviteEmail(e.target.value)}
                    placeholder="name@institution.edu"
                    className="flex-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs outline-none focus:border-blue-500"
                  />
                  <select
                    id="lrqas-invite-role"
                    name="inviteRole"
                    aria-label="Collaborator document role"
                    value={inviteRole}
                    onChange={(e) =>
                      setInviteRole(e.target.value as "EDITOR" | "COMMENTER" | "VIEWER")
                    }
                    className="rounded-lg border border-slate-200 px-2 py-1.5 text-xs"
                  >
                    <option value="EDITOR">EDITOR</option>
                    <option value="COMMENTER">COMMENTER</option>
                    <option value="VIEWER">VIEWER</option>
                  </select>
                  <button
                    type="submit"
                    className="rounded-lg bg-[#0f294a] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#173c6b]"
                  >
                    Assign
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}

      {/* ==================== REVISIONS & PAGE VERSIONING MODAL ==================== */}
      {showRevisionsModal && (
        <RevisionsModal
          documentId={docMeta.document.id}
          activeRevisionId={docMeta.document.activeRevisionId}
          viewingRevisionId={viewingRevisionId}
          revisions={revisions}
          systemRole={docMeta.me.systemRole}
          docRole={docMeta.me.role}
          onClose={() => setShowRevisionsModal(false)}
          onRevisionsUpdated={(nextRevs, publishedId) => {
            setRevisions(nextRevs);
            if (publishedId) {
              setDocMeta((prev) =>
                prev
                  ? { ...prev, document: { ...prev.document, activeRevisionId: publishedId } }
                  : prev
              );
            }
          }}
          onSelectViewingRevision={handleSelectViewingRevision}
          onJumpToPage={handleJumpToPage}
          onToast={pushToast}
        />
      )}

      {/* ==================== TOAST STACK ==================== */}
      <div className="pointer-events-none fixed bottom-4 left-4 z-50 flex flex-col gap-2">
        {toasts.map((t) => (
          <div
            key={t.id}
            onClick={() => dismissToast(t.id)}
            className={`pointer-events-auto max-w-sm cursor-pointer rounded-xl border px-3.5 py-2.5 text-xs shadow-lg ${
              t.tone === "success"
                ? "border-emerald-200 bg-emerald-50 text-emerald-900"
                : t.tone === "warning"
                  ? "border-amber-300 bg-amber-50 text-amber-900"
                  : t.tone === "error"
                    ? "border-rose-200 bg-rose-50 text-rose-900"
                    : "border-slate-200 bg-white text-slate-800"
            }`}
          >
            <div className="font-semibold">{t.title}</div>
            {t.detail && <div className="mt-0.5 text-[11px] opacity-85">{t.detail}</div>}
          </div>
        ))}
      </div>
    </div>
  );
}
