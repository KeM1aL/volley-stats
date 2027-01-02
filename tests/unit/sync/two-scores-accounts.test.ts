import { beforeEach, describe, expect, it, vi } from "vitest";
import { anEvent, USER_ID } from "../helpers/fixtures";
import { testUser } from "../helpers/test-device";
import { holdsFor, sleep, waitFor } from "../helpers/wait";
import { setupTwoScores, TABLES } from "./two-scores-helpers";

const OTHER_USER = "user-2";

describe("a score recorded with one account waits on the device, and another account signs in", () => {
  const t = setupTwoScores();
  const refused = { name: "WriteRefusedError", reason: "scoring-moved" };
  const entries = async () => (await t.d.pending.ofMatch(t.matchId)).map((entry) => `${entry.id} ${entry.status} ${entry.attempts}`).sort();
  const here = async () => Promise.all(TABLES.map(async (table) => [table, await t.liveHere(table)]));

  /** How the first account left the match. */
  const states: Record<string, () => Promise<unknown>> = {
    "recorded without network": () => t.recordOffline([4]),
    "two scores": () => t.twoScores([4], [3]),
    "a comment only": async () => {
      await t.d.scoreMatch(t.matchId);
      await t.d.settle(t.matchId);
      t.d.goOffline();
      await t.d.db.events.insert(anEvent(t.matchId, null as any) as any);
    },
    "a refused row": async () => {
      await t.d.scoreMatch(t.matchId);
      t.server.denyWrites("score_points", (row) => row.point_number === 2);
      await t.d.recordSets(t.matchId, [2]);
      await waitFor(async () => (await t.d.pending.count({ matchId: t.matchId, statuses: ["rejected"] })) === 1, { message: "a refused point" });
      await t.d.settle(t.matchId);
      t.server.denyWrites("score_points", () => false);
    },
  };
  const names = Object.keys(states);

  let before: unknown;
  async function otherAccountSignsIn(name: string): Promise<void> {
    await states[name]();
    await t.d.manager.setUser(null);
    before = { rows: await here(), entries: await entries(), entry: await t.d.manager.tracked.entry(t.matchId) };
    t.server.log.length = 0;
    t.d.goOnline();
    await t.d.signIn(testUser(OTHER_USER));
  }
  /** As the first account left it, and nothing was sent. */
  async function expectUntouched(): Promise<void> {
    await sleep(150);
    expect({ rows: await here(), entries: await entries(), entry: await t.d.manager.tracked.entry(t.matchId) }).toEqual(before);
    expect(t.server.log.filter((entry) => ["insert", "update"].includes(entry.op))).toEqual([]);
    expect(t.calls()).toEqual([]);
    expect(t.claims()).toBe(0);
    expect(await t.setAside()).toEqual([]);
  }

  it.each(names)("add: refused, from the page and where rows are written (%s)", async (name) => {
    await otherAccountSignsIn(name);
    await t.d.openMatch(t.matchId);
    const shown = await t.d.screen(t.matchId);
    const comment = () => t.d.db.events.insert(anEvent(t.matchId, null as any) as any);
    await expect(t.d.manager.record(t.matchId, shown, comment)).rejects.toMatchObject(refused);
    await expect(comment()).rejects.toMatchObject({ name: refused.name });
    await expect(t.d.startSet(t.matchId)).rejects.toMatchObject({ name: refused.name });
    await expect(t.d.db.matches.findOne(t.matchId).update({ $set: { home_score: 2 } })).rejects.toThrow();
    await expectUntouched();
  });

  it.each(names)("send: nothing goes, from the page, at a resume or at the start of the app (%s)", async (name) => {
    await otherAccountSignsIn(name);
    await t.d.openMatch(t.matchId);
    expect(await t.d.manager.claimMatch(t.matchId)).toMatchObject({ claimed: false });
    expect(await t.d.manager.claimOf(t.matchId)).toBeNull();
    expect(await t.d.manager.takeScoring(t.matchId)).toBe("not-claimed");
    await t.d.manager.claimMatchOffline(t.matchId);
    t.d.platform.foreground();
    await sleep(100);
    await t.d.restart();
    await t.d.signIn(testUser(OTHER_USER));
    await expectUntouched();
  });

  it.each(names)("retry, discard, forget: nothing changes (%s)", async (name) => {
    await otherAccountSignsIn(name);
    for (const matchId of [undefined, t.matchId]) {
      expect(await t.d.manager.retryRejected(matchId)).toBe(0);
      expect(await t.d.manager.discardRejected(matchId)).toBe(0);
    }
    await t.d.manager.forgetMatch(t.matchId);
    await expectUntouched();
  });

  it("save the refused score in a file: only the first account, signed in", async () => {
    await states["a refused row"]();
    expect(await t.d.manager.refusedScore(t.matchId)).toMatchObject({ user_id: USER_ID });
    await t.d.manager.setUser(null);
    expect(await t.d.manager.refusedScore(t.matchId)).toBeNull();
    await t.d.signIn(testUser(OTHER_USER));
    expect(await t.d.manager.refusedScore(t.matchId)).toBeNull();
  });

  it("choose: there is nothing to choose for it, and a choice already on its screen does nothing", async () => {
    await states["two scores"]();
    const { seen } = await t.read();
    await t.d.manager.setUser(null);
    before = { rows: await here(), entries: await entries(), entry: await t.d.manager.tracked.entry(t.matchId) };
    await t.d.signIn(testUser(OTHER_USER));
    t.server.log.length = 0;
    expect(await t.d.manager.readBothScores(t.matchId)).toBeNull();
    for (const side of ["here", "server"] as const) {
      expect(await t.d.manager.keepScore(t.matchId, side, seen)).toEqual({ kind: "changed", scores: null });
    }
    expect(await t.d.manager.putGoneAside(t.matchId)).toBe(false);
    await expectUntouched();
  });

  it("keeps waiting as a choice of that account even with nothing unsent", async () => {
    await states["two scores"]();
    await t.d.pending.collection.find().remove();
    await t.d.manager.setUser(null);
    await t.d.signIn(testUser(OTHER_USER));
    await t.d.openMatch(t.matchId);
    await t.d.manager.forgetMatch(t.matchId);
    expect(await t.d.manager.tracked.entry(t.matchId)).toMatchObject({ userId: USER_ID, claim: "two-scores" });
  });

  it.each([
    ["recorded without network", [4]],
    ["a refused row", [2]],
  ] as const)("the first account finds everything, and sends it (%s)", async (name, rallies) => {
    await otherAccountSignsIn(name);
    await t.d.openMatch(t.matchId);
    await t.d.manager.setUser(null);
    await t.d.signIn();
    await t.d.manager.retryRejected(t.matchId);
    await t.finishes([...rallies]);
  });

  it("the first account finds its choice, and makes it", async () => {
    await otherAccountSignsIn("two scores");
    await t.d.manager.setUser(null);
    await t.d.signIn();
    expect(await t.keep("here")).toEqual({ kind: "kept" });
    await t.finishes([4]);
  });

  it("with nothing unsent, the other account scores as usual", async () => {
    await t.d.scoreMatch(t.matchId);
    const [setId] = await t.d.recordSets(t.matchId, [3]);
    await t.d.settle(t.matchId);
    await t.d.manager.setUser(null);
    await t.d.signIn(testUser(OTHER_USER));
    await t.d.openMatch(t.matchId);
    expect(await t.d.manager.claimMatch(t.matchId)).toMatchObject({ claimed: true });
    await t.d.recordRally(t.matchId, setId, 4);
    await t.finishes([4]);
  });
});

describe("the account changes while the server is being asked", () => {
  const t = setupTwoScores();

  it("the first account's comments don't go with the other one's session", async () => {
    await t.twoScores([4], [3]);
    await t.d.db.events.insert(anEvent(t.matchId, null as any) as any);
    const unsent = await t.unsent();
    t.server.hang("rpc:get_match_scorer");
    t.d.platform.foreground();
    await waitFor(() => t.server.hungCount > 0, { message: "the server being asked" });
    t.server.hang("rpc:get_match_scorer", () => false);
    t.d.sessionUser = OTHER_USER;
    await t.d.manager.setUser(null);
    await t.d.signIn(testUser(OTHER_USER));
    t.server.releaseHung();
    await holdsFor(() => t.live("events").length === 0, 300, "no comment sent");
    expect(await t.unsent()).toBe(unsent);
  });
});

describe("another tab signed in with another account", () => {
  const t = setupTwoScores();
  beforeEach(() => t.d.scoreMatch(t.matchId));

  it("nothing of this account goes with that one's session", async () => {
    t.d.goOffline();
    await t.d.recordSets(t.matchId, [3]);
    await t.d.db.events.insert(anEvent(t.matchId, null as any) as any);
    t.d.sessionUser = OTHER_USER;
    t.server.log.length = 0;
    t.d.goOnline();
    await holdsFor(() => t.writes().length === 0 && !t.server.log.some((entry) => entry.op === "insert"), 300, "nothing sent");
    t.d.sessionUser = USER_ID;
    t.d.platform.foreground();
    await t.finishes([3]);
    expect(t.live("events").filter((event) => !event.set_id)).toHaveLength(1);
  });
});

describe("a choice made in a tab whose session became another account's", () => {
  const t = setupTwoScores();

  it.each(["before the press", "before the claim", "before the replacement"])("sends nothing with it (%s)", async (when) => {
    await t.twoScores([4], [3]);
    const both = await t.bothRecords();
    const { seen } = await t.read();
    const switchSession = () => void (t.d.sessionUser = OTHER_USER);
    if (when === "before the press") switchSession();
    if (when === "before the claim") {
      const add = t.d.manager.setAside.add.bind(t.d.manager.setAside);
      vi.spyOn(t.d.manager.setAside, "add").mockImplementationOnce((score) => add(score).then(switchSession));
    }
    if (when === "before the replacement") t.server.onRpc = (name) => void (name === "claim_match_scorer" && switchSession());
    await expect(t.d.manager.keepScore(t.matchId, "here", seen)).rejects.toThrow("no session");
    expect(t.claims()).toBe(when === "before the replacement" ? 1 : 0);
    expect(t.calls()).toEqual([]);
    expect(t.onServer()).toEqual(both.theirs.score_points);
    expect(await t.claimOf()).toBe("two-scores");
    t.server.onRpc = null;
    t.d.sessionUser = USER_ID;
    expect(await t.keep("here")).toEqual({ kind: "kept" });
    await t.expectNothingLost(both);
  });
});
