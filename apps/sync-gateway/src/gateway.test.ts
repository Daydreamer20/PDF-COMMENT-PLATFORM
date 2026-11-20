import { describe, expect, it } from "vitest";
import { MemoryTicketStore } from "./backplane.js";
import { projectParticipantProfile } from "./gateway.js";

describe("sync-gateway privacy projection & single-use WS tickets", () => {
  it("strips fullName and avatarUrl in INITIALS_ONLY and STRICT_BLIND_REVIEW modes", () => {
    const full = projectParticipantProfile({
      actorId: "act-1",
      fullName: "Alice Johnson",
      avatarUrl: "https://cdn.example.com/alice.png",
      role: "OWNER",
      privacyMode: "FULL_NAME",
      anonymityPolicy: "STANDARD",
      assignedColor: "#2563EB",
      disambiguator: "1",
    });
    expect(full.displayName).toBe("Alice Johnson");
    expect(full.avatarUrl).toBe("https://cdn.example.com/alice.png");
    expect(full.isAnonymous).toBe(false);

    const initials = projectParticipantProfile({
      actorId: "act-1",
      fullName: "Alice Johnson",
      avatarUrl: "https://cdn.example.com/alice.png",
      role: "OWNER",
      privacyMode: "INITIALS_ONLY",
      anonymityPolicy: "STANDARD",
      assignedColor: "#2563EB",
      disambiguator: "1",
    });
    expect(initials.displayName).toBe("AJ · 1");
    expect(initials.avatarUrl).toBeNull();
    expect(initials.isAnonymous).toBe(true);

    const blindReview = projectParticipantProfile({
      actorId: "act-2",
      fullName: "Bob Smith",
      avatarUrl: "https://cdn.example.com/bob.png",
      role: "EDITOR",
      privacyMode: "FULL_NAME",
      anonymityPolicy: "STRICT_BLIND_REVIEW",
      assignedColor: "#D97706",
      disambiguator: null,
      evaluatorArea: "AREA_4",
    });
    expect(blindReview.displayName).toBe("BS");
    expect(blindReview.avatarUrl).toBeNull();
    expect(blindReview.isAnonymous).toBe(true);
    expect(blindReview.evaluatorArea).toBe("AREA_4");
    expect(blindReview.color).toBe("#9333EA");
  });

  it("enforces single-use atomic WebSocket ticket consumption", async () => {
    const store = new MemoryTicketStore();
    await store.issue(
      "tok-123",
      {
        userId: "u1",
        actorId: "a1",
        documentId: "d1",
        role: "EDITOR",
        privacyMode: "INITIALS_ONLY",
        profile: {
          actorId: "a1",
          displayName: "AJ",
          initials: "AJ",
          avatarUrl: null,
          color: "#2563EB",
          disambiguator: null,
          role: "EDITOR",
          evaluatorArea: "AREA_1",
          isAnonymous: true,
        },
      },
      30
    );

    const first = await store.consume("tok-123");
    expect(first?.actorId).toBe("a1");

    // Second consume attempt (replay attack) must fail
    const second = await store.consume("tok-123");
    expect(second).toBeNull();
    await store.close();
  });
});
