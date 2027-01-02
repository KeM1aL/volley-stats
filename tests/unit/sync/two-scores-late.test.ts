import { beforeEach, describe, expect, it, vi } from "vitest";
import { SyncManager } from "@/lib/rxdb/sync/manager";
import { claimMatchScorer } from "@/lib/rxdb/sync/scorer-claim";
import { TrackedMatches } from "@/lib/rxdb/sync/tracked-matches";
import type { FakeQuery } from "../fakes/fake-supabase";
import { aScorePoint, anEvent, USER_ID } from "../helpers/fixtures";
import { OtherDevice } from "../helpers/other-device";
import { sleep, waitFor } from "../helpers/wait";
import { setupTwoScores } from "./two-scores-helpers";

const isExitRead = (request: unknown) => (request as FakeQuery).columns === "id, set_id, _deleted";
const isMine = (request: unknown) => (request as FakeQuery).headers["x-device-id"] === "device-a";

describe("rows that were on their way when a person chose the other score", () => {
  const t = setupTwoScores();
  let setId: string;
  beforeEach(async () => {
    await t.d.scoreMatch(t.matchId);
    [setId] = await t.d.recordSets(t.matchId, [4]);
    await t.d.settle(t.matchId);
  });

  /** The choice is made in another tab, and this one, asleep, hasn't heard of it: its replications still run. */
  async function inAnotherTab(act: () => Promise<unknown>): Promise<void> {
    const manager = t.d.manager as any;
    const spies = [vi.spyOn(manager, "stopMatch"), vi.spyOn(manager, "reconcile")].map((spy) => spy.mockResolvedValue(undefined as never));
    await act();
    for (const spy of spies) spy.mockRestore();
  }
  const inThisTab = async (act: () => Promise<unknown>) => void (await act());

  /** The other device goes on from what the server has; here its score is kept, then scoring is taken back. */
  async function keepTheirs(): Promise<void> {
    const other = new OtherDevice(t.server, t.matchId);
    await other.takeScoring();
    for (let n = 0; n < 2; n++) await other.scoreOnline();
    await t.d.manager.checkClaims();
    await t.until("two-scores");
    expect((await t.keep("server")).kind).toBe("kept");
    await t.d.manager.takeScoring(t.matchId);
    expect(await t.claimOf()).toBe("held");
  }

  describe.each([
    ["this tab", inThisTab],
    ["another tab", inAnotherTab],
  ])("in %s", (_tab, where) => {
    it.each([
      ["who scores", "rpc:get_match_scorer", isMine],
      ["what the server has", "score_points", isExitRead],
    ])("a point that waits for the answer to the exit rule doesn't leave: %s", async (_what, target, when) => {
      t.d.platform.foreground();
      await sleep(150);
      let held = 0;
      t.server.hang(target, (request) => when(request) && held++ === 0);
      const { point, stat } = await t.d.recordRally(t.matchId, setId, 5);
      await waitFor(() => t.server.hungCount > 0, { message: "the question" });
      await where(keepTheirs);
      const kept = t.onServer();
      t.server.releaseHung();
      await sleep(400);
      expect(t.onServer()).toEqual(kept);
      expect(t.server.row("score_points", point.id)).toBeUndefined();
      expect(t.server.row("player_stats", stat.id)).toBeUndefined();
      expect(await t.unsent()).toBe(0);
      // Scoring goes on from there.
      await t.d.recordRally(t.matchId, setId, 7);
      await t.finishes([7]);
    });

    it.each(["score_points", "player_stats"] as const)("nor the rest of a batch whose first row waits for its answer: %s", async (table) => {
      t.server.offline = true;
      const rows: string[] = [];
      for (let n = 5; n <= 7; n++) {
        const { point, stat } = await t.d.recordRally(t.matchId, setId, n);
        rows.push(table === "score_points" ? point.id : stat.id);
      }
      await t.until("pending-force");
      await t.reopenApp();
      let held = 0;
      // The server has the first one; its answer is slow.
      t.server.hang(table, (request) => {
        const query = request as FakeQuery;
        return query.op === "insert" && isMine(query) && held++ === 0 && !!t.server.seed(table, query.sentRows()[0]);
      });
      t.server.offline = false;
      await waitFor(() => t.server.hungCount > 0, { message: "the first row" });
      await sleep(100);
      await where(keepTheirs);
      const before = t.live(table).map((row) => row.id);
      t.server.releaseHung();
      await sleep(500);
      expect(t.live(table).map((row) => row.id).sort()).toEqual(before.sort());
      expect(rows.filter((id) => before.includes(id)).length).toBeLessThanOrEqual(1);
      expect(await t.unsent()).toBe(0);
    });
  });

  it("a refusal that comes after the choice leaves nothing to send, nor to try again", async () => {
    let held = 0;
    t.server.hang("score_points", (request) => (request as FakeQuery).op === "insert" && isMine(request) && held++ === 0);
    await t.d.recordRally(t.matchId, setId, 5);
    await waitFor(() => t.server.hungCount > 0, { message: "the point" });
    await inAnotherTab(keepTheirs);
    t.server.denyWrites("score_points", () => true);
    t.server.releaseHung();
    await sleep(300);
    expect(await t.unsent()).toBe(0);
  });
});

describe("the comments outside the sets, one after the other", () => {
  const t = setupTwoScores();

  it("one that was discarded, or removed, while another one was sent doesn't leave", async () => {
    await t.recordOffline([1]);
    const events = [1, 2, 3].map(() => anEvent(t.matchId, null as any, { set_id: null }));
    for (const event of events) await t.d.db.events.insert(event as any);
    let held = 0;
    const sent: string[] = [];
    t.server.hang("events", (request) => {
      const query = request as FakeQuery;
      if (query.op === "insert" && !query.sentRows()[0]._deleted) sent.push(query.sentRows()[0].id);
      return query.op === "insert" && held++ === 0;
    });
    t.d.goOnline();
    await waitFor(() => t.server.hungCount > 0, { message: "the first comment" });
    const [gone, removed] = events.filter((event) => !sent.includes(event.id));
    for (const event of [gone, removed]) await t.d.db.events.findOne(event.id).remove();
    // Discarded: its entry isn't here either.
    await t.d.pending.collection.findOne(`events:${gone.id}`).remove();
    sent.length = 0;
    t.server.releaseHung();
    await sleep(300);
    expect(sent).toEqual([]);
    for (const event of [gone, removed]) expect(t.server.row("events", event.id)?._deleted ?? true).toBe(true);
  });

  it("nor with the session of another account, signed in meanwhile", async () => {
    await t.recordOffline([1]);
    const events = [1, 2].map(() => anEvent(t.matchId, null as any, { set_id: null }));
    for (const event of events) await t.d.db.events.insert(event as any);
    let held = 0;
    t.server.hang("events", (request) => (request as FakeQuery).op === "insert" && held++ === 0);
    t.d.goOnline();
    await waitFor(() => t.server.hungCount > 0, { message: "the first comment" });
    t.d.sessionUser = "someone-else";
    t.server.releaseHung();
    await sleep(300);
    expect(events.filter((event) => t.server.row("events", event.id))).toHaveLength(1);
  });
});

describe("an older version of the app, open beside this one", () => {
  const t = setupTwoScores();
  let setId: string;
  let other: OtherDevice;
  const questions = () => t.by("device-a").filter((entry) => entry.table === "rpc:get_match_scorer").length;

  /** Scoring is taken back in its window: same storage, same identity. It only notes that the match was opened. */
  async function takenBackInTheOldWindow(): Promise<void> {
    await claimMatchScorer(t.server.client({ userId: USER_ID }) as any, { matchId: t.matchId, deviceId: "device-a", label: "old", force: true });
    await new TrackedMatches(t.d.db).setClaim(t.matchId, "held");
    await new TrackedMatches(t.d.db).track(t.matchId, USER_ID, new Date().toISOString());
  }
  beforeEach(async () => {
    await t.d.scoreMatch(t.matchId);
    [setId] = await t.d.recordSets(t.matchId, [4]);
    await t.d.settle(t.matchId);
    other = new OtherDevice(t.server, t.matchId);
  });

  it("takes scoring back: the next point here isn't mixed with the other device's, a person is asked", async () => {
    await other.takeScoring();
    for (let n = 0; n < 3; n++) await other.scoreOnline();
    await takenBackInTheOldWindow();
    const { point } = await t.d.recordRally(t.matchId, setId, 5);
    await t.until("two-scores");
    await sleep(200);
    expect(t.server.row("score_points", point.id)).toBeUndefined();
    expect(t.onServer()).toHaveLength(7);
  });

  it("the same when this tab, asleep until now, hasn't heard of it yet", async () => {
    await other.takeScoring();
    for (let n = 0; n < 3; n++) await other.scoreOnline();
    (t.d.manager as any).trackedSubscription.unsubscribe();
    await takenBackInTheOldWindow();
    const { point } = await t.d.recordRally(t.matchId, setId, 5);
    await sleep(300);
    expect(t.server.row("score_points", point.id)).toBeUndefined();
    expect(await t.unsent()).toBeGreaterThan(0);
  });

  it("does so while the exit rule is being answered: that answer is too old", async () => {
    const real = (SyncManager.prototype as any).checkExit;
    let answer!: () => void;
    const late = new Promise<void>((resolve) => (answer = resolve));
    const check = vi.spyOn(SyncManager.prototype as any, "checkExit").mockImplementation(async function (this: any, ...args: any[]) {
      const isFirst = check.mock.calls.length === 1;
      const result = await real.apply(this, args);
      if (isFirst) await late;
      return result;
    });
    t.d.platform.foreground();
    const { point } = await t.d.recordRally(t.matchId, setId, 5);
    await waitFor(() => t.by("device-a").filter((entry) => entry.table === "events" && isExitRead(entry)).length > 1, { message: "the first answer" });
    await sleep(30);
    await other.takeScoring();
    for (let n = 0; n < 3; n++) await other.scoreOnline();
    await takenBackInTheOldWindow();
    await sleep(30);
    answer();
    await t.until("two-scores");
    await sleep(200);
    expect(t.server.row("score_points", point.id)).toBeUndefined();
  });

  it("an answer to the exit rule from before a change of the list isn't used, for the rows coming in either", async () => {
    const manager = t.d.manager as any;
    await t.d.db.sets.findOne(setId).update({ $set: { home_score: 9 } });
    await t.d.settle(t.matchId);
    manager.exits.clear();
    let answer!: (value: { passes: boolean; since: string | null }) => void;
    const check = vi.spyOn(manager, "checkExit").mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    check.mockResolvedValue({ passes: false, since: null });
    t.d.goOffline();
    await t.d.db.sets.findOne(setId).update({ $set: { home_score: 10 } });
    const mayLeave = manager.mayLeave(t.matchId);
    await waitFor(() => check.mock.calls.length > 0, { message: "the question" });
    await new TrackedMatches(t.d.db).track(t.matchId, USER_ID, new Date(Date.now() + 1000).toISOString());
    await sleep(30);
    answer({ passes: true, since: "a moment" });
    expect(await mayLeave).toBe(false);
  });

  it("the last look before a row leaves: the answer isn't in doubt nor forgotten, and the match is still sent", async () => {
    const manager = t.d.manager as any;
    const holds = () => manager.stillHolds(t.matchId) as Promise<boolean>;
    manager.exits.set(t.matchId, { answer: Promise.resolve({ passes: true, since: null }) });
    expect(await holds()).toBe(true);
    manager.exits.get(t.matchId).inDoubt = true;
    expect(await holds(), "in doubt").toBe(false);
    manager.exits.delete(t.matchId);
    expect(await holds(), "nothing unsent, so nothing asked").toBe(true);
    await t.d.pending.markPending("sets", { id: setId, match_id: t.matchId }, { insert: false });
    manager.exits.delete(t.matchId);
    expect(await holds(), "forgotten, with something unsent").toBe(false);
    manager.exits.set(t.matchId, { answer: Promise.resolve({ passes: true, since: null }) });
    for (const claim of ["two-scores", "settling", "lost"] as const) {
      await manager.tracked.setClaim(t.matchId, claim);
      await sleep(20);
      for (const exit of manager.exits.values()) exit.inDoubt = false;
      expect(await holds(), claim).toBe(false);
    }
  });

  it("our own changes of the list cost one small question, and the points none", async () => {
    t.server.log.length = 0;
    for (let n = 5; n <= 9; n++) {
      await t.d.recordRally(t.matchId, setId, n);
      await t.d.settle(t.matchId);
    }
    expect(questions()).toBe(0);
    await t.d.openMatch(t.matchId);
    for (let n = 10; n <= 14; n++) {
      await t.d.recordRally(t.matchId, setId, n);
      await t.d.settle(t.matchId);
    }
    expect(questions()).toBe(1);
    expect(t.by("device-a").filter(isExitRead)).toEqual([]);
    expect(t.asked).toEqual([]);
  });
});

describe("rows of the server while the exit rule has no answer", () => {
  const t = setupTwoScores();

  it("stay out of a match with something unsent, whatever its claim", async () => {
    const fail = vi.spyOn(t.d.manager as any, "checkExit").mockRejectedValue(new Error("no answer"));
    // Left by an older version of the app: never claimed here, so the claim stays as it is when the question fails.
    const [setId] = await t.d.recordSets(t.matchId, [3]);
    const mine = await t.pointsHere();
    const theirs = aScorePoint(t.matchId, setId, 3);
    t.server.seed("score_points", theirs);
    await t.d.manager.syncMatch(t.matchId, 20);
    expect(await t.claimOf()).toBeNull();
    await waitFor(() => fail.mock.calls.length > 3, { message: "the question" });
    await sleep(200);
    expect(await t.claimOf()).toBeNull();
    expect(await t.pointsHere()).toEqual(mine);
    expect(t.onServer()).toEqual([theirs.id]);
  });
});
