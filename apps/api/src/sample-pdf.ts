import { PDFDocument, rgb, StandardFonts } from "pdf-lib";

/**
 * Generates a realistic 3-page contract & technical specification PDF with
 * rich selectable text for immediate collaborative review, highlighting,
 * commenting, and competing content change suggestion testing.
 */
export async function generateSampleContractPdf(): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  pdf.setTitle("Master Services & Data Processing Agreement (Review Draft)");
  pdf.setAuthor("Collaborative PDF Platform");
  pdf.setCreator("pdf-collab-platform");

  const fontRegular = await pdf.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const fontMono = await pdf.embedFont(StandardFonts.Courier);

  const pageWidth = 612; // US Letter
  const pageHeight = 792;
  const margin = 56;
  const maxWidth = pageWidth - margin * 2;

  const drawHeader = (page: ReturnType<typeof pdf.addPage>, pageNum: number, total: number) => {
    page.drawRectangle({
      x: 0,
      y: pageHeight - 48,
      width: pageWidth,
      height: 48,
      color: rgb(0.965, 0.972, 0.985),
    });
    page.drawText("CONFIDENTIAL REVIEW DRAFT  |  MSA-2026-041", {
      x: margin,
      y: pageHeight - 30,
      size: 9,
      font: fontBold,
      color: rgb(0.28, 0.34, 0.43),
    });
    page.drawText(`Page ${pageNum} of ${total}`, {
      x: pageWidth - margin - 54,
      y: pageHeight - 30,
      size: 9,
      font: fontRegular,
      color: rgb(0.42, 0.47, 0.54),
    });
    page.drawLine({
      start: { x: 0, y: pageHeight - 48 },
      end: { x: pageWidth, y: pageHeight - 48 },
      thickness: 0.75,
      color: rgb(0.86, 0.89, 0.93),
    });
  };

  const drawWrappedText = (
    page: ReturnType<typeof pdf.addPage>,
    text: string,
    startY: number,
    options: { size?: number; font?: typeof fontRegular; color?: ReturnType<typeof rgb>; lineGap?: number } = {}
  ): number => {
    const size = options.size ?? 10.5;
    const font = options.font ?? fontRegular;
    const color = options.color ?? rgb(0.15, 0.19, 0.25);
    const lineGap = options.lineGap ?? 5.5;
    const words = text.split(" ");
    let line = "";
    let y = startY;

    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, size) > maxWidth && line) {
        page.drawText(line, { x: margin, y, size, font, color });
        y -= size + lineGap;
        line = word;
      } else {
        line = candidate;
      }
    }
    if (line) {
      page.drawText(line, { x: margin, y, size, font, color });
      y -= size + lineGap;
    }
    return y;
  };

  // ==================== PAGE 1 ====================
  const p1 = pdf.addPage([pageWidth, pageHeight]);
  drawHeader(p1, 1, 3);

  let y = pageHeight - 92;
  p1.drawText("MASTER SERVICES & DATA PROCESSING AGREEMENT", {
    x: margin,
    y,
    size: 16,
    font: fontBold,
    color: rgb(0.08, 0.12, 0.2),
  });
  y -= 20;
  p1.drawText("Collaborative Redline Edition — Effective November 19, 2026", {
    x: margin,
    y,
    size: 10,
    font: fontRegular,
    color: rgb(0.38, 0.44, 0.52),
  });
  y -= 28;

  y = drawWrappedText(
    p1,
    "This Master Services Agreement (the Agreement) is entered into between Northstar Cloud Systems Inc. (Provider) and Meridian Legal Partners LLP (Customer). Reviewers may highlight clauses, post inline threads, and propose competing redline changes directly on this document in real time.",
    y
  );
  y -= 14;

  p1.drawText("1. Commercial Terms & Retainer Schedule", {
    x: margin,
    y,
    size: 12.5,
    font: fontBold,
    color: rgb(0.1, 0.17, 0.29),
  });
  y -= 20;

  y = drawWrappedText(
    p1,
    "1.1 Platform Retainer. The monthly retainer is $500 USD per workspace seat, invoiced net-30 from the start of each calendar quarter. Overages beyond 500 concurrent real-time document sessions will be billed at $0.12 per peak session-hour unless superseded by an Enterprise Amendment.",
    y
  );
  y -= 10;

  y = drawWrappedText(
    p1,
    "1.2 Renewal Notice. This Agreement automatically renews for successive twelve-month terms unless either party delivers written non-renewal notice at least sixty (60) calendar days prior to the end of the current subscription term.",
    y
  );
  y -= 14;

  p1.drawText("2. Service Level Agreement & Sync Latency", {
    x: margin,
    y,
    size: 12.5,
    font: fontBold,
    color: rgb(0.1, 0.17, 0.29),
  });
  y -= 20;

  y = drawWrappedText(
    p1,
    "2.1 Availability Target. Provider guarantees 99.95% monthly uptime across the Document Control Plane and Real-Time Sync Gateway clusters. Scheduled maintenance windows shall occur outside North American and European business hours with at least 72 hours advance notice.",
    y
  );
  y -= 10;

  y = drawWrappedText(
    p1,
    "2.2 Real-Time Convergence Guarantee. All collaborative highlights, threaded comments, and content change suggestions shall propagate to active peers within 150 milliseconds at p95 within the same region and converge deterministically upon offline reconnection.",
    y
  );
  y -= 14;

  p1.drawText("3. Identity, Privacy & Anonymous Review Mode", {
    x: margin,
    y,
    size: 12.5,
    font: fontBold,
    color: rgb(0.1, 0.17, 0.29),
  });
  y -= 20;

  y = drawWrappedText(
    p1,
    "3.1 Zero-Leakage Initials Mode. When a participant enables Initials Only mode during live collaboration, the platform shall project only the participant's initials and an opaque document-scoped actor identifier to other collaborators. Full legal names, email addresses, and profile photographs must never be transmitted in WebSocket frames or persisted inside CRDT binary logs.",
    y
  );

  // ==================== PAGE 2 ====================
  const p2 = pdf.addPage([pageWidth, pageHeight]);
  drawHeader(p2, 2, 3);
  y = pageHeight - 92;

  p2.drawText("4. Concurrency, Auditability & Data Governance", {
    x: margin,
    y,
    size: 12.5,
    font: fontBold,
    color: rgb(0.1, 0.17, 0.29),
  });
  y -= 20;

  y = drawWrappedText(
    p2,
    "4.1 Competing Redline Proposals. Where two or more reviewers submit overlapping content change suggestions on the same contractual span, the platform shall group competing proposals into a visual Conflict Cluster rather than automatically merging incompatible text fragments.",
    y
  );
  y -= 10;

  y = drawWrappedText(
    p2,
    "4.2 Atomic Acceptance & Supersession. Acceptance of any proposal by an authorized Editor shall execute inside a serializable transaction. Overlapping pending proposals shall transition immediately to CONFLICT_SUPERSEDED with a one-click Rebase workflow preserving author attribution and audit history.",
    y
  );
  y -= 14;

  p2.drawText("5. Security Controls & Untrusted Document Isolation", {
    x: margin,
    y,
    size: 12.5,
    font: fontBold,
    color: rgb(0.1, 0.17, 0.29),
  });
  y -= 20;

  y = drawWrappedText(
    p2,
    "5.1 Sandboxed Ingestion. All uploaded PDF binaries shall be scanned for malware, stripped of active JavaScript execution triggers, linearized for HTTP 206 byte-range streaming, and stored immutably using SHA-256 content addressing.",
    y
  );
  y -= 10;

  y = drawWrappedText(
    p2,
    "5.2 Liability Cap. Except for breaches of Section 3 (Privacy) or willful misconduct, either party's aggregate liability under this Agreement shall not exceed the total fees paid by Customer during the twelve (12) months preceding the claim.",
    y
  );
  y -= 18;

  // Structured Summary Box
  p2.drawRectangle({
    x: margin,
    y: y - 110,
    width: maxWidth,
    height: 112,
    color: rgb(0.97, 0.98, 0.995),
    borderColor: rgb(0.78, 0.84, 0.92),
    borderWidth: 1,
  });
  p2.drawText("APPENDIX A: TECHNICAL SLOS & RETENTION POLICY", {
    x: margin + 14,
    y: y - 22,
    size: 9.5,
    font: fontBold,
    color: rgb(0.15, 0.25, 0.45),
  });
  const specs = [
    "Cursor Broadcast Cadence : 20-30 Hz throttled, 60fps rAF client interpolation",
    "Sync Protocol            : Yjs CRDT v1/v2 over WSS + PostgreSQL WAL snapshots",
    "Audit Log Retention      : 7 years immutable append-only compliance trail",
    "Export Compatibility     : ISO 32000-2 /Highlight & /Text + Flattened Revision",
  ];
  let sy = y - 42;
  for (const row of specs) {
    p2.drawText(row, {
      x: margin + 14,
      y: sy,
      size: 8.8,
      font: fontMono,
      color: rgb(0.2, 0.26, 0.34),
    });
    sy -= 17;
  }

  // ==================== PAGE 3 ====================
  const p3 = pdf.addPage([pageWidth, pageHeight]);
  drawHeader(p3, 3, 3);
  y = pageHeight - 92;

  p3.drawText("6. Governing Law & Execution Signatures", {
    x: margin,
    y,
    size: 12.5,
    font: fontBold,
    color: rgb(0.1, 0.17, 0.29),
  });
  y -= 20;

  y = drawWrappedText(
    p3,
    "6.1 Governing Law. This Agreement shall be governed by and construed in accordance with the laws of the State of Delaware, without regard to conflict-of-law principles. Any dispute not resolved through executive escalation within thirty (30) days shall be submitted to binding arbitration.",
    y
  );
  y -= 10;

  y = drawWrappedText(
    p3,
    "6.2 Electronic Counterparts. This Agreement may be reviewed, redlined, exported, and executed in electronic counterparts, each of which shall be deemed an original instrument.",
    y
  );
  y -= 42;

  // Signature Blocks
  const colW = (maxWidth - 28) / 2;
  const drawSigBox = (x: number, title: string, signer: string, role: string) => {
    p3.drawRectangle({
      x,
      y: y - 120,
      width: colW,
      height: 120,
      borderColor: rgb(0.82, 0.85, 0.9),
      borderWidth: 1,
      color: rgb(0.99, 0.992, 0.998),
    });
    p3.drawText(title, { x: x + 14, y: y - 22, size: 10, font: fontBold, color: rgb(0.1, 0.15, 0.24) });
    p3.drawLine({
      start: { x: x + 14, y: y - 64 },
      end: { x: x + colW - 14, y: y - 64 },
      thickness: 0.75,
      color: rgb(0.65, 0.7, 0.78),
    });
    p3.drawText(`Authorized Signatory: ${signer}`, {
      x: x + 14,
      y: y - 82,
      size: 9,
      font: fontRegular,
      color: rgb(0.28, 0.34, 0.42),
    });
    p3.drawText(`Title: ${role}`, {
      x: x + 14,
      y: y - 98,
      size: 9,
      font: fontRegular,
      color: rgb(0.42, 0.47, 0.55),
    });
  };

  drawSigBox(margin, "NORTHSTAR CLOUD SYSTEMS INC.", "Alice Johnson", "VP of Legal & Platform Operations");
  drawSigBox(margin + colW + 28, "MERIDIAN LEGAL PARTNERS LLP", "Bob Smith", "Managing Counsel");

  const bytes = await pdf.save();
  return Buffer.from(bytes);
}
