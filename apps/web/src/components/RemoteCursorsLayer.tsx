"use client";

import React, { useEffect, useRef, useState } from "react";
import { Shield } from "lucide-react";
import { getEvaluatorAreaMeta, type ProjectedActorProfile } from "@pdf-collab/shared-types";
import type { RemoteCursorBus } from "@/lib/collab-client";

interface RemoteCursorsLayerProps {
  pageIndex: number;
  pageWidth: number;
  pageHeight: number;
  cursorBus: RemoteCursorBus;
  profiles: Map<string, ProjectedActorProfile>;
}

/**
 * High-frequency 60fps Remote Cursor Overlay.
 * React only re-renders when the SET of actorIds currently on this page changes.
 * All (x, y) motion runs inside a requestAnimationFrame spring-lerp loop
 * directly updating GPU-composited `transform: translate3d(...)`.
 */
export function RemoteCursorsLayer({
  pageIndex,
  pageWidth,
  pageHeight,
  cursorBus,
  profiles,
}: RemoteCursorsLayerProps) {
  const [visibleActorIds, setVisibleActorIds] = useState<string[]>([]);
  const nodeRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const smoothPosRef = useRef<Map<string, { x: number; y: number }>>(new Map());

  useEffect(() => {
    const syncRoster = () => {
      const ids: string[] = [];
      for (const [actorId, state] of cursorBus.cursors.entries()) {
        if (
          state.pageIndex === pageIndex &&
          state.normX !== null &&
          state.normY !== null
        ) {
          ids.push(actorId);
        }
      }
      ids.sort();
      setVisibleActorIds((prev) => {
        if (prev.length === ids.length && prev.every((id, i) => id === ids[i])) {
          return prev;
        }
        return ids;
      });
    };

    syncRoster();
    return cursorBus.subscribe(syncRoster);
  }, [cursorBus, pageIndex]);

  useEffect(() => {
    let rafId = 0;
    const tick = () => {
      for (const [actorId, el] of nodeRefs.current.entries()) {
        const target = cursorBus.cursors.get(actorId);
        if (!target || target.pageIndex !== pageIndex || target.normX === null || target.normY === null) {
          continue;
        }
        const tx = target.normX * pageWidth;
        const ty = target.normY * pageHeight;
        const prev = smoothPosRef.current.get(actorId) ?? { x: tx, y: ty };
        const nx = prev.x + (tx - prev.x) * 0.34;
        const ny = prev.y + (ty - prev.y) * 0.34;
        smoothPosRef.current.set(actorId, { x: nx, y: ny });
        el.style.transform = `translate3d(${nx.toFixed(2)}px, ${ny.toFixed(2)}px, 0)`;
      }
      rafId = window.requestAnimationFrame(tick);
    };

    if (visibleActorIds.length > 0) {
      rafId = window.requestAnimationFrame(tick);
    }
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [visibleActorIds, cursorBus, pageIndex, pageWidth, pageHeight]);

  if (visibleActorIds.length === 0) return null;

  return (
    <div
      className="pointer-events-none absolute inset-0 z-30 overflow-hidden"
      aria-hidden="true"
    >
      {visibleActorIds.map((actorId) => {
        const profile = profiles.get(actorId);
        const areaMeta = getEvaluatorAreaMeta(profile?.evaluatorArea);
        const color = areaMeta?.accentHex ?? profile?.color ?? "#2563EB";
        const label = profile?.displayName ?? "??";
        const isAnon = profile?.isAnonymous ?? true;

        return (
          <div
            key={actorId}
            ref={(el) => {
              if (el) nodeRefs.current.set(actorId, el);
              else nodeRefs.current.delete(actorId);
            }}
            data-testid={`remote-cursor-${actorId}`}
            className="absolute left-0 top-0 will-change-transform"
            style={{ transform: "translate3d(-999px, -999px, 0)" }}
          >
            {/* Crisp vector cursor arrow */}
            <svg
              width="18"
              height="22"
              viewBox="0 0 18 22"
              fill="none"
              className="drop-shadow-[0_1px_2px_rgba(15,23,42,0.35)]"
            >
              <path
                d="M1.5 1.5L16.2 10.6L9.4 12.1L6.1 19.2L1.5 1.5Z"
                fill={color}
                stroke="#FFFFFF"
                strokeWidth="1.5"
                strokeLinejoin="round"
              />
            </svg>
            {/* Privacy-projected name / initials pill */}
            <div
              className="ml-3 -mt-1 inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-semibold tracking-tight text-white shadow-sm ring-1 ring-white/80"
              style={{ backgroundColor: color }}
            >
              {isAnon && <Shield className="h-2.5 w-2.5 opacity-90" />}
              <span>{label}</span>
              {areaMeta && (
                <span className="rounded bg-white/20 px-1 py-0.2 font-mono text-[9px] font-bold">
                  {areaMeta.compactCode}
                </span>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
