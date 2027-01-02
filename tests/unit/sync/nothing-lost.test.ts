import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlayerStatCommand, SetSetupCommand } from "@/lib/commands/match-commands";
import type { Command, MatchState } from "@/lib/commands/command";
import type { VolleyballDatabase } from "@/lib/rxdb/database";
import { AWAY_TEAM_ID, HOME_TEAM_ID, USER_ID, aFormat, anEvent, aPlayerStat, aScorePoint, aSet } from "../helpers/fixtures";
import { OtherDevice } from "../helpers/other-device";
import { expectServerEqualsDevice, testUser, type TestDevice } from "../helpers/test-device";
import { sleep, waitFor } from "../helpers/wait";
import type { FakeQuery, FakeSupabaseServer, Row } from "../fakes/fake-supabase";
import { daysAgo, setupManagerSuite } from "./manager-helpers";

const LATE_PLAYER = "10000000-0000-4000-8000-0000000000a9";

/** Ordinary matches whose rows were once taken for what a cut replacement leaves, or for uploaded ones, and removed. */
describe("nothing of a match is lost", () => {
  const suite = setupManagerSuite();
  let server: FakeSupabaseServer;
  let matchId: string;
  let d: TestDevice;

  beforeEach(async () => {
    server = suite.server();
    matchId = suite.matchId();
    server.seed("match_formats", aFormat());
    d = await suite.device();
    await d.signIn();
    vi.spyOn(console, "debug").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    server.onWrite = null;
    server.releaseHung();
    vi.restoreAllMocks();
  });

  const claimOf = async () => (await d.manager.tracked.entry(matchId))?.claim;
  const live = (table: string) => server.rows(table, (row) => row.match_id === matchId && !row._deleted);
  const here = async (table: "sets" | "player_stats" | "score_points" | "events") =>
    (await (d.db[table] as any).find({ selector: { match_id: matchId } }).exec()) as Row[];

  type Later = "15 days later" | "by another account";
  const LATER: Later[] = ["15 days later", "by another account"];

  /** Either way the match is read from the server and settled again. */
  async function openAgain(later: Later): Promise<void> {
    await d.restart();
    if (later === "15 days later") {
      // Unopened for that long, it is forgotten.
      await d.manager.tracked.track(matchId, USER_ID, daysAgo(15));
      await d.signIn();
      await waitFor(async () => (await claimOf()) === undefined, { message: "the match forgotten" });
    } else await d.signIn(testUser("user-2"));
    await d.openMatch(matchId);
    expect(await d.manager.claimMatch(matchId)).toMatchObject({ claimed: true });
    await d.settle(matchId);
  }

  describe("a set whose only point was undone, when its score didn't reach the server", () => {
    /** With what the commands of the app write. The set row's correction is the slower request, and is lost. */
    async function undoneAndCut(): Promise<string> {
      await d.scoreMatch(matchId);
      let state = await d.screen(matchId);
      const db = d.db as unknown as VolleyballDatabase;
      const run = async (action: () => Promise<MatchState>) => (state = await d.manager.record(matchId, state, action));
      const execute = (command: Command) => run(() => command.execute());
      const set = aSet(matchId);
      await execute(new SetSetupCommand(state, set as any, db));
      await d.db.events.insert(anEvent(matchId, set.id, { event_type: "timeout" }) as any);
      await execute(new PlayerStatCommand(state, aPlayerStat(matchId, set.id, { result: "good" }) as any, db));
      const point = new PlayerStatCommand(state, aPlayerStat(matchId, set.id) as any, db);
      await execute(point);
      await d.settle(matchId);
      server.hang("sets", (query) => query.op !== "select");
      server.onWrite = () => live("score_points").length === 0 && d.goOffline();
      await run(() => point.undo());
      await waitFor(() => !d.online, { message: "the upload cut" });
      server.onWrite = null;
      server.releaseHung();
      await sleep(50);
      expect(live("sets"), "as the cut leaves it").toMatchObject([{ home_score: 1, away_score: 0 }]);
      return set.id;
    }

    async function expectAllThere(setId: string): Promise<void> {
      expect(live("sets").map((set) => set.id)).toEqual([setId]);
      expect(live("events"), "the timeout").toHaveLength(1);
      expect((await here("sets")).map((set) => set.id)).toEqual([setId]);
      expect(await here("events")).toHaveLength(1);
      expect(live("player_stats").length).toBeGreaterThan(0);
      expect(await here("player_stats")).toHaveLength(live("player_stats").length);
    }

    it("stays when another device takes scoring over", async () => {
      const setId = await undoneAndCut();
      const other = new OtherDevice(server, matchId);
      await other.takeScoring();
      await other.adopt();
      d.goOnline();
      // The set's score is unsent: the person keeps the one on the server.
      await waitFor(async () => (await claimOf()) === "two-scores", { message: "a choice" });
      await d.manager.keepScore(matchId, "server", (await d.manager.readBothScores(matchId))!.seen);
      expect(await claimOf()).toBe("lost");
      await expectAllThere(setId);
    });

    it("stays when this device takes over a match left so", async () => {
      const set = server.seed("sets", aSet(matchId, { home_score: 1 }));
      server.seed("score_points", { ...aScorePoint(matchId, set.id, 1), _deleted: true });
      server.seed("events", anEvent(matchId, set.id, { event_type: "timeout" }));
      server.seed("player_stats", aPlayerStat(matchId, set.id, { result: "good" }));
      server.setScorer(matchId, { deviceId: "device-b", name: "Sam" });
      await d.openMatch(matchId);
      expect(await d.manager.takeScoring(matchId)).toBe("reload");
      await d.settle(matchId);
      await expectAllThere(set.id);
      expect(live("score_points")).toEqual([]);
    });

    it.each(LATER)("stays when the app closed in the middle of the undo, opened again %s", async (later) => {
      await d.scoreMatch(matchId);
      const set = await d.startSet(matchId);
      await d.db.events.insert(anEvent(matchId, set.id, { event_type: "timeout" }) as any);
      await d.db.player_stats.insert(aPlayerStat(matchId, set.id, { result: "good" }) as any);
      const { point } = await d.recordPoint(matchId, set.id, 1);
      await d.settle(matchId);
      await d.db.score_points.findOne(point.id).remove(); // the set row was next
      await d.settle(matchId);
      await openAgain(later);
      await expectAllThere(set.id);
    });
  });

  it.each(LATER)("a comment of a removed set stays, opened again %s", async (later) => {
    await d.scoreMatch(matchId);
    const removed = await d.startSet(matchId);
    const comment = anEvent(matchId, removed.id);
    await d.db.events.insert(comment as any);
    await d.db.sets.findOne(removed.id).remove();
    await d.recordSets(matchId, [2]);
    await d.settle(matchId);
    await openAgain(later);
    await d.recordRally(matchId, live("sets")[0].id, 3);
    await d.settle(matchId);
    expect(server.row("events", comment.id)).toMatchObject({ _deleted: false });
    expect((await here("events")).map((event) => event.id)).toEqual([comment.id]);
  });

  it("a set won 25-5 over the other device's 6-4 stays won for the next device, wherever its upload was cut", async () => {
    // The two devices went on from the same 3-2.
    const before = new OtherDevice(server, matchId, "device-b");
    before.recordSets([5]);
    await before.takeScoring();
    await before.replace();
    const winner = new OtherDevice(server, matchId, "device-c", "Robin");
    const set = before.rows.sets[0];
    for (let n = 6; n <= 10; n++) play(before, set, n, n % 2 === 0);
    await before.replace();
    const won = winner.rows.sets[0];
    for (let n = 6; n <= 30; n++) play(winner, won, n, n > 8);
    Object.assign(won, { status: "completed" });
    winner.rows.matches[0] = { ...winner.rows.matches[0], home_score: 1 } as any;
    expect(won).toMatchObject({ home_score: 25, away_score: 5 });
    await winner.takeScoring();
    await winner.replace();

    await d.openMatch(matchId);
    expect(await d.manager.takeScoring(matchId)).toBe("reload");
    const { currentSet, match, points } = await d.screen(matchId);
    expect(points).toHaveLength(30);
    expect(currentSet).toMatchObject({ home_score: 25, away_score: 5, status: "completed" });
    expect(match).toMatchObject({ home_score: 1, away_score: 0 });
    await d.settle(matchId);
    await expectServerEqualsDevice(d, matchId);
  });

  /** One more rally of a device played on the server, won by the home team or not. */
  function play(device: OtherDevice, set: Row, n: number, home: boolean): void {
    set.home_score += home ? 1 : 0;
    set.away_score += home ? 0 : 1;
    const { home_score, away_score } = set;
    const scoring_team_id = home ? HOME_TEAM_ID : AWAY_TEAM_ID;
    const point = aScorePoint(matchId, set.id, n, { home_score, away_score, scoring_team_id });
    device.rows.score_points.push({ ...point, _deleted: false });
  }

  describe("points recorded offline, whose upload fails after the first one", () => {
    let refusing: { mockRestore(): void };

    async function firstOneSent(): Promise<void> {
      await d.scoreMatch(matchId);
      const [setId] = await d.recordSets(matchId, [2]);
      await d.settle(matchId);
      d.goOffline();
      for (let n = 3; n <= 6; n++) await d.recordRally(matchId, setId, n);
      await waitFor(async () => (await claimOf()) === "pending-force", { message: "scored without network" });
      const execute = server.execute.bind(server);
      let failures = 0;
      refusing = vi.spyOn(server, "execute").mockImplementation((query) => {
        const isCut = query.table === "score_points" && query.op === "insert" && live("score_points").length >= 3;
        if (!isCut) return execute(query);
        failures += 1;
        return { data: null, error: { code: "", message: "TypeError: Failed to fetch", details: null, hint: null }, status: 0 } as any;
      });
      d.goOnline();
      await waitFor(() => failures > 0, { message: "the next one failed" });
    }

    async function expectNothingForgotten(): Promise<void> {
      await sleep(150);
      const unsent = await d.pending.list({ matchId, statuses: ["pending"] });
      const missing = (await here("score_points")).filter((point) => !server.row("score_points", point.id)).map((point) => point.id);
      expect(missing).toHaveLength(3);
      expect(unsent.map((entry) => entry.doc_id)).toEqual(expect.arrayContaining(missing));
      refusing.mockRestore();
    }

    async function expectAllSent(): Promise<void> {
      await waitFor(async () => (await claimOf()) === "held", { message: "scoring held" });
      await d.settle(matchId);
      expect(await here("score_points")).toHaveLength(6);
      expect(live("score_points")).toHaveLength(6);
      await expectServerEqualsDevice(d, matchId);
    }

    it("are still sent after signing out and in again", async () => {
      await firstOneSent();
      await d.manager.setUser(null);
      await expectNothingForgotten();
      await d.signIn();
      await expectAllSent();
    });

    it("are still sent after the match was edited on the website", async () => {
      await firstOneSent();
      server.editAsWebsite("matches", matchId, { location: "Gym" });
      d.goOffline();
      await waitFor(async () => (await claimOf()) === "pending-force", { message: "without network again" });
      d.goOnline();
      await waitFor(async () => (await d.db.matches.findOne(matchId).exec())!.location === "Gym", { message: "the edit here" });
      await expectNothingForgotten();
      await expectAllSent();
    });
  });

  describe("scoring without network a match this device already held", () => {
    /** What the live page does without network: opens the match, then reads this device's right to score it. */
    async function openOffline(): Promise<string | null> {
      void d.manager.syncMatch(matchId).catch(() => false);
      const claim = await d.manager.claimOf(matchId, 1000);
      // Without a claim, the page asks the person whether to score offline.
      if (claim === null) await d.manager.claimMatchOffline(matchId);
      return claim;
    }

    async function expectScorable(points: number): Promise<void> {
      const state = await d.screen(matchId);
      const setId = state.currentSet!.id;
      await d.manager.record(matchId, state, () => d.recordRally(matchId, setId, points));
      d.goOnline();
      await waitFor(async () => (await claimOf()) === "held", { message: "scoring held" });
      await d.settle(matchId);
      expect(live("score_points")).toHaveLength(points);
      await expectServerEqualsDevice(d, matchId);
    }

    it("works for a second account, which is asked first", async () => {
      await d.scoreMatch(matchId);
      await d.recordSets(matchId, [2]);
      await d.settle(matchId);
      await d.manager.setUser(null);
      await d.signIn(testUser("user-2"));
      d.goOffline();
      expect(await openOffline()).toBeNull();
      await expectScorable(3);
    });

    it("works after 15 days, opened in one tab while another one forgets old matches", async () => {
      await d.scoreMatch(matchId);
      await d.recordSets(matchId, [2]);
      await d.settle(matchId);
      await d.restart();
      d.goOffline();
      await d.manager.tracked.track(matchId, USER_ID, daysAgo(15));
      // The match is opened between the two halves of the other tab's check.
      const count = d.pending.count.bind(d.pending);
      let opened: Promise<void> | null = null;
      vi.spyOn(d.pending, "count").mockImplementation(async (query) => {
        const unsent = await count(query);
        opened ??= d.manager.tracked.track(matchId, USER_ID);
        await opened;
        return unsent;
      });
      await d.signIn();
      vi.mocked(d.pending.count).mockRestore();
      expect(opened).not.toBeNull();
      expect(await d.manager.claimOf(matchId)).toBe("held");
      await expectScorable(3);
    });
  });

  it("two late players: the second one, added as the first is confirmed, is sent too", async () => {
    await d.scoreMatch(matchId);
    await d.settle(matchId);
    const add = async (id: string) =>
      (await d.db.matches.findOne(matchId).exec())!.incrementalModify((match: any) => ({
        ...match,
        home_available_players: [...match.home_available_players, id],
      }));
    d.goOffline();
    await add("10000000-0000-4000-8000-0000000000a1");
    const first = (await d.db.matches.findOne(matchId).exec())!.toJSON() as any;
    // The confirmation removes the entry between its reading and its writing.
    const entry = (await d.pending.collection.findOne(`matches:${matchId}`).exec())!;
    const modify = entry.incrementalModify.bind(entry);
    const writing = vi.spyOn(entry, "incrementalModify").mockImplementationOnce(async (change) => {
      await d.pending.onSent("matches", first);
      return modify(change);
    });
    await add("10000000-0000-4000-8000-0000000000a2");
    expect(writing).toHaveBeenCalled();
    expect(await d.pending.get("matches", matchId)).toMatchObject({ status: "pending" });
    d.goOnline();
    await waitFor(() => server.row("matches", matchId)!.home_available_players.length === 3, { message: "both sent" });
  });

  it("a late player whose upload is confirmed while the match is read from the server never leaves the match", async () => {
    await d.scoreMatch(matchId);
    const [setId] = await d.recordSets(matchId, [3]);
    await d.settle(matchId);
    server.hang("matches", (query) => query.op === "update");
    await d.db.matches.findOne(matchId).update({ $push: { home_available_players: LATE_PLAYER } });
    await waitFor(() => server.hungCount === 1, { message: "the player on the way" });
    // An action recorded while the player is missing here would upload the list without them.
    const lists: boolean[] = [];
    const watching = d.db.matches.findOne(matchId).$.subscribe((match) => lists.push(!!match?.home_available_players?.includes(LATE_PLAYER)));
    d.goOffline();
    await d.recordRally(matchId, setId, 4);
    await waitFor(async () => (await claimOf()) === "pending-force", { message: "without network" });
    server.seed("matches", { ...server.row("matches", matchId)!, scorer_device_id: null });
    // The match row is read without the player; the events come after.
    server.hang("events", (query) => query.op === "select" && (query as FakeQuery).max === 500);
    d.goOnline();
    await waitFor(() => server.hungCount > 1, { message: "the match being read" });
    await sleep(50);
    server.releaseOldest();
    await waitFor(() => server.row("matches", matchId)!.home_available_players.includes(LATE_PLAYER), { message: "the player sent" });
    await sleep(50);
    server.releaseHung();
    await waitFor(async () => (await claimOf()) === "held", { message: "scoring held" });
    await d.settle(matchId);
    await sleep(100);
    expect(server.row("matches", matchId)!.home_available_players).toContain(LATE_PLAYER);
    watching.unsubscribe();
    expect(new Set(lists)).toEqual(new Set([true]));
    await expectServerEqualsDevice(d, matchId);
  });
});
