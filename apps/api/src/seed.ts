import crypto from "node:crypto";
import { PDFDocument } from "pdf-lib";
import * as Y from "yjs";
import { CollaborativePdfDoc } from "@pdf-collab/crdt-schema";
import {
  type AppDb,
  documentRevisions,
  documents,
  documentYjsSnapshots,
  eq,
  suggestions,
  users,
} from "@pdf-collab/db";
import { hashPassword } from "./auth.js";
import { ensureDocumentParticipant } from "./privacy-service.js";
import { generateSampleContractPdf } from "./sample-pdf.js";
import type { IObjectStore } from "./storage.js";

export const DEMO_ACCOUNTS = [
  {
    email: "alice@acme.io",
    password: "Password123!",
    fullName: "Alice Johnson",
    role: "OWNER" as const,
    defaultPrivacyMode: "FULL_NAME" as const,
    avatarUrl: "https://api.dicebear.com/9.x/initials/svg?seed=Alice%20Johnson&backgroundColor=2563eb",
  },
  {
    email: "bob@acme.io",
    password: "Password123!",
    fullName: "Bob Smith",
    role: "EDITOR" as const,
    defaultPrivacyMode: "FULL_NAME" as const,
    avatarUrl: "https://api.dicebear.com/9.x/initials/svg?seed=Bob%20Smith&backgroundColor=d97706",
  },
  {
    email: "aaron@acme.io",
    password: "Password123!",
    fullName: "Aaron James",
    role: "COMMENTER" as const,
    defaultPrivacyMode: "INITIALS_ONLY" as const,
    avatarUrl: "https://api.dicebear.com/9.x/initials/svg?seed=Aaron%20James&backgroundColor=059669",
  },
];

export async function seedDemoWorkspace(db: AppDb, objectStore: IObjectStore): Promise<{
  documentId: string;
  revisionId: string;
}> {
  const userIds = new Map<string, string>();

  for (const acc of DEMO_ACCOUNTS) {
    const existing = await db.select().from(users).where(eq(users.email, acc.email)).limit(1);
    if (existing[0]) {
      userIds.set(acc.email, existing[0].id);
    } else {
      const id = crypto.randomUUID();
      await db.insert(users).values({
        id,
        email: acc.email,
        passwordHash: hashPassword(acc.password),
        fullName: acc.fullName,
        avatarUrl: acc.avatarUrl,
        defaultPrivacyMode: acc.defaultPrivacyMode,
      });
      userIds.set(acc.email, id);
    }
  }

  const existingDocs = await db.select().from(documents).limit(1);
  if (existingDocs[0] && existingDocs[0].activeRevisionId) {
    return {
      documentId: existingDocs[0].id,
      revisionId: existingDocs[0].activeRevisionId,
    };
  }

  const pdfBytes = await generateSampleContractPdf();
  const stored = await objectStore.putPdf(pdfBytes);
  const parsedPdf = await PDFDocument.load(pdfBytes);
  const pageDimensions = parsedPdf.getPages().map((p) => {
    const { width, height } = p.getSize();
    return { width, height };
  });

  const ownerId = userIds.get("alice@acme.io")!;
  const documentId = crypto.randomUUID();
  const revisionId = crypto.randomUUID();

  await db.insert(documents).values({
    id: documentId,
    ownerId,
    title: "Master Services & Data Processing Agreement (MSA-2026-041)",
    activeRevisionId: revisionId,
    anonymityPolicy: "STANDARD",
    currentCommitSeq: 0,
  });

  await db.insert(documentRevisions).values({
    id: revisionId,
    documentId,
    revisionNumber: 1,
    sha256Hash: stored.sha256,
    storageKey: stored.storageKey,
    byteSize: stored.byteSize,
    pageCount: parsedPdf.getPageCount(),
    pageDimensions,
    status: "READY",
  });

  const alicePart = await ensureDocumentParticipant(db, {
    documentId,
    userId: ownerId,
    role: "OWNER",
    privacyMode: "FULL_NAME",
  });
  const bobPart = await ensureDocumentParticipant(db, {
    documentId,
    userId: userIds.get("bob@acme.io")!,
    role: "EDITOR",
    privacyMode: "FULL_NAME",
  });
  const aaronPart = await ensureDocumentParticipant(db, {
    documentId,
    userId: userIds.get("aaron@acme.io")!,
    role: "COMMENTER",
    privacyMode: "INITIALS_ONLY",
  });

  // Seed realistic initial CRDT highlights, thread, and a competing suggestion pair
  // so reviewers can immediately observe conflict clustering & privacy projection!
  const crdt = new CollaborativePdfDoc();

  const annId = crdt.addAnnotation({
    type: "HIGHLIGHT",
    authorActorId: aaronPart.actorId,
    color: "#86EFAC",
    anchor: {
      pdfRevisionId: revisionId,
      pageIndex: 0,
      pageRotation: 0,
      quads: [{ x: 0.091, y: 0.562, w: 0.78, h: 0.022 }],
      textPosition: { startChar: 610, endChar: 695 },
      textQuote: {
        exact: "Provider guarantees 99.95% monthly uptime across the Document Control Plane",
        prefix: "2.1 Availability Target. ",
        suffix: " and Real-Time Sync Gateway clusters.",
      },
    },
    createdAt: Date.now() - 120_000,
  });

  const { threadId } = crdt.createThread({
    annotationId: annId,
    authorActorId: aaronPart.actorId,
    initialBody:
      "Can we clarify whether 99.95% SLA covers multi-region WebSocket failover? (Posted in Initials Only mode — peers only see AJ · 2!)",
    createdAt: Date.now() - 115_000,
  });

  crdt.addReply({
    threadId,
    authorActorId: bobPart.actorId,
    body: "Yes — let's specify that Redis/Valkey backplane failover is covered under the same uptime tier.",
    createdAt: Date.now() - 90_000,
  });

  // Competing overlapping suggestions on "$500 USD" (Page 1, Section 1.1)
  const sugA = crdt.createSuggestion({
    authorActorId: alicePart.actorId,
    operation: "REPLACE",
    anchor: {
      pdfRevisionId: revisionId,
      pageIndex: 0,
      pageRotation: 0,
      quads: [{ x: 0.34, y: 0.344, w: 0.105, h: 0.02 }],
      textPosition: { startChar: 295, endChar: 303 },
      textQuote: {
        exact: "$500 USD",
        prefix: "The monthly retainer is ",
        suffix: " per workspace seat",
      },
    },
    originalText: "$500 USD",
    proposedText: "$650 USD",
    rationale: "Updated to reflect Q4 Enterprise Sync Gateway pricing.",
    createdAt: Date.now() - 60_000,
  });

  const sugB = crdt.createSuggestion({
    authorActorId: bobPart.actorId,
    operation: "REPLACE",
    anchor: {
      pdfRevisionId: revisionId,
      pageIndex: 0,
      pageRotation: 0,
      quads: [{ x: 0.34, y: 0.344, w: 0.24, h: 0.02 }],
      textPosition: { startChar: 295, endChar: 322 },
      textQuote: {
        exact: "$500 USD per workspace seat",
        prefix: "The monthly retainer is ",
        suffix: ", invoiced net-30",
      },
    },
    originalText: "$500 USD per workspace seat",
    proposedText: "$5,400 USD annually (up to 15 seats)",
    rationale: "Customer prefers annual flat-tier seat bundle instead of per-seat billing.",
    createdAt: Date.now() - 45_000,
  });

  const snapBytes = Buffer.from(Y.encodeStateAsUpdate(crdt.doc));
  await db.insert(documentYjsSnapshots).values({
    id: crypto.randomUUID(),
    documentId,
    version: 1,
    stateBlob: snapBytes,
  });

  for (const s of crdt.getSnapshot().suggestions) {
    await db.insert(suggestions).values({
      id: s.id,
      documentId,
      revisionId,
      annotationId: s.annotationId,
      threadId: s.threadId,
      authorActorId: s.authorActorId,
      pageIndex: s.anchor.pageIndex,
      startChar: s.anchor.textPosition.startChar,
      endChar: s.anchor.textPosition.endChar,
      quadsJson: s.anchor.quads,
      operation: s.operation,
      originalText: s.originalText,
      proposedText: s.proposedText,
      status: "PENDING",
      supersededById: null,
      commitSeq: null,
      version: 1,
    });
  }

  void sugA;
  void sugB;

  return { documentId, revisionId };
}
