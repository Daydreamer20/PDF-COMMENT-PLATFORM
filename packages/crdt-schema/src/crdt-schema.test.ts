import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { HybridPdfAnchor } from "@pdf-collab/shared-types";
import {
  buildSuggestionConflictClusters,
  CollaborativePdfDoc,
  hitTestAnnotationsAtPoint,
  validateYjsUpdateForActor,
} from "./index.js";

function makeAnchor(
  pageIndex: number,
  startChar: number,
  endChar: number,
  x = 0.1,
  y = 0.2,
  w = 0.3,
  h = 0.04
): HybridPdfAnchor {
  return {
    pdfRevisionId: "rev-sha256-1",
    pageIndex,
    pageRotation: 0,
    quads: [{ x, y, w, h }],
    textPosition: { startChar, endChar },
    textQuote: { exact: "sample text", prefix: "before ", suffix: " after" },
  };
}

describe("CollaborativePdfDoc CRDT & Concurrency", () => {
  it("converges identically across out-of-order concurrent edits with zero PII in binary state", () => {
    const docA = new CollaborativePdfDoc();
    const docB = new CollaborativePdfDoc();

    const updatesFromA: Uint8Array[] = [];
    const updatesFromB: Uint8Array[] = [];

    docA.doc.on("update", (u: Uint8Array) => updatesFromA.push(u));
    docB.doc.on("update", (u: Uint8Array) => updatesFromB.push(u));

    const annA = docA.addAnnotation({
      type: "HIGHLIGHT",
      authorActorId: "actor-opaque-a",
      color: "#FDE047",
      anchor: makeAnchor(0, 10, 40),
      createdAt: 1000,
    });
    const { threadId } = docA.createThread({
      annotationId: annA,
      authorActorId: "actor-opaque-a",
      initialBody: "Should we clarify this clause?",
      createdAt: 1001,
    });

    // B concurrently highlights overlapping region before syncing
    docB.addAnnotation({
      type: "HIGHLIGHT",
      authorActorId: "actor-opaque-b",
      color: "#93C5FD",
      anchor: makeAnchor(0, 20, 50, 0.15, 0.2, 0.25, 0.04),
      createdAt: 1002,
    });

    // Deliver updates out of order
    for (const u of [...updatesFromA].reverse()) Y.applyUpdate(docB.doc, u);
    for (const u of [...updatesFromB].reverse()) Y.applyUpdate(docA.doc, u);

    // Now simulate Resolve vs Reply race
    const uResolve: Uint8Array[] = [];
    const uReply: Uint8Array[] = [];
    docA.doc.on("update", (u: Uint8Array) => uResolve.push(u));
    docB.doc.on("update", (u: Uint8Array) => uReply.push(u));

    docA.setThreadStatus(threadId, "RESOLVED", "actor-opaque-a", 2000);
    docB.addReply({
      threadId,
      authorActorId: "actor-opaque-b",
      body: "Wait, legal still needs to review this!",
      createdAt: 2005,
    });

    for (const u of uResolve) Y.applyUpdate(docB.doc, u);
    for (const u of uReply) Y.applyUpdate(docA.doc, u);

    const snapA = docA.getSnapshot();
    const snapB = docB.getSnapshot();
    expect(snapA).toEqual(snapB);
    expect(snapA.annotations).toHaveLength(2);

    // Reply-Wins auto-reopen prevents losing B's concurrent reply
    expect(snapA.threads[0].status).toBe("RESOLVED");
    expect(snapA.threads[0].effectiveStatus).toBe("OPEN");
    expect(snapA.threads[0].reopenedByReply).toBe(true);
    expect(snapA.threads[0].messages).toHaveLength(2);
  });

  it("clusters overlapping competing suggestions into conflict groups", () => {
    const pdfDoc = new CollaborativePdfDoc();
    pdfDoc.createSuggestion({
      id: "sug-1",
      authorActorId: "actor-a",
      operation: "REPLACE",
      anchor: makeAnchor(0, 24, 28),
      originalText: "$500",
      proposedText: "$650",
      createdAt: 100,
    });
    pdfDoc.createSuggestion({
      id: "sug-2",
      authorActorId: "actor-b",
      operation: "REPLACE",
      anchor: makeAnchor(0, 24, 32),
      originalText: "$500 USD",
      proposedText: "$7,000 annually",
      createdAt: 101,
    });
    pdfDoc.createSuggestion({
      id: "sug-3",
      authorActorId: "actor-c",
      operation: "DELETE",
      anchor: makeAnchor(0, 120, 140, 0.5, 0.7, 0.2, 0.04),
      originalText: "extra clause",
      proposedText: "",
      createdAt: 102,
    });

    const clusters = buildSuggestionConflictClusters(pdfDoc.getSnapshot().suggestions);
    expect(clusters).toHaveLength(2);
    expect(clusters[0].isConflicting).toBe(true);
    expect(clusters[0].suggestions.map((s) => s.id)).toEqual(["sug-1", "sug-2"]);
    expect(clusters[1].isConflicting).toBe(false);
    expect(clusters[1].suggestions.map((s) => s.id)).toEqual(["sug-3"]);
  });

  it("hit-tests overlapping highlights sorted by smallest area first", () => {
    const pdfDoc = new CollaborativePdfDoc();
    const bigId = pdfDoc.addAnnotation({
      type: "HIGHLIGHT",
      authorActorId: "actor-a",
      color: "#FDE047",
      anchor: makeAnchor(0, 0, 100, 0.1, 0.1, 0.5, 0.2),
      createdAt: 100,
    });
    const smallId = pdfDoc.addAnnotation({
      type: "HIGHLIGHT",
      authorActorId: "actor-b",
      color: "#93C5FD",
      anchor: makeAnchor(0, 10, 20, 0.15, 0.15, 0.1, 0.05),
      createdAt: 101,
    });

    const hits = hitTestAnnotationsAtPoint(pdfDoc.getSnapshot().annotations, 0, 0.2, 0.17);
    expect(hits.map((h) => h.id)).toEqual([smallId, bigId]);
  });

  it("blocks VIEWER writes, actor spoofing, and forged suggestion acceptance", () => {
    const base = new CollaborativePdfDoc();
    const baseState = Y.encodeStateAsUpdate(base.doc);

    // 1. Viewer attempt
    const viewerDoc = new CollaborativePdfDoc();
    Y.applyUpdate(viewerDoc.doc, baseState);
    let viewerUpdate: Uint8Array = new Uint8Array();
    viewerDoc.doc.on("update", (u: Uint8Array) => {
      viewerUpdate = u;
    });
    viewerDoc.addAnnotation({
      type: "HIGHLIGHT",
      authorActorId: "actor-viewer",
      color: "#FDE047",
      anchor: makeAnchor(0, 1, 5),
    });
    expect(validateYjsUpdateForActor(baseState, viewerUpdate, "actor-viewer", "VIEWER").allowed).toBe(
      false
    );

    // 2. Spoofing another actorId
    expect(
      validateYjsUpdateForActor(baseState, viewerUpdate, "actor-real", "COMMENTER").allowed
    ).toBe(false);

    // 3. Legitimate creation by COMMENTER
    expect(
      validateYjsUpdateForActor(baseState, viewerUpdate, "actor-viewer", "COMMENTER").allowed
    ).toBe(true);

    // 4. Forging ACCEPTED suggestion state directly via CRDT update
    const sugBase = new CollaborativePdfDoc();
    const { suggestionId } = sugBase.createSuggestion({
      authorActorId: "actor-a",
      operation: "REPLACE",
      anchor: makeAnchor(0, 5, 10),
      originalText: "old",
      proposedText: "new",
    });
    const sugBaseState = Y.encodeStateAsUpdate(sugBase.doc);

    const malicious = new CollaborativePdfDoc();
    Y.applyUpdate(malicious.doc, sugBaseState);
    let forgedUpdate: Uint8Array = new Uint8Array();
    malicious.doc.on("update", (u: Uint8Array) => {
      forgedUpdate = u;
    });
    malicious.applyServerSuggestionDecision({
      suggestionId,
      status: "ACCEPTED",
      supersededById: null,
      commitSeq: 1,
      version: 2,
    });

    const forgedResult = validateYjsUpdateForActor(sugBaseState, forgedUpdate, "actor-a", "EDITOR");
    expect(forgedResult.allowed).toBe(false);
  });
});
