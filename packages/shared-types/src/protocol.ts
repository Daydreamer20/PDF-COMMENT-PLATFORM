import type { NormalizedQuad } from "./schemas.js";

/**
 * WebSocket binary frame discriminators for single-socket multiplexing.
 * 0x00: Durable Yjs CRDT Sync protocol (lib0 encoded)
 * 0x01: Ephemeral Awareness / Cursor payload (UTF-8 JSON)
 * 0x02: Server-Authoritative Directory & OCC events (UTF-8 JSON)
 * 0x03: First-frame Authentication handshake (UTF-8 JSON)
 * 0x04: Protocol error frame (UTF-8 JSON)
 * 0x05: Heartbeat ping/pong
 */
export const WS_FRAME = {
  SYNC: 0x00,
  AWARENESS: 0x01,
  DIRECTORY: 0x02,
  AUTH: 0x03,
  ERROR: 0x04,
  HEARTBEAT: 0x05,
} as const;

export type WsFrameType = (typeof WS_FRAME)[keyof typeof WS_FRAME];

export function encodeBinaryFrame(type: WsFrameType, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(1 + payload.byteLength);
  out[0] = type;
  out.set(payload, 1);
  return out;
}

export function encodeJsonFrame(type: WsFrameType, data: unknown): Uint8Array {
  const encoded = new TextEncoder().encode(JSON.stringify(data));
  return encodeBinaryFrame(type, encoded);
}

export function decodeFrame(raw: Uint8Array): { type: WsFrameType; payload: Uint8Array } {
  if (raw.byteLength < 1) {
    throw new Error("Empty WebSocket frame");
  }
  return {
    type: raw[0] as WsFrameType,
    payload: raw.subarray(1),
  };
}

export function decodeJsonPayload<T>(payload: Uint8Array): T {
  const text = new TextDecoder().decode(payload);
  return JSON.parse(text) as T;
}

/**
 * High-contrast, colorblind-conscious palette for live cursors & highlights.
 */
export const COLLABORATOR_PALETTE = [
  "#2563EB", // Cobalt
  "#D97706", // Amber
  "#059669", // Emerald
  "#DC2626", // Crimson
  "#7C3AED", // Violet
  "#0891B2", // Cyan
  "#DB2777", // Magenta
  "#4F46E5", // Indigo
  "#EA580C", // Tangerine
  "#0D9488", // Teal
] as const;

export const HIGHLIGHT_COLORS = [
  { id: "area1", label: "Area 1 — Curriculum Alignment (Blue)", hex: "#93C5FD" },
  { id: "area2", label: "Area 2 — Content (Emerald)", hex: "#6EE7B7" },
  { id: "area3", label: "Area 3 — Lesson Design (Amber)", hex: "#FDE047" },
  { id: "area4", label: "Area 4 — Language (Purple)", hex: "#D8B4FE" },
  { id: "rose", label: "Editorial Note (Rose)", hex: "#FDA4AF" },
] as const;

/**
 * Unicode-safe initials extraction handling multi-part names, hyphens,
 * accents, and single-word / CJK names via Intl.Segmenter.
 */
export function extractInitials(fullName: string): string {
  const trimmed = fullName.trim();
  if (!trimmed) return "??";

  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const firstGrapheme = (word: string): string => {
    for (const seg of segmenter.segment(word)) {
      return seg.segment.toLocaleUpperCase();
    }
    return "";
  };

  const parts = trimmed
    .split(/[\s\-_]+/)
    .map((p) => p.trim())
    .filter(Boolean);

  if (parts.length === 1) {
    const graphemes = Array.from(segmenter.segment(parts[0]), (s) => s.segment);
    return graphemes
      .slice(0, 2)
      .join("")
      .toLocaleUpperCase();
  }

  return `${firstGrapheme(parts[0])}${firstGrapheme(parts[parts.length - 1])}`;
}

export function clamp01(value: number): number {
  if (Number.isNaN(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

export function pointToNormalizedPdf(
  clientX: number,
  clientY: number,
  pageRect: { left: number; top: number; width: number; height: number }
): { normX: number; normY: number } {
  if (pageRect.width <= 0 || pageRect.height <= 0) {
    return { normX: 0, normY: 0 };
  }
  return {
    normX: clamp01((clientX - pageRect.left) / pageRect.width),
    normY: clamp01((clientY - pageRect.top) / pageRect.height),
  };
}

export function normalizedPdfToViewportPoint(
  normX: number,
  normY: number,
  pageWidth: number,
  pageHeight: number
): { x: number; y: number } {
  return {
    x: clamp01(normX) * pageWidth,
    y: clamp01(normY) * pageHeight,
  };
}

export function domRectToNormalizedPdfQuad(
  rect: { left: number; top: number; width: number; height: number },
  pageRect: { left: number; top: number; width: number; height: number }
): NormalizedQuad | null {
  if (pageRect.width <= 0 || pageRect.height <= 0 || rect.width <= 0.5 || rect.height <= 0.5) {
    return null;
  }
  const x = clamp01((rect.left - pageRect.left) / pageRect.width);
  const y = clamp01((rect.top - pageRect.top) / pageRect.height);
  const right = clamp01((rect.left + rect.width - pageRect.left) / pageRect.width);
  const bottom = clamp01((rect.top + rect.height - pageRect.top) / pageRect.height);
  const w = Math.max(0, Number((right - x).toFixed(6)));
  const h = Math.max(0, Number((bottom - y).toFixed(6)));
  if (w <= 0.0005 || h <= 0.0005) return null;
  return {
    x: Number(x.toFixed(6)),
    y: Number(y.toFixed(6)),
    w,
    h,
  };
}

export function normalizedQuadToViewportRect(
  quad: NormalizedQuad,
  pageWidth: number,
  pageHeight: number
): { left: number; top: number; width: number; height: number } {
  return {
    left: quad.x * pageWidth,
    top: quad.y * pageHeight,
    width: quad.w * pageWidth,
    height: quad.h * pageHeight,
  };
}

export function quadsIntersect(a: NormalizedQuad, b: NormalizedQuad): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

export function quadArea(q: NormalizedQuad): number {
  return q.w * q.h;
}

/**
 * Time-sortable UUIDv7 generator (RFC 9562) working in both browser and Node.
 */
export function generateUuidV7(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const now = BigInt(Date.now());
  bytes[0] = Number((now >> 40n) & 0xffn);
  bytes[1] = Number((now >> 32n) & 0xffn);
  bytes[2] = Number((now >> 24n) & 0xffn);
  bytes[3] = Number((now >> 16n) & 0xffn);
  bytes[4] = Number((now >> 8n) & 0xffn);
  bytes[5] = Number(now & 0xffn);
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
