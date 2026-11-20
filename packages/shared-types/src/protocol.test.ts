import { describe, expect, it } from "vitest";
import {
  domRectToNormalizedPdfQuad,
  extractInitials,
  normalizedPdfToViewportPoint,
  pointToNormalizedPdf,
} from "./protocol.js";

describe("shared-types privacy & coordinate utilities", () => {
  it("extracts Unicode-safe initials across multi-word, hyphenated, and single names", () => {
    expect(extractInitials("Alice Johnson")).toBe("AJ");
    expect(extractInitials("Jean-Luc Picard")).toBe("JP");
    expect(extractInitials("María Elena García")).toBe("MG");
    expect(extractInitials("Cher")).toBe("CH");
    expect(extractInitials("   ")).toBe("??");
  });

  it("normalizes and denormalizes cursor coordinates accurately across different zoom levels", () => {
    // User A at 100% zoom (page 800x1000 offset at left=100, top=50)
    const norm = pointToNormalizedPdf(500, 300, {
      left: 100,
      top: 50,
      width: 800,
      height: 1000,
    });
    expect(norm.normX).toBeCloseTo(0.5);
    expect(norm.normY).toBeCloseTo(0.25);

    // User B at 200% zoom (page 1600x2000)
    const ptB = normalizedPdfToViewportPoint(norm.normX, norm.normY, 1600, 2000);
    expect(ptB.x).toBeCloseTo(800);
    expect(ptB.y).toBeCloseTo(500);
  });

  it("normalizes DOM selection rectangles into [0,1] PDF quads", () => {
    const quad = domRectToNormalizedPdfQuad(
      { left: 200, top: 150, width: 200, height: 25 },
      { left: 100, top: 50, width: 1000, height: 1000 }
    );
    expect(quad).toEqual({ x: 0.1, y: 0.1, w: 0.2, h: 0.025 });
  });
});
