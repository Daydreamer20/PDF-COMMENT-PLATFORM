import { SpanStatusCode, trace } from "@opentelemetry/api";
import { PDFArray, PDFDocument, PDFName, PDFNumber, PDFString, rgb, StandardFonts } from "pdf-lib";

const exportTracer = trace.getTracer("foliosync.export");
import * as Y from "yjs";
import { CollaborativePdfDoc } from "@pdf-collab/crdt-schema";
import {
  type AppDb,
  asc,
  desc,
  documentRevisions,
  documents,
  documentYjsSnapshots,
  documentYjsUpdates,
  eq,
} from "@pdf-collab/db";
import { getEvaluatorAreaMeta } from "@pdf-collab/shared-types";
import type { IObjectStore } from "./storage.js";
import { getProjectedDirectoryForDocument } from "./privacy-service.js";

function hexToRgbTuple(hex: string): [number, number, number] {
  const clean = hex.replace("#", "");
  if (clean.length !== 6) return [0.99, 0.88, 0.28];
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  return [r, g, b];
}

async function loadLiveCrdtSnapshot(db: AppDb, documentId: string) {
  const crdt = new CollaborativePdfDoc();

  const snaps = await db
    .select()
    .from(documentYjsSnapshots)
    .where(eq(documentYjsSnapshots.documentId, documentId))
    .orderBy(desc(documentYjsSnapshots.version))
    .limit(1);
  if (snaps[0]?.stateBlob) {
    Y.applyUpdate(crdt.doc, new Uint8Array(snaps[0].stateBlob));
  }

  const updates = await db
    .select()
    .from(documentYjsUpdates)
    .where(eq(documentYjsUpdates.documentId, documentId))
    .orderBy(asc(documentYjsUpdates.seq));
  for (const row of updates) {
    Y.applyUpdate(crdt.doc, new Uint8Array(row.updateBlob));
  }

  return crdt.getSnapshot();
}

/**
 * Exports either:
 * - "annotated": embeds ISO 32000-2 /Highlight & /Text PDF annotations with
 *   privacy-projected author names (/T) compatible with Adobe Acrobat & Preview.
 * - "flattened": renders accepted content suggestions cleanly onto the PDF pages
 *   (masking replaced/deleted bounding boxes and drawing replacement text).
 */
export async function exportCollaborativePdf(
  db: AppDb,
  objectStore: IObjectStore,
  documentId: string,
  mode: "annotated" | "flattened"
): Promise<{ bytes: Buffer; filename: string }> {
  return exportTracer.startActiveSpan(
    "pdf.export",
    {
      attributes: {
        "document.id": documentId,
        "export.mode": mode,
      },
    },
    async (span) => {
      try {
        const [docRow] = await db
    .select()
    .from(documents)
    .where(eq(documents.id, documentId))
    .limit(1);
  if (!docRow || !docRow.activeRevisionId) {
    throw new Error("Document or active PDF revision not found");
  }

  const [revRow] = await db
    .select()
    .from(documentRevisions)
    .where(eq(documentRevisions.id, docRow.activeRevisionId))
    .limit(1);
  if (!revRow) throw new Error("Revision binary missing");

  const baseBytes = await objectStore.getBytes(revRow.storageKey);
  const pdf = await PDFDocument.load(baseBytes);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const pages = pdf.getPages();

  const crdtState = await loadLiveCrdtSnapshot(db, documentId);
  const { profiles } = await getProjectedDirectoryForDocument(db, documentId);
  const profileMap = new Map(profiles.map((p) => [p.actorId, p]));

  const threadsByAnnotation = new Map(crdtState.threads.map((t) => [t.annotationId, t]));

  if (mode === "annotated") {
    for (const ann of crdtState.annotations) {
      if (ann.deletedAt !== null) continue;
      const page = pages[ann.anchor.pageIndex];
      if (!page) continue;

      const { width, height } = page.getSize();
      const authorProfile = profileMap.get(ann.authorActorId);
      const authorArea = getEvaluatorAreaMeta(authorProfile?.evaluatorArea);
      const authorLabel = authorArea
        ? `${authorProfile?.displayName ?? "Reviewer"} [${authorArea.fullLabel}]`
        : (authorProfile?.displayName ?? "Reviewer");
      const [r, g, b] = hexToRgbTuple(ann.color);

      const thread = threadsByAnnotation.get(ann.id);
      const commentSummary = thread
        ? thread.messages
            .filter((m) => m.deletedAt === null)
            .map((m) => {
              const p = profileMap.get(m.authorActorId);
              const area = getEvaluatorAreaMeta(p?.evaluatorArea);
              const who = area
                ? `${p?.displayName ?? "Reviewer"} [${area.shortLabel}: ${area.name}]`
                : (p?.displayName ?? "Reviewer");
              return `${who}: ${m.body}`;
            })
            .join("\n")
        : ann.anchor.textQuote.exact;

      // Convert normalized top-left quads into PDF bottom-left Rect & QuadPoints
      let minX = width;
      let minY = height;
      let maxX = 0;
      let maxY = 0;
      const quadNums: PDFNumber[] = [];

      for (const q of ann.anchor.quads) {
        const x1 = q.x * width;
        const x2 = (q.x + q.w) * width;
        const yTop = height - q.y * height;
        const yBot = height - (q.y + q.h) * height;
        minX = Math.min(minX, x1);
        maxX = Math.max(maxX, x2);
        minY = Math.min(minY, yBot);
        maxY = Math.max(maxY, yTop);

        // ISO 32000-2 QuadPoints order: UL, UR, LL, LR
        quadNums.push(
          PDFNumber.of(x1),
          PDFNumber.of(yTop),
          PDFNumber.of(x2),
          PDFNumber.of(yTop),
          PDFNumber.of(x1),
          PDFNumber.of(yBot),
          PDFNumber.of(x2),
          PDFNumber.of(yBot)
        );
      }

      const annotDict = pdf.context.obj({
        Type: PDFName.of("Annot"),
        Subtype: PDFName.of(ann.type === "AREA_NOTE" ? "Text" : "Highlight"),
        Rect: [minX, minY, maxX, maxY],
        QuadPoints: PDFArray.withContext(pdf.context),
        C: [r, g, b],
        CA: 0.45,
        T: PDFString.of(authorLabel),
        Contents: PDFString.of(commentSummary || "Highlighted text"),
        F: 4, // Print flag
      });

      const qpArray = annotDict.get(PDFName.of("QuadPoints")) as PDFArray;
      for (const n of quadNums) qpArray.push(n);

      const annotRef = pdf.context.register(annotDict);
      let existingAnnots = page.node.lookupMaybe(PDFName.of("Annots"), PDFArray);
      if (!existingAnnots) {
        existingAnnots = pdf.context.obj([]);
        page.node.set(PDFName.of("Annots"), existingAnnots);
      }
      existingAnnots.push(annotRef);
    }
  } else {
    // Flattened mode: apply ACCEPTED content suggestions cleanly onto page graphics
    const accepted = crdtState.suggestions
      .filter((s) => s.status === "ACCEPTED")
      .sort((a, b) => (a.commitSeq ?? 0) - (b.commitSeq ?? 0));

    for (const sug of accepted) {
      const page = pages[sug.anchor.pageIndex];
      if (!page || sug.anchor.quads.length === 0) continue;
      const { width, height } = page.getSize();

      // Mask original bounding quads with white page background
      for (const q of sug.anchor.quads) {
        const x = q.x * width;
        const yBot = height - (q.y + q.h) * height;
        page.drawRectangle({
          x: x - 1,
          y: yBot - 1,
          width: q.w * width + 2,
          height: q.h * height + 2,
          color: rgb(1, 1, 1),
        });
      }

      if (sug.operation !== "DELETE" && sug.proposedText.trim()) {
        const first = sug.anchor.quads[0];
        const x = first.x * width;
        const boxH = Math.max(8, first.h * height);
        const yBaseline = height - (first.y + first.h) * height + boxH * 0.22;
        const fontSize = Math.max(8, Math.min(11, boxH * 0.78));
        page.drawText(sug.proposedText, {
          x,
          y: yBaseline,
          size: fontSize,
          font,
          color: rgb(0.06, 0.24, 0.14),
        });
      }
    }
  }

        const outBytes = Buffer.from(await pdf.save());
        const safeTitle = docRow.title.replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, 60);
        span.setAttribute("export.byte_size", outBytes.byteLength);
        span.setAttribute("export.page_count", pages.length);
        return {
          bytes: outBytes,
          filename: `${safeTitle}_${mode}.pdf`,
        };
      } catch (err) {
        span.recordException(err as Error);
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: err instanceof Error ? err.message : "PDF export failed",
        });
        throw err;
      } finally {
        span.end();
      }
    }
  );
}
