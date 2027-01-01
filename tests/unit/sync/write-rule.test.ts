import { describe, expect, it, vi } from "vitest";
import { WriteRefusedError } from "@/lib/rxdb/sync/errors";
import { mayWriteMatch, type ClaimState } from "@/lib/rxdb/sync/tracked-matches";
import { aScorePoint, aSet, USER_ID } from "../helpers/fixtures";
import { setupManagerSuite } from "./manager-helpers";

const movedError = expect.objectContaining({ name: "WriteRefusedError", reason: "scoring-moved" });

describe("whether this device may write a match", () => {
  const suite = setupManagerSuite();
  const entry = (claim: ClaimState | null) => ({ userId: USER_ID, claim, lostTo: null, lastOpenedAt: "2026-01-01T00:00:00.000Z" });

  it.each([
    { claim: "held", allowed: true, because: "scoring is held and the match was read since" },
    { claim: "pending-force", allowed: true, because: "the person chose to score without the server" },
    { claim: "two-scores", allowed: true, because: "scoring goes on until the person chose one of the two scores" },
    { claim: null, allowed: false, because: "nobody asked the server yet" },
    { claim: "settling", allowed: false, because: "the match here is becoming the server's" },
    { claim: "lost", allowed: false, because: "another device scores it" },
  ] as const)("is $allowed for a claim $claim: $because", async ({ claim, allowed }) => {
    expect(mayWriteMatch(entry(claim), USER_ID)).toBe(allowed);

    const d = await suite.device();
    const matchId = suite.matchId();
    await d.manager.tracked.track(matchId, USER_ID);
    if (claim) await d.manager.tracked.setClaim(matchId, claim);
    const set = aSet(matchId);
    const writing = d.db.sets.insert(set as any);
    if (allowed) await writing;
    else await expect(writing).rejects.toEqual(movedError);
    expect((await d.db.sets.findOne(set.id).exec()) !== null).toBe(allowed);
    expect(await d.pending.count({ matchId })).toBe(allowed ? 1 : 0);
  });

  it("refuses edits and removals like insertions, and leaves the row and its entry as they were", async () => {
    const d = await suite.device();
    const matchId = suite.matchId();
    const set = await d.startSet(matchId);
    const before = await d.pending.get("sets", set.id);
    await d.manager.tracked.track(matchId, USER_ID);
    await d.manager.tracked.setClaim(matchId, "lost");
    const doc = await d.db.sets.findOne(set.id).exec(true);
    await expect(doc.update({ $set: { home_score: 9 } })).rejects.toEqual(movedError);
    await expect(doc.incrementalPatch({ home_score: 9 })).rejects.toEqual(movedError);
    await expect(doc.remove()).rejects.toEqual(movedError);
    expect((await d.db.sets.findOne(set.id).exec(true)).home_score).toBe(0);
    expect(await d.pending.get("sets", set.id)).toEqual(before);
  });

  it("leaves no trace of a write when scoring moves while it is being marked", async () => {
    const d = await suite.device();
    const matchId = suite.matchId();
    const set = await d.startSet(matchId);
    const before = await d.pending.get("sets", set.id);
    await d.manager.tracked.track(matchId, USER_ID);
    await d.manager.tracked.setClaim(matchId, "held");
    const markPending = d.pending.markPending.bind(d.pending);
    vi.spyOn(d.pending, "markPending").mockImplementation(async (...args) => {
      const previous = await markPending(...args);
      await d.manager.tracked.setClaim(matchId, "lost");
      return previous;
    });
    const doc = await d.db.sets.findOne(set.id).exec(true);
    await expect(doc.incrementalPatch({ home_score: 9 })).rejects.toEqual(movedError);
    expect(await d.pending.get("sets", set.id)).toMatchObject({ is_insert: true, doc_updated_at: before!.doc_updated_at });

    await d.manager.tracked.setClaim(matchId, "held");
    const point = aScorePoint(matchId, set.id, 1);
    await expect(d.db.score_points.insert(point as any)).rejects.toEqual(movedError);
    expect(await d.pending.get("score_points", point.id)).toBeNull();
  });

  it("still lets the person retry the refused rows of a match kept from an older version", async () => {
    const d = await suite.device();
    const matchId = suite.matchId();
    const set = await d.startSet(matchId);
    const removed = await d.startSet(matchId, { set_number: 2 });
    await d.db.sets.findOne(removed.id).remove();
    for (const { id } of [set, removed]) await d.pending.reject("sets", { id, match_id: matchId }, { kind: "permanent", code: "rls" }, { neverUploaded: true });
    await d.manager.tracked.track(matchId, USER_ID); // never claimed: seeded by the upgrade
    expect(await d.manager.retryRejected(matchId)).toBe(2);
    expect(await d.pending.count({ matchId, statuses: ["pending"] })).toBe(2);
  });
});

describe("recording an action from the screen", () => {
  const suite = setupManagerSuite();

  it("waits for a loss of scoring being recorded, so an action is written whole or not at all", async () => {
    const d = await suite.device();
    await d.signIn();
    const matchId = suite.matchId();
    await d.scoreMatch(matchId);
    const set = await d.startSet(matchId);
    await d.settle(matchId);
    const state = await d.screen(matchId);
    suite.server().setScorer(matchId, { deviceId: "device-b", name: "Sam" });

    const points = [1, 2].map((n) => aScorePoint(matchId, set.id, n));
    let losing: Promise<void> | undefined;
    await d.manager.record(matchId, state, async () => {
      await d.db.score_points.insert(points[0] as any);
      losing = d.manager.checkClaims();
      await new Promise((resolve) => setTimeout(resolve, 50));
      await d.db.score_points.insert(points[1] as any);
    });
    await losing;
    expect(await d.manager.tracked.entry(matchId)).toMatchObject({ claim: "two-scores" });
    for (const point of points) expect((await d.pending.get("score_points", point.id))?.status).toBe("pending");
  });

  it("is refused once scoring is lost", async () => {
    const d = await suite.device();
    await d.signIn();
    const matchId = suite.matchId();
    await d.scoreMatch(matchId);
    await d.startSet(matchId);
    await d.settle(matchId);
    const state = await d.screen(matchId);
    suite.server().setScorer(matchId, { deviceId: "device-b", name: "Sam" });
    await d.manager.checkClaims();
    const write = vi.fn();
    await expect(d.manager.record(matchId, state, write)).rejects.toEqual(movedError);
    expect(write).not.toHaveBeenCalled();
  });

  it("is unsent work when it was being marked as scoring was lost: a person chooses", async () => {
    const d = await suite.device();
    await d.signIn();
    const matchId = suite.matchId();
    await d.scoreMatch(matchId);
    const set = aSet(matchId);
    suite.server().setScorer(matchId, { deviceId: "device-b", name: "Sam" });
    // Written by another tab right before this one notes the loss.
    const setClaim = d.manager.tracked.setClaim.bind(d.manager.tracked);
    vi.spyOn(d.manager.tracked, "setClaim").mockImplementation(async (id, claim, lostTo) => {
      if (claim === "lost") await d.db.sets.insert(set as any);
      return setClaim(id, claim, lostTo);
    });
    await d.manager.checkClaims();
    expect(await d.manager.tracked.entry(matchId)).toMatchObject({ claim: "two-scores" });
    expect(await d.db.sets.findOne(set.id).exec()).not.toBeNull();
  });
});
