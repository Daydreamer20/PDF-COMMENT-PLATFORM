import { quadArea, quadsIntersect, type NormalizedQuad } from "@pdf-collab/shared-types";
import type { AnnotationSnapshot, SuggestionSnapshot } from "./doc.js";

export interface SuggestionConflictCluster {
  clusterId: string;
  pageIndex: number;
  startChar: number;
  endChar: number;
  suggestions: SuggestionSnapshot[];
  isConflicting: boolean;
}

/**
 * Checks whether two suggestions overlap either by text character interval
 * OR by normalized spatial bounding quads on the same page.
 */
export function suggestionsOverlap(a: SuggestionSnapshot, b: SuggestionSnapshot): boolean {
  if (a.anchor.pageIndex !== b.anchor.pageIndex) return false;

  const aStart = a.anchor.textPosition.startChar;
  const aEnd = a.anchor.textPosition.endChar;
  const bStart = b.anchor.textPosition.startChar;
  const bEnd = b.anchor.textPosition.endChar;

  // Character span overlap (handles INSERT point inside a range as well)
  if (aEnd > aStart && bEnd > bStart) {
    if (aStart < bEnd && bStart < aEnd) return true;
  } else if (aStart === aEnd && bEnd > bStart) {
    if (aStart >= bStart && aStart <= bEnd) return true;
  } else if (bStart === bEnd && aEnd > aStart) {
    if (bStart >= aStart && bStart <= aEnd) return true;
  }

  // Fallback spatial bounding-box intersection
  for (const qa of a.anchor.quads) {
    for (const qb of b.anchor.quads) {
      if (quadsIntersect(qa, qb)) return true;
    }
  }
  return false;
}

/**
 * Sweep-line + Union-Find interval clustering engine that groups competing
 * PENDING suggestions per page into deterministic conflict clusters.
 */
export function buildSuggestionConflictClusters(
  suggestions: SuggestionSnapshot[]
): SuggestionConflictCluster[] {
  const pending = suggestions.filter((s) => s.status === "PENDING");
  if (pending.length === 0) return [];

  const byPage = new Map<number, SuggestionSnapshot[]>();
  for (const s of pending) {
    const list = byPage.get(s.anchor.pageIndex) ?? [];
    list.push(s);
    byPage.set(s.anchor.pageIndex, list);
  }

  const clusters: SuggestionConflictCluster[] = [];

  for (const [pageIndex, list] of byPage.entries()) {
    list.sort(
      (a, b) =>
        a.anchor.textPosition.startChar - b.anchor.textPosition.startChar ||
        a.createdAt - b.createdAt ||
        a.id.localeCompare(b.id)
    );

    // Union-Find to capture transitive overlaps (A overlaps B, B overlaps C)
    const parent = list.map((_, i) => i);
    const find = (i: number): number => {
      while (parent[i] !== i) {
        parent[i] = parent[parent[i]];
        i = parent[i];
      }
      return i;
    };
    const union = (i: number, j: number) => {
      const ri = find(i);
      const rj = find(j);
      if (ri !== rj) parent[rj] = ri;
    };

    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        if (suggestionsOverlap(list[i], list[j])) {
          union(i, j);
        }
      }
    }

    const groups = new Map<number, SuggestionSnapshot[]>();
    for (let i = 0; i < list.length; i++) {
      const root = find(i);
      const g = groups.get(root) ?? [];
      g.push(list[i]);
      groups.set(root, g);
    }

    for (const group of groups.values()) {
      const startChar = Math.min(...group.map((s) => s.anchor.textPosition.startChar));
      const endChar = Math.max(...group.map((s) => s.anchor.textPosition.endChar));
      clusters.push({
        clusterId: `cluster-${pageIndex}-${group[0].id}`,
        pageIndex,
        startChar,
        endChar,
        suggestions: group,
        isConflicting: group.length > 1,
      });
    }
  }

  clusters.sort((a, b) => a.pageIndex - b.pageIndex || a.startChar - b.startChar);
  return clusters;
}

/**
 * Deterministic hit-testing for overlapping annotations on a PDF page.
 * Returns all matching non-deleted annotations ordered by total quad area
 * (smallest / most specific highlight first), then oldest createdAt.
 */
export function hitTestAnnotationsAtPoint(
  annotations: AnnotationSnapshot[],
  pageIndex: number,
  normX: number,
  normY: number
): AnnotationSnapshot[] {
  const hits: Array<{ ann: AnnotationSnapshot; area: number }> = [];

  for (const ann of annotations) {
    if (ann.deletedAt !== null) continue;
    if (ann.anchor.pageIndex !== pageIndex) continue;

    const matched = ann.anchor.quads.some(
      (q: NormalizedQuad) =>
        normX >= q.x && normX <= q.x + q.w && normY >= q.y && normY <= q.y + q.h
    );
    if (matched) {
      const totalArea = ann.anchor.quads.reduce((sum, q) => sum + quadArea(q), 0);
      hits.push({ ann, area: totalArea });
    }
  }

  hits.sort((a, b) => a.area - b.area || a.ann.createdAt - b.ann.createdAt);
  return hits.map((h) => h.ann);
}
