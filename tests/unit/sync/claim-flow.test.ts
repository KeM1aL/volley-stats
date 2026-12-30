import { describe, expect, it } from "vitest";
import {
  claimBecameHeld,
  claimFollowUp,
  offlineConfirmFollowUp,
  promptAfterLateClaim,
  type ClaimAnswer,
  type ClaimPrompt,
} from "@/lib/rxdb/sync/claim-flow";
import type { ScorerInfo } from "@/lib/rxdb/sync/scorer-claim";

describe("claimFollowUp", () => {
  it("reloads only when the claim succeeded and the match was refreshed", () => {
    expect(claimFollowUp(true, true)).toBe("reload");
  });

  it("keeps scoring blocked when the claim succeeded but the refresh failed or timed out", () => {
    expect(claimFollowUp(true, false)).toBe("refresh-failed");
  });

  it("leaves scoring where it is when the server named another device", () => {
    expect(claimFollowUp(false, false)).toBe("not-claimed");
    expect(claimFollowUp(false, true)).toBe("not-claimed");
  });
});

describe("offlineConfirmFollowUp", () => {
  it("explains that taking scoring back needs a connection when the claim is lost", () => {
    expect(offlineConfirmFollowUp("lost")).toBe("needs-connection");
  });

  it("scores offline otherwise", () => {
    for (const claim of ["held", "pending-force", null, undefined] as const) {
      expect(offlineConfirmFollowUp(claim)).toBe("scoring-offline");
    }
  });
});

describe("claimBecameHeld", () => {
  it("is true only for the lost to held transition", () => {
    expect(claimBecameHeld("lost", "held")).toBe(true);
    expect(claimBecameHeld(undefined, "held")).toBe(false);
    expect(claimBecameHeld("held", "lost")).toBe(false);
    expect(claimBecameHeld("lost", "lost")).toBe(false);
    expect(claimBecameHeld("lost", undefined)).toBe(false);
    expect(claimBecameHeld("pending-force", "held")).toBe(false);
  });
});

describe("promptAfterLateClaim", () => {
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
  const neverClaimed = { asked: null, now: null };

  it("closes the offline prompt once the server gave this device the match", () => {
    expect(promptAfterLateClaim(claimed, offline, { asked: null, now: "held" })).toBeNull();
    expect(promptAfterLateClaim(claimed, null, { asked: "held", now: "held" })).toBeNull();
  });

  it("keeps another prompt when the server gave this device the match", () => {
    expect(promptAfterLateClaim(claimed, taken, neverClaimed)).toBe(taken);
    expect(promptAfterLateClaim(claimed, forbidden, neverClaimed)).toBe(forbidden);
  });

  it("asks before scoring a match the server says another device holds", () => {
    expect(promptAfterLateClaim(taken, offline, neverClaimed)).toEqual({ kind: "taken", holder });
    // Scoring had opened at once: this device held the match when it was last online.
    expect(promptAfterLateClaim(taken, null, { asked: "held", now: "held" })).toEqual({ kind: "taken", holder });
  });

  it("does not ask again when the person chose to score on this device meanwhile", () => {
    expect(promptAfterLateClaim(taken, null, { asked: null, now: "pending-force" })).toBeNull();
    // The choice was already confirmed by the server, before this older answer arrived.
    expect(promptAfterLateClaim(taken, null, { asked: null, now: "held" })).toBeNull();
    expect(promptAfterLateClaim(taken, null, { asked: "pending-force", now: "held" })).toBeNull();
  });

  it("leaves a match known to be lost to its banner", () => {
    expect(promptAfterLateClaim(taken, null, { asked: "held", now: "lost" })).toBeNull();
  });

  it("says so when the server refuses this person the match", () => {
    expect(promptAfterLateClaim(forbidden, offline, neverClaimed)).toEqual({ kind: "forbidden" });
    expect(promptAfterLateClaim(forbidden, null, { asked: "held", now: "held" })).toEqual({ kind: "forbidden" });
  });

  it("changes nothing when the server could not be reached in the end", () => {
    expect(promptAfterLateClaim(unreachable, offline, neverClaimed)).toBe(offline);
    expect(promptAfterLateClaim(unreachable, null, { asked: "held", now: "held" })).toBeNull();
  });
});
