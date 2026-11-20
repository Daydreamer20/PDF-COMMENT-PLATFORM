import crypto from "node:crypto";
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream } from "pdf-lib";
import { createRailwaySafeRedis } from "@pdf-collab/sync-gateway";

export const PDF_INGEST_QUEUE_KEY = "foliosync:pdf:ingest";

export interface PdfIngestJob {
  documentId: string;
  revisionId: string;
  storageKey: string;
  sha256Hash: string;
  previousRevisionId?: string | null;
  explicitChangedPages?: number[] | null;
  enqueuedAt: number;
}

export interface IPdfIngestQueue {
  readonly enabled: boolean;
  enqueue(job: PdfIngestJob): Promise<void>;
  close(): Promise<void>;
}

export class NoopPdfIngestQueue implements IPdfIngestQueue {
  readonly enabled = false;
  async enqueue(): Promise<void> {}
  async close(): Promise<void> {}
}

/**
 * Enqueues untrusted uploaded PDFs onto Railway Managed Redis for out-of-process
 * sanitization (pikepdf), Fast Web View linearization (qpdf), and text/visual diff indexing (PyMuPDF)
 * inside the isolated `pdf-worker` container.
 */
export class RedisPdfIngestQueue implements IPdfIngestQueue {
  readonly enabled = true;
  private readonly redis: ReturnType<typeof createRailwaySafeRedis>;

  constructor(redisUrl: string) {
    this.redis = createRailwaySafeRedis(redisUrl);
  }

  async enqueue(job: PdfIngestJob): Promise<void> {
    await this.redis.lpush(PDF_INGEST_QUEUE_KEY, JSON.stringify(job));
  }

  async close(): Promise<void> {
    await this.redis.quit();
  }
}

/**
 * Parses a human-entered 1-based page specification like "12", "12-15", or "3, 12-14, 20"
 * into an ordered, deduplicated list of 0-based page indices within [0, maxPages - 1].
 */
export function parsePageRangeSpec(spec: string, maxPages: number): number[] {
  const cleaned = spec.trim();
  if (!cleaned) {
    throw new Error("Specify at least one page number (e.g., 12 or 12-15).");
  }
  const indices: number[] = [];
  const seen = new Set<number>();

  for (const rawPart of cleaned.split(",")) {
    const part = rawPart.trim();
    if (!part) continue;
    const rangeMatch = /^(\d+)\s*-\s*(\d+)$/.exec(part);
    if (rangeMatch) {
      const start = parseInt(rangeMatch[1]!, 10);
      const end = parseInt(rangeMatch[2]!, 10);
      if (start < 1 || end < start || end > maxPages) {
        throw new Error(`Invalid page range "${part}". Valid pages are 1 to ${maxPages}.`);
      }
      for (let p = start; p <= end; p++) {
        const idx = p - 1;
        if (!seen.has(idx)) {
          seen.add(idx);
          indices.push(idx);
        }
      }
      continue;
    }

    const singleMatch = /^(\d+)$/.exec(part);
    if (!singleMatch) {
      throw new Error(`Invalid page token "${part}". Use numbers or ranges like "12" or "12-15".`);
    }
    const pageNum = parseInt(singleMatch[1]!, 10);
    if (pageNum < 1 || pageNum > maxPages) {
      throw new Error(`Page ${pageNum} is out of bounds (1 to ${maxPages}).`);
    }
    const idx = pageNum - 1;
    if (!seen.has(idx)) {
      seen.add(idx);
      indices.push(idx);
    }
  }

  if (indices.length === 0) {
    throw new Error("No valid page numbers provided.");
  }
  return indices;
}

/**
 * Computes deterministic per-page hashes in-process (for inline/test mode without pdf-worker)
 * from each page's normalized dimensions and content stream bytes.
 */
export function computeInlinePdfPageHashes(pdf: PDFDocument): string[] {
  return pdf.getPages().map((page) => {
    const h = crypto.createHash("sha256");
    const { width, height } = page.getSize();
    h.update(`${Math.round(width)}x${Math.round(height)}:${page.getRotation().angle}:`);

    const contents = page.node.get(PDFName.of("Contents"));
    const feedStream = (obj: unknown) => {
      if (obj instanceof PDFRawStream) {
        h.update(obj.contents);
      } else if (obj instanceof PDFArray) {
        for (let i = 0; i < obj.size(); i++) {
          const item = pdf.context.lookup(obj.get(i));
          if (item instanceof PDFRawStream) h.update(item.contents);
        }
      }
    };
    if (contents) {
      feedStream(pdf.context.lookup(contents));
    }
    return h.digest("hex");
  });
}

export function diffPageHashes(prevHashes: string[], nextHashes: string[]): number[] {
  const changed: number[] = [];
  for (let i = 0; i < nextHashes.length; i++) {
    if (i >= prevHashes.length || prevHashes[i] !== nextHashes[i]) {
      changed.push(i);
    }
  }
  return changed;
}

/**
 * Strips dangerous embedded PDF JavaScript and auto-trigger actions (/OpenAction,
 * /AA, /Names -> /JavaScript) when processing uploads synchronously in compact mode.
 */
export function stripDangerousPdfActions(pdf: PDFDocument): boolean {
  let stripped = false;
  const catalog = pdf.catalog;

  if (catalog.has(PDFName.of("OpenAction"))) {
    catalog.delete(PDFName.of("OpenAction"));
    stripped = true;
  }
  if (catalog.has(PDFName.of("AA"))) {
    catalog.delete(PDFName.of("AA"));
    stripped = true;
  }
  const names = catalog.lookupMaybe(PDFName.of("Names"), PDFDict);
  if (names && names.has(PDFName.of("JavaScript"))) {
    names.delete(PDFName.of("JavaScript"));
    stripped = true;
  }

  for (const page of pdf.getPages()) {
    if (page.node.has(PDFName.of("AA"))) {
      page.node.delete(PDFName.of("AA"));
      stripped = true;
    }
  }

  return stripped;
}
