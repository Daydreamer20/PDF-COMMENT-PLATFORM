import { create } from "zustand";
import type { ActiveTool, HybridPdfAnchor } from "@pdf-collab/shared-types";

export interface SelectionDraft {
  anchor: HybridPdfAnchor;
  pageRectTop: number;
  pageRectLeft: number;
  clientX: number;
  clientY: number;
}

export interface StudioToast {
  id: string;
  tone: "info" | "success" | "warning" | "error";
  title: string;
  detail?: string;
}

interface StudioUiState {
  activeTool: ActiveTool;
  highlightColor: string;
  zoom: number;
  viewMode: "MARKUP" | "PREVIEW_ACCEPTED";
  sidebarTab: "THREADS" | "SUGGESTIONS" | "PRIVACY";
  selectedAnnotationId: string | null;
  pulsingAnnotationId: string | null;
  selectionDraft: SelectionDraft | null;
  overlapStackIds: string[] | null;
  overlapStackPos: { x: number; y: number } | null;
  toasts: StudioToast[];

  setActiveTool: (tool: ActiveTool) => void;
  setHighlightColor: (hex: string) => void;
  setZoom: (zoom: number) => void;
  setViewMode: (mode: "MARKUP" | "PREVIEW_ACCEPTED") => void;
  setSidebarTab: (tab: "THREADS" | "SUGGESTIONS" | "PRIVACY") => void;
  selectAnnotation: (id: string | null, pulse?: boolean) => void;
  setSelectionDraft: (draft: SelectionDraft | null) => void;
  setOverlapStack: (ids: string[] | null, pos?: { x: number; y: number } | null) => void;
  pushToast: (toast: Omit<StudioToast, "id">) => void;
  dismissToast: (id: string) => void;
}

export const useStudioStore = create<StudioUiState>((set) => ({
  activeTool: "SELECT",
  highlightColor: "#FDE047",
  zoom: 1.15,
  viewMode: "MARKUP",
  sidebarTab: "SUGGESTIONS",
  selectedAnnotationId: null,
  pulsingAnnotationId: null,
  selectionDraft: null,
  overlapStackIds: null,
  overlapStackPos: null,
  toasts: [],

  setActiveTool: (activeTool) => set({ activeTool }),
  setHighlightColor: (highlightColor) => set({ highlightColor }),
  setZoom: (zoom) => set({ zoom: Math.max(0.6, Math.min(2.25, Number(zoom.toFixed(2)))) }),
  setViewMode: (viewMode) => set({ viewMode }),
  setSidebarTab: (sidebarTab) => set({ sidebarTab }),

  selectAnnotation: (selectedAnnotationId, pulse = false) => {
    set({ selectedAnnotationId, pulsingAnnotationId: pulse ? selectedAnnotationId : null });
    if (pulse && selectedAnnotationId) {
      setTimeout(() => {
        set((s) => (s.pulsingAnnotationId === selectedAnnotationId ? { pulsingAnnotationId: null } : s));
      }, 1900);
    }
  },

  setSelectionDraft: (selectionDraft) => set({ selectionDraft }),
  setOverlapStack: (overlapStackIds, overlapStackPos = null) =>
    set({ overlapStackIds, overlapStackPos }),

  pushToast: (toast) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    set((s) => ({ toasts: [...s.toasts.slice(-3), { ...toast, id }] }));
    setTimeout(() => {
      set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
    }, 4500);
  },

  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
}));
