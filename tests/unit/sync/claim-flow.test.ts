import { describe, expect, it } from "vitest";
import {
  offlineConfirmFollowUp,
  promptAfterClaim,
  type ClaimAnswer,
  type ClaimPrompt,
} from "@/lib/rxdb/sync/claim-flow";
import type { ScorerInfo } from "@/lib/rxdb/sync/scorer-claim";

describe("offlineConfirmFollowUp", () => {
  it("explains that taking scoring back needs a connection when the claim is lost", () => {
    expect(offlineConfirmFollowUp("lost")).toBe("needs-connection");
  });

  it("explains that finishing an interrupted settlement needs a connection", () => {
    expect(offlineConfirmFollowUp("settling")).toBe("needs-connection");
  });

  it("scores offline otherwise", () => {
    for (const claim of ["held", "pending-force", null, undefined] as const) {
      expect(offlineConfirmFollowUp(claim)).toBe("scoring-offline");
    }
  });
});

describe("promptAfterClaim", () => {
  const holder: ScorerInfo = {
    deviceId: "device-b",
    userId: "user-2",
    name: "Sam",
    deviceLabel: "iPad",
    claimedAt: null,
    lastActivityAt: null,
  };
  const claimed: ClaimAnswer = { kind: "claimed" };
  const taken: ClaimAnswer = { kind: "taken", holder };
  const forbidden: ClaimAnswer = { kind: "forbidden" };
  const unreachable: ClaimAnswer = { kind: "unreachable" };
  const offline: ClaimPrompt = { kind: "offline" };

  it("closes the offline prompt once the server gave this device the match", () => {
    expect(promptAfterClaim(claimed, offline, "held")).toBeNull();
    expect(promptAfterClaim(claimed, null, "held")).toBeNull();
  });

  it("keeps another prompt when the server gave this device the match", () => {
    expect(promptAfterClaim(claimed, taken, null)).toBe(taken);
    expect(promptAfterClaim(claimed, forbidden, null)).toBe(forbidden);
  });

  it("asks before scoring a match the server says another device holds", () => {
    expect(promptAfterClaim(taken, offline, null)).toEqual({ kind: "taken", holder });
  });

  it("does not ask again when the person chose to score on this device meanwhile", () => {
    expect(promptAfterClaim(taken, null, "pending-force")).toBeNull();
    // The choice was already confirmed by the server, before this older answer arrived.
    expect(promptAfterClaim(taken, null, "held")).toBeNull();
    // Or is being compared with the other device's record.
    expect(promptAfterClaim(taken, null, "settling")).toBeNull();
  });

  it("asks when this device no longer takes scoring by itself for its record", () => {
    const left: ClaimAnswer = { kind: "taken", holder, personDecides: true };
    expect(promptAfterClaim(left, null, "pending-force")).toEqual({ kind: "taken", holder });
    // Settled or lost since that answer.
    expect(promptAfterClaim(left, null, "held")).toBeNull();
    expect(promptAfterClaim(left, null, "lost")).toBeNull();
  });

  it("leaves a match known to be lost to its banner", () => {
    expect(promptAfterClaim(taken, null, "lost")).toBeNull();
  });

  it("says so when the server refuses this person the match", () => {
    expect(promptAfterClaim(forbidden, offline, null)).toEqual({ kind: "forbidden" });
    expect(promptAfterClaim(forbidden, null, "held")).toEqual({ kind: "forbidden" });
  });

  it("changes nothing when the server could not be reached in the end", () => {
    expect(promptAfterClaim(unreachable, offline, null)).toBe(offline);
    expect(promptAfterClaim(unreachable, null, "held")).toBeNull();
  });
});
