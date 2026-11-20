"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, MessageSquare } from "lucide-react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import {
  hitTestAnnotationsAtPoint,
  type AnnotationSnapshot,
  type SuggestionConflictCluster,
  type SuggestionSnapshot,
} from "@pdf-collab/crdt-schema";
import {
  domRectToNormalizedPdfQuad,
  getEvaluatorAreaMeta,
  pointToNormalizedPdf,
  type HybridPdfAnchor,
  type NormalizedQuad,
  type ProjectedActorProfile,
} from "@pdf-collab/shared-types";
import type { RemoteCursorBus } from "@/lib/collab-client";
import { useStudioStore } from "@/lib/studio-store";
import { RemoteCursorsLayer } from "./RemoteCursorsLayer";

interface PdfPageCanvasProps {
  pdfDoc: PDFDocumentProxy;
  revisionId: string;
  pageIndex: number; // 0-based
  baseWidth: number;
  baseHeight: number;
  zoom: number;
  annotations: AnnotationSnapshot[];
  suggestions: SuggestionSnapshot[];
  conflictClusters: SuggestionConflictCluster[];
  profiles: Map<string, ProjectedActorProfile>;
  cursorBus: RemoteCursorBus;
  canEdit: boolean;
  onVisibilityChange: (pageIndex: number, isVisible: boolean) => void;
  onPointerMovePage: (pageIndex: number, normX: number, normY: number) => void;
  onTextSelected: (anchor: HybridPdfAnchor, clientX: number, clientY: number, pageRect: DOMRect) => void;
  onCreateAreaNote: (anchor: HybridPdfAnchor) => void;
}

interface TextSpanItem {
  str: string;
  left: number;
  top: number;
  fontSize: number;
  width: number;
  charStart: number;
  charEnd: number;
}

export function PdfPageCanvas({
  pdfDoc,
  revisionId,
  pageIndex,
  baseWidth,
  baseHeight,
  zoom,
  annotations,
  suggestions,
  conflictClusters,
  profiles,
  cursorBus,
  canEdit,
  onVisibilityChange,
  onPointerMovePage,
  onTextSelected,
  onCreateAreaNote,
}: PdfPageCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textLayerRef = useRef<HTMLDivElement | null>(null);

  const [isNearby, setIsNearby] = useState(pageIndex < 2);
  const [renderedSize, setRenderedSize] = useState({
    width: Math.round(baseWidth * zoom),
    height: Math.round(baseHeight * zoom),
  });

  useEffect(() => {
    setRenderedSize({
      width: Math.round(baseWidth * zoom),
      height: Math.round(baseHeight * zoom),
    });
  }, [baseWidth, baseHeight, zoom]);
  const [textSpans, setTextSpans] = useState<TextSpanItem[]>([]);
  const fullPageTextRef = useRef("");

  const activeTool = useStudioStore((s) => s.activeTool);
  const viewMode = useStudioStore((s) => s.viewMode);
  const selectedAnnotationId = useStudioStore((s) => s.selectedAnnotationId);
  const pulsingAnnotationId = useStudioStore((s) => s.pulsingAnnotationId);
  const selectAnnotation = useStudioStore((s) => s.selectAnnotation);
  const setOverlapStack = useStudioStore((s) => s.setOverlapStack);

  // Virtualization observer: mount canvas within 700px of viewport, unmount far pages to cap GPU RAM
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const nearObs = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;
        setIsNearby(entry.isIntersecting);
      },
      { rootMargin: "700px 0px" }
    );

    const visibleObs = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;
        onVisibilityChange(pageIndex, entry.isIntersecting);
      },
      { threshold: 0.1 }
    );

    nearObs.observe(el);
    visibleObs.observe(el);

    return () => {
      nearObs.disconnect();
      visibleObs.disconnect();
    };
  }, [pageIndex, onVisibilityChange]);

  // Render PDF page bitmap + selectable text layer when nearby
  useEffect(() => {
    if (!isNearby) {
      // Release GPU backing canvas texture when scrolled far away
      if (canvasRef.current) {
        canvasRef.current.width = 0;
        canvasRef.current.height = 0;
      }
      return;
    }

    let cancelled = false;
    let renderTask: { cancel: () => void; promise: Promise<void> } | null = null;

    async function renderPage() {
      const page = await pdfDoc.getPage(pageIndex + 1);
      if (cancelled) return;

      const viewport = page.getViewport({ scale: zoom });
      const dpr = Math.min(window.devicePixelRatio || 1, 2);

      setRenderedSize({
        width: Math.round(viewport.width),
        height: Math.round(viewport.height),
      });

      const canvas = canvasRef.current;
      if (canvas) {
        const ctx = canvas.getContext("2d");
        canvas.width = Math.floor(viewport.width * dpr);
        canvas.height = Math.floor(viewport.height * dpr);
        canvas.style.width = `${viewport.width}px`;
        canvas.style.height = `${viewport.height}px`;

        if (ctx) {
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          renderTask = page.render({ canvasContext: ctx, viewport }) as unknown as {
            cancel: () => void;
            promise: Promise<void>;
          };
          try {
            await renderTask.promise;
          } catch {
            // Cancelled due to rapid zoom change
            return;
          }
        }
      }

      // Extract positioned selectable text items for HybridPdfAnchor extraction
      const textContent = await page.getTextContent();
      if (cancelled) return;

      const items: TextSpanItem[] = [];
      let cursor = 0;
      let fullText = "";

      for (const rawItem of textContent.items) {
        if (!("str" in rawItem) || !rawItem.str) continue;
        const tx = rawItem.transform; // [a, b, c, d, e, f] in PDF user space
        const [vx, vy] = viewport.convertToViewportPoint(tx[4], tx[5]);
        const fontHeight = Math.hypot(tx[2], tx[3]) * zoom;
        const scaledWidth = rawItem.width * zoom;

        const charStart = cursor;
        const str = rawItem.str;
        const charEnd = cursor + str.length;
        cursor = charEnd + 1;
        fullText += `${str} `;

        items.push({
          str,
          left: vx,
          top: vy - fontHeight * 0.88,
          fontSize: Math.max(6, fontHeight),
          width: Math.max(2, scaledWidth),
          charStart,
          charEnd,
        });
      }

      fullPageTextRef.current = fullText;
      setTextSpans(items);
    }

    void renderPage();

    return () => {
      cancelled = true;
      try {
        renderTask?.cancel();
      } catch {
        // ignore
      }
    };
  }, [pdfDoc, pageIndex, zoom, isNearby]);

  const pageAnnotations = useMemo(
    () =>
      annotations.filter(
        (a) => a.deletedAt === null && a.anchor.pageIndex === pageIndex
      ),
    [annotations, pageIndex]
  );

  const pageSuggestions = useMemo(
    () => suggestions.filter((s) => s.anchor.pageIndex === pageIndex),
    [suggestions, pageIndex]
  );

  const pageClusters = useMemo(
    () => conflictClusters.filter((c) => c.pageIndex === pageIndex && c.isConflicting),
    [conflictClusters, pageIndex]
  );

  const suggestionByAnnId = useMemo(
    () => new Map(pageSuggestions.map((s) => [s.annotationId, s])),
    [pageSuggestions]
  );

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const { normX, normY } = pointToNormalizedPdf(e.clientX, e.clientY, rect);
    onPointerMovePage(pageIndex, normX, normY);
  };

  const handleMouseUp = (e: React.MouseEvent<HTMLDivElement>) => {
    const pageEl = containerRef.current;
    if (!pageEl) return;
    const pageRect = pageEl.getBoundingClientRect();

    // Area-Note tool: single click drops an anchored area note pin
    if (activeTool === "COMMENT" && canEdit) {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) {
        const { normX, normY } = pointToNormalizedPdf(e.clientX, e.clientY, pageRect);
        const w = 0.04;
        const h = 0.032;
        onCreateAreaNote({
          pdfRevisionId: revisionId,
          pageIndex,
          pageRotation: 0,
          quads: [
            {
              x: Math.max(0, Math.min(1 - w, normX - w / 2)),
              y: Math.max(0, Math.min(1 - h, normY - h / 2)),
              w,
              h,
            },
          ],
          textPosition: { startChar: 0, endChar: 0 },
          textQuote: { exact: `Pinned note on Page ${pageIndex + 1}`, prefix: "", suffix: "" },
        });
        return;
      }
    }

    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      // Check stacked hit-testing for overlapping annotations when clicking directly
      const { normX, normY } = pointToNormalizedPdf(e.clientX, e.clientY, pageRect);
      const hits = hitTestAnnotationsAtPoint(pageAnnotations, pageIndex, normX, normY);
      if (hits.length > 1) {
        setOverlapStack(
          hits.map((h) => h.id),
          { x: e.clientX, y: e.clientY }
        );
      } else if (hits.length === 1) {
        setOverlapStack(null);
        selectAnnotation(hits[0].id);
      } else {
        setOverlapStack(null);
      }
      return;
    }

    const range = selection.getRangeAt(0);
    if (!textLayerRef.current?.contains(range.commonAncestorContainer)) return;

    const exact = selection.toString().replace(/\s+/g, " ").trim();
    if (!exact) return;

    const clientRects = Array.from(range.getClientRects());
    const quads: NormalizedQuad[] = [];
    for (const r of clientRects) {
      const q = domRectToNormalizedPdfQuad(r, pageRect);
      if (q) quads.push(q);
    }
    if (quads.length === 0) return;

    // Resolve semantic character position from DOM span data attributes
    const findSpanEl = (node: Node): HTMLElement | null => {
      let cur: Node | null = node;
      while (cur && cur !== textLayerRef.current) {
        if (cur instanceof HTMLElement && cur.dataset.charStart !== undefined) return cur;
        cur = cur.parentNode;
      }
      return null;
    };

    const startSpan = findSpanEl(range.startContainer);
    const endSpan = findSpanEl(range.endContainer);
    const fullText = fullPageTextRef.current;

    let startChar = startSpan
      ? Number(startSpan.dataset.charStart) + range.startOffset
      : Math.max(0, fullText.indexOf(exact));
    let endChar = endSpan
      ? Number(endSpan.dataset.charStart) + range.endOffset
      : startChar + exact.length;
    if (endChar <= startChar) endChar = startChar + exact.length;

    const prefix = fullText.slice(Math.max(0, startChar - 32), startChar).trim();
    const suffix = fullText.slice(endChar, Math.min(fullText.length, endChar + 32)).trim();

    const anchor: HybridPdfAnchor = {
      pdfRevisionId: revisionId,
      pageIndex,
      pageRotation: 0,
      quads,
      textPosition: { startChar, endChar },
      textQuote: { exact, prefix, suffix },
    };

    const bounds = range.getBoundingClientRect();
    onTextSelected(anchor, bounds.left + bounds.width / 2, bounds.top, pageRect);
  };

  return (
    <div
      ref={containerRef}
      data-page-index={pageIndex}
      onPointerMove={handlePointerMove}
      onMouseUp={handleMouseUp}
      className="relative mx-auto mb-6 select-none bg-white shadow-[0_2px_12px_rgba(15,23,42,0.08),0_0_0_1px_rgba(15,23,42,0.06)] transition-shadow"
      style={{
        width: renderedSize.width,
        height: renderedSize.height,
      }}
    >
      {/* Page number margin indicator */}
      <div className="pointer-events-none absolute -top-5 left-0 text-[11px] font-medium text-slate-400">
        Page {pageIndex + 1}
      </div>

      {/* Layer 1: Virtualized High-DPI PDF.js Bitmap Canvas */}
      <canvas ref={canvasRef} className="block h-full w-full" />

      {/* Layer 2: Interactive Annotation & Suggestion Overlay */}
      <div className="pointer-events-none absolute inset-0 z-10 overflow-hidden">
        {pageAnnotations.map((ann) => {
          const isSelected = selectedAnnotationId === ann.id;
          const isPulsing = pulsingAnnotationId === ann.id;
          const linkedSug = suggestionByAnnId.get(ann.id);

          // In Preview Accepted mode, accepted suggestions mask original box & draw new text
          if (viewMode === "PREVIEW_ACCEPTED" && linkedSug?.status === "ACCEPTED") {
            const first = ann.anchor.quads[0];
            return (
              <React.Fragment key={ann.id}>
                {ann.anchor.quads.map((q, idx) => (
                  <div
                    key={idx}
                    className="absolute bg-white"
                    style={{
                      left: `${q.x * 100}%`,
                      top: `${q.y * 100}%`,
                      width: `${q.w * 100}%`,
                      height: `${q.h * 100}%`,
                    }}
                  />
                ))}
                {first && linkedSug.operation !== "DELETE" && (
                  <div
                    className="absolute flex items-center rounded bg-emerald-50/95 px-1 font-medium text-emerald-900 ring-1 ring-emerald-300"
                    style={{
                      left: `${first.x * 100}%`,
                      top: `${first.y * 100}%`,
                      minWidth: `${first.w * 100}%`,
                      minHeight: `${first.h * 100}%`,
                      fontSize: `${Math.max(9, first.h * renderedSize.height * 0.72)}px`,
                    }}
                  >
                    {linkedSug.proposedText}
                  </div>
                )}
              </React.Fragment>
            );
          }

          if (ann.type === "AREA_NOTE") {
            const q = ann.anchor.quads[0];
            if (!q) return null;
            const authorProfile = profiles.get(ann.authorActorId);
            const areaMeta = getEvaluatorAreaMeta(authorProfile?.evaluatorArea);
            const pinColor = areaMeta?.accentHex ?? authorProfile?.color ?? "#2563EB";
            return (
              <div
                key={ann.id}
                title={
                  areaMeta
                    ? `${authorProfile?.displayName ?? "Evaluator"} · ${areaMeta.fullLabel}`
                    : (authorProfile?.displayName ?? "Comment Pin")
                }
                className={`absolute flex items-center gap-1 -translate-x-1/2 -translate-y-1/2 rounded-full px-1.5 py-1 text-white shadow-md ring-2 ring-white ${
                  isSelected ? "scale-110 ring-blue-300" : ""
                } ${isPulsing ? "highlight-pulse" : ""}`}
                style={{
                  left: `${(q.x + q.w / 2) * 100}%`,
                  top: `${(q.y + q.h / 2) * 100}%`,
                  backgroundColor: pinColor,
                }}
              >
                <MessageSquare className="h-3.5 w-3.5 shrink-0" />
                {areaMeta && (
                  <span className="pr-0.5 font-mono text-[9px] font-bold leading-none">
                    {areaMeta.compactCode}
                  </span>
                )}
              </div>
            );
          }

          const isSuggestion = ann.type === "SUGGESTION_ANCHOR";
          const sugStatus = linkedSug?.status;
          const authorProfile = profiles.get(ann.authorActorId);
          const authorAreaMeta = getEvaluatorAreaMeta(authorProfile?.evaluatorArea);
          const effectiveHighlightBg = isSuggestion
            ? sugStatus === "ACCEPTED"
              ? "rgba(16, 185, 129, 0.25)"
              : sugStatus === "CONFLICT_SUPERSEDED"
                ? "rgba(148, 163, 184, 0.25)"
                : sugStatus === "REJECTED"
                  ? "rgba(239, 68, 68, 0.14)"
                  : "rgba(251, 146, 60, 0.30)"
            : (authorAreaMeta?.highlightHex ?? ann.color);

          return (
            <React.Fragment key={ann.id}>
              {ann.anchor.quads.map((q, idx) => {
                const bg = effectiveHighlightBg;

                return (
                  <div
                    key={idx}
                    className={`absolute rounded-[2px] transition-all ${
                      isSelected ? "ring-2 ring-blue-600/80" : ""
                    } ${isPulsing ? "highlight-pulse" : ""}`}
                    style={{
                      left: `${q.x * 100}%`,
                      top: `${q.y * 100}%`,
                      width: `${q.w * 100}%`,
                      height: `${q.h * 100}%`,
                      backgroundColor: bg,
                      opacity: isSuggestion ? 1 : 0.48,
                      mixBlendMode: isSuggestion ? "normal" : "multiply",
                      borderBottom:
                        isSuggestion && sugStatus === "PENDING"
                          ? `2px dashed ${authorAreaMeta?.accentHex ?? "#ea580c"}`
                          : isSuggestion && sugStatus === "ACCEPTED"
                            ? "2px solid #059669"
                            : authorAreaMeta
                              ? `2px solid ${authorAreaMeta.accentHex}`
                              : undefined,
                    }}
                  >
                    {isSuggestion && sugStatus !== "REJECTED" && (
                      <div className="absolute inset-x-0 top-1/2 h-[1.5px] bg-orange-600/75" />
                    )}
                  </div>
                );
              })}
            </React.Fragment>
          );
        })}

        {/* Competing Overlapping Suggestions Conflict Badges */}
        {viewMode === "MARKUP" &&
          pageClusters.map((cluster) => {
            const firstQuad = cluster.suggestions[0]?.anchor.quads[0];
            if (!firstQuad) return null;
            return (
              <div
                key={cluster.clusterId}
                className="pointer-events-auto absolute z-20 inline-flex cursor-pointer items-center gap-1 rounded-full bg-amber-600 px-2 py-0.5 text-[10px] font-semibold text-white shadow-md ring-2 ring-white hover:bg-amber-700"
                style={{
                  left: `${Math.min(82, (firstQuad.x + firstQuad.w) * 100)}%`,
                  top: `${Math.max(1, firstQuad.y * 100 - 2.6)}%`,
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  useStudioStore.getState().setSidebarTab("SUGGESTIONS");
                  selectAnnotation(cluster.suggestions[0].annotationId, true);
                }}
                title="Competing overlapping suggestions — click to compare & resolve"
              >
                <AlertTriangle className="h-3 w-3" />
                <span>{cluster.suggestions.length} competing edits</span>
              </div>
            );
          })}
      </div>

      {/* Layer 3: Selectable Transparent PDF.js Text Layer */}
      <div
        ref={textLayerRef}
        className="pdf-text-layer z-20"
        style={{
          cursor: activeTool === "COMMENT" ? "crosshair" : "text",
        }}
      >
        {textSpans.map((span, idx) => (
          <span
            key={idx}
            data-char-start={span.charStart}
            data-char-end={span.charEnd}
            style={{
              left: `${span.left}px`,
              top: `${span.top}px`,
              fontSize: `${span.fontSize}px`,
              width: `${span.width}px`,
            }}
          >
            {span.str}
          </span>
        ))}
      </div>

      {/* Layer 4: 60fps Interpolated Named / Initials Remote Cursors */}
      <RemoteCursorsLayer
        pageIndex={pageIndex}
        pageWidth={renderedSize.width}
        pageHeight={renderedSize.height}
        cursorBus={cursorBus}
        profiles={profiles}
      />
    </div>
  );
}
