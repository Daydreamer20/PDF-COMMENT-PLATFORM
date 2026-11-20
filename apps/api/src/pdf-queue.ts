import { PDFDict, PDFDocument, PDFName } from "pdf-lib";
import { createRailwaySafeRedis } from "@pdf-collab/sync-gateway";

export const PDF_INGEST_QUEUE_KEY = "foliosync:pdf:ingest";

export interface PdfIngestJob {
  documentId: string;
  revisionId: string;
  storageKey: string;
  sha256Hash: string;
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
 * sanitization (pikepdf), Fast Web View linearization (qpdf), and text indexing (PyMuPDF)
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
