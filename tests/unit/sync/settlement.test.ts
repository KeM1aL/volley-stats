import { randomUUID } from "node:crypto";
import type { RxStorageInstance } from "rxdb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Settlement } from "@/lib/rxdb/sync/manager";
import { matchReplicationIdentifier } from "@/lib/rxdb/sync/match-sync";
import { toDocState, writeAssumedStates } from "@/lib/rxdb/sync/replication-meta";
import type { FakeSupabaseServer, Row } from "../fakes/fake-supabase";
import { aFormat, aPlayerStat, aScorePoint, aSet, anEvent, PLAYER_ID } from "../helpers/fixtures";
import { expectServerEqualsDevice, type TestDevice } from "../helpers/test-device";
import { holdsFor, waitFor } from "../helpers/wait";
import { daysAgo, setupManagerSuite } from "./manager-helpers";

/**
 * A device alone, or one that gives scoring to another without anything unsent: nobody has to choose (two-scores-*.test.ts
 * otherwise). The other device is played on the server (RxDB's free edition caps the open collections of a process, so a
 * second device database can't exist): its rows are there as if it had uploaded them.
 */
describe("settling a match", () => {
  const suite = setupManagerSuite();
  let server: FakeSupabaseServer;
  let matchId: string;
  let d: TestDevice;
  let settled: Settlement[];

  beforeEach(async () => {
    server = suite.server();
    matchId = suite.matchId();
    server.seed("match_formats", aFormat());
    d = await suite.device();
    settled = [];
    d.manager.settled$.subscribe((settlement) => settled.push(settlement));
    await d.signIn();
  });
  afterEach(() => {
    server.releaseHung();
    vi.restoreAllMocks();
  });

  const claimOf = async () => (await d.manager.tracked.entry(matchId))?.claim;
  const holder = () => server.row("matches", matchId)!.scorer_device_id;
  const live = (table: string) => server.rows(table, (row) => row.match_id === matchId && !row._deleted);
  const requests = (table: string) => server.log.filter((entry) => entry.table === table).length;
  const until = (claim: string) => waitFor(async () => (await claimOf()) === claim, { message: `claim ${claim}` });

  /** The other device takes the match and records a set of its own, or goes on in `set`. */
  function otherDeviceScores(points: number, { set, from = 1 }: { set?: Row; from?: number } = {}): Row {
    server.setScorer(matchId, { deviceId: "device-b", name: "Sam" });
    const theirs = set ?? server.seed("sets", aSet(matchId));
    for (let n = from; n < from + points; n++) server.seed("score_points", aScorePoint(matchId, theirs.id, n));
    server.seed("sets", { ...server.row("sets", theirs.id)!, home_score: from + points - 1 });
    return theirs;
  }

  async function score(setId: string, points: number, from = 1): Promise<void> {
    for (let n = from; n < from + points; n++) await d.recordPoint(matchId, setId, n);
  }

  /** This device has the match, goes offline without scoring yet, chooses to score and records a set. */
  async function scoreOffline(points: number): Promise<string> {
    await d.openMatch(matchId);
    d.goOffline();
    await d.manager.claimMatchOffline(matchId);
    const set = await d.startSet(matchId);
    await score(set.id, points);
    return set.id;
  }

  /** One whole record: no set number twice, no point number twice in a set, scores that follow from the points. */
  function expectOneRecord(points: number): void {
    const sets = live("sets");
    expect(new Set(sets.map((set) => set.set_number)).size, "set numbers").toBe(sets.length);
    expect(live("score_points"), "points").toHaveLength(points);
    for (const set of sets) {
      const numbers = live("score_points").filter((point) => point.set_id === set.id).map((point) => point.point_number);
      expect(numbers.sort((a, b) => a - b), "point numbers").toEqual(numbers.map((_, index) => index + 1));
      expect(set.home_score, "set score").toBe(numbers.length);
    }
    const setIds = new Set(sets.map((set) => set.id));
    for (const table of ["score_points", "player_stats", "events"]) {
      for (const row of live(table)) if (row.set_id) expect(setIds.has(row.set_id), `${table} of a kept set`).toBe(true);
    }
  }

  describe("a device that has scoring taken from it while online", () => {
    async function losesOnline(): Promise<string> {
      await d.scoreMatch(matchId);
      const set = await d.startSet(matchId);
      await score(set.id, 2);
      await d.settle(matchId);
      d.goOffline();
      server.setScorer(matchId, { deviceId: "device-b", name: "Sam" });
      return set.id;
    }

    it("never takes it back by itself", async () => {
      const setId = await losesOnline();
      otherDeviceScores(1, { set: server.row("sets", setId), from: 3 });
      d.goOnline();
      await until("lost");
      const claims = requests("rpc:claim_match_scorer");
      for (let n = 0; n < 3; n++) {
        d.platform.foreground();
        await holdsFor(async () => (await claimOf()) === "lost", 100, "scoring stays lost");
      }
      expect(requests("rpc:claim_match_scorer")).toBe(claims);
      expect(holder()).toBe("device-b");
    });

    // Older versions let RxDB count a refused row as sent, though the server never had it.
    it("sends a row counted as sent that the server never had, once the person kept this score", async () => {
      await d.scoreMatch(matchId);
      const set = await d.startSet(matchId);
      await d.settle(matchId);
      for (const table of ["sets", "player_stats", "score_points"]) server.hang(table, (query) => query.op !== "select");
      const { point } = await d.recordPoint(matchId, set.id, 1);
      server.setScorer(matchId, { deviceId: "device-b", name: "Sam" });
      server.releaseHung();
      await until("two-scores");
      const [stored] = await d.db.score_points.storageInstance.findDocumentsById([point.id], false);
      const identifier = matchReplicationIdentifier("score_points", matchId);
      await writeAssumedStates(d.db, d.db.score_points as any, identifier, [toDocState(stored as any) as any]);
      // The server names this device again, and has nothing of the other one: the rows go one by one.
      server.setScorer(matchId, { deviceId: "device-a" });
      expect(await d.manager.readBothScores(matchId)).toBeNull();
      await d.settle(matchId);
      expectOneRecord(1);
      await expectServerEqualsDevice(d, matchId);
    });

    it("continues from the server's score", async () => {
      const setId = await losesOnline();
      otherDeviceScores(2, { set: server.row("sets", setId), from: 3 });
      d.goOnline();
      await until("lost");
      expect(await d.manager.takeScoring(matchId)).toBe("reload");
      expect(await d.screen(matchId)).toMatchObject({ score: { home: 4, away: 0 } });
      await score(setId, 1, 5);
      await d.settle(matchId);
      expectOneRecord(5);
    });

    it("can't score until the match was read, however long ago scoring was granted", async () => {
      await losesOnline();
      const theirs = server.seed("sets", aSet(matchId, { set_number: 2, current_lineup: { p1: randomUUID() } }));
      otherDeviceScores(4, { set: theirs });
      d.goOnline();
      await until("lost");
      server.failNextOn("score_points", "network");
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      expect(await d.manager.takeScoring(matchId)).toBe("refresh-failed");
      expect(holder()).toBe("device-a");
      await expect(d.startSet(matchId, { set_number: 3 })).rejects.toMatchObject({ reason: "scoring-moved" });

      await d.restart(); // the page is closed and opened again
      await d.signIn();
      await expect(d.startSet(matchId, { set_number: 3 })).rejects.toMatchObject({ reason: "scoring-moved" });
      await d.scoreMatch(matchId);
      expect(await claimOf()).toBe("held");
      expect(await d.screen(matchId)).toMatchObject({
        score: { home: 4, away: 0 },
        currentSet: { id: theirs.id, server_team_id: theirs.server_team_id, current_lineup: theirs.current_lineup },
      });
    });
  });

  describe("comments and events outside the sets", () => {
    it.each(["here", "server"] as const)("are kept from both devices, whichever score is (%s)", async (side) => {
      await scoreOffline(5);
      const myComment = anEvent(matchId, null, { comment: "mine" });
      await d.db.events.insert(myComment as any);
      otherDeviceScores(3);
      const theirComment = server.seed("events", anEvent(matchId, null, { comment: "theirs" }));
      d.goOnline();
      await until("two-scores");
      await d.manager.keepScore(matchId, side, (await d.manager.readBothScores(matchId))!.seen);
      await until(side === "here" ? "held" : "lost");
      if (side === "here") await d.settle(matchId);
      for (const comment of [myComment, theirComment]) {
        expect(server.row("events", comment.id)).toMatchObject({ _deleted: false });
        await waitFor(async () => (await d.db.events.findOne(comment.id).exec()) !== null, { message: `${comment.comment} here` });
      }
      expect(await d.pending.get("events", myComment.id)).toBeNull();
    });

    it("are sent by a device that lost scoring, before the match is forgotten", async () => {
      await d.scoreMatch(matchId);
      d.goOffline();
      const comment = anEvent(matchId, null);
      await d.db.events.insert(comment as any);
      server.setScorer(matchId, { deviceId: "device-b" });
      await d.manager.tracked.track(matchId, d.manager.userId!, daysAgo(15));
      await d.manager.tracked.setClaim(matchId, "lost", null);
      await d.restart();
      await d.signIn();
      // Offline: kept, with its comment.
      await holdsFor(async () => (await claimOf()) === "lost", 100, "the match stays");
      d.goOnline();
      await waitFor(() => !!server.row("events", comment.id), { message: "the comment sent" });
      await waitFor(async () => (await d.pending.count({ matchId })) === 0, { message: "nothing unsent" });
      await d.restart();
      await d.signIn();
      await waitFor(async () => (await claimOf()) === undefined, { message: "the match forgotten" });
    });

    it("stay here with the reason when the server refuses them, and don't keep the match from being settled", async () => {
      await d.openMatch(matchId);
      d.goOffline();
      await d.manager.claimMatchOffline(matchId);
      const comment = anEvent(matchId, null);
      await d.db.events.insert(comment as any);
      otherDeviceScores(5);
      server.denyWrites("events", () => true);
      d.goOnline();
      await until("lost");
      expect(await d.pending.get("events", comment.id)).toMatchObject({ error_code: "rls" });
      expect(await d.db.events.findOne(comment.id).exec()).not.toBeNull();
    });
  });

  it("brings a match nobody holds up to the server before scoring", async () => {
    await d.openMatch(matchId);
    const theirs = otherDeviceScores(3);
    server.editAsWebsite("matches", matchId, { scorer_device_id: null });
    expect(await d.manager.claimMatch(matchId)).toMatchObject({ claimed: true });
    expect(await d.screen(matchId)).toMatchObject({ currentSet: { id: theirs.id }, score: { home: 3, away: 0 } });
    expect(settled).toEqual([{ matchId, rewritten: true }]);
  });

  it("asks one question and reads nothing for a match already held", async () => {
    await d.scoreMatch(matchId);
    await d.manager.awaitMatchInSync(matchId);
    const before = server.log.length;
    await d.manager.claimMatch(matchId);
    expect(server.log.slice(before).map((entry) => entry.table)).toEqual(["rpc:claim_match_scorer"]);
  });

  it("leaves the match to the device that got scoring first, and asks", async () => {
    await scoreOffline(2);
    server.hang("rpc:claim_match_scorer");
    d.goOnline();
    await waitFor(() => server.hungCount > 0, { message: "scoring asked for" });
    otherDeviceScores(4);
    server.releaseHung();
    await until("two-scores");
    expect(holder()).toBe("device-b");
    expectOneRecord(4);
    expect(await d.db.score_points.find({ selector: { match_id: matchId } }).exec()).toHaveLength(2);
  });

  it("doesn't give way to an answer from before the person chose to score here", async () => {
    await d.scoreMatch(matchId);
    const set = await d.startSet(matchId);
    await d.settle(matchId);
    server.setScorer(matchId, { deviceId: "device-b", name: "Sam" });
    server.hang("rpc:get_match_scorer");
    d.platform.foreground();
    await waitFor(() => server.hungCount > 0, { message: "asked who scores" });
    await d.manager.claimMatchOffline(matchId);
    await score(set.id, 1);
    server.releaseHung();
    await until("two-scores");
    expect(await d.db.score_points.find({ selector: { match_id: matchId } }).exec()).toHaveLength(1);
  });

  describe("one device alone", () => {
    const forced = () => vi.mocked(d.manager as any).requestClaim.mock.calls.filter(([, force]: [string, boolean]) => force);

    it("long without network uploads everything as it is, without taking anything or saying anything", async () => {
      vi.spyOn(d.manager as any, "requestClaim");
      await d.scoreMatch(matchId);
      const set = await d.startSet(matchId);
      await score(set.id, 2);
      await d.settle(matchId);
      d.goOffline();
      await score(set.id, 20, 3);
      await until("pending-force");
      const states: unknown[] = [];
      const watching = d.manager.tracked.get$().subscribe((matches) => states.push(matches[matchId]?.claim));
      d.goOnline();
      await d.settle(matchId);
      watching.unsubscribe();
      expect(await claimOf()).toBe("held");
      expect(states).not.toContain("settling");
      expect(forced()).toEqual([]);
      expect(settled.every(({ rewritten }) => !rewritten)).toBe(true);
      expectOneRecord(22);
      await expectServerEqualsDevice(d, matchId);
    });

    it.each([
      { what: "without a session", signedIn: false },
      { what: "with a session", signedIn: true },
    ])("notes once that it records without the server, however many uploads fail ($what)", async ({ signedIn }) => {
      await d.scoreMatch(matchId);
      const set = await d.startSet(matchId);
      await d.settle(matchId);
      const claims: unknown[] = [];
      const watching = d.manager.tracked.get$().subscribe((matches) => claims.push(matches[matchId].claim));
      d.signedIn = signedIn;
      d.goOffline();
      await score(set.id, 1);
      await until("pending-force");
      await holdsFor(() => claims.length <= 2, 500, "the tracked matches are written once");
      watching.unsubscribe();
      expect(claims).toEqual(["held", "pending-force"]);
    });

    it("uploads as soon as the server is found again, not one retry later", async () => {
      const RETRY_MS = 1000;
      await d.dispose();
      d = await suite.device({ syncOptions: { retryTime: RETRY_MS } });
      await d.signIn();
      await d.scoreMatch(matchId);
      d.online = false;
      const set = await d.startSet(matchId);
      await until("pending-force");
      const failures = () => server.log.filter((entry) => entry.table === "rpc:get_match_scorer" && entry.status !== 200).length;
      await waitFor(() => failures() > 0, { message: "a failed attempt" });
      d.online = true;
      const start = Date.now();
      await waitFor(() => !!server.row("sets", set.id), { message: "the set uploaded" });
      expect(Date.now() - start).toBeLessThan(1.6 * RETRY_MS);
    });

    it("whose upload was received but not answered is not taken for two devices", async () => {
      await d.scoreMatch(matchId);
      const set = await d.startSet(matchId);
      await d.settle(matchId);
      server.loseNextResponse("score_points", 2);
      server.loseNextResponse("player_stats", 1);
      await score(set.id, 4);
      await d.settle(matchId);
      expect(await d.manager.setAside.list()).toEqual([]);
      expectOneRecord(4);
    });

    // Redo has no button today; the rule must not wait for one to be right.
    it("keeps an event undone online and recorded again without network", async () => {
      await d.scoreMatch(matchId);
      const set = await d.startSet(matchId);
      const event = anEvent(matchId, set.id);
      await d.db.events.insert(event as any);
      await d.settle(matchId);
      await d.db.events.findOne(event.id).remove();
      await d.settle(matchId);
      expect(server.row("events", event.id)).toMatchObject({ _deleted: true });
      d.goOffline();
      await d.db.events.insert({ ...event, updated_at: new Date().toISOString() } as any);
      await until("pending-force");
      d.goOnline();
      await d.settle(matchId);
      expect(server.row("events", event.id)).toMatchObject({ _deleted: false });
      expect(await d.manager.setAside.list()).toEqual([]);
    });
  });

  describe("a match recorded without network that the server refuses afterwards", () => {
    const codes = async () =>
      Object.fromEntries((await d.pending.ofMatch(matchId)).map((entry) => [`${entry.table_name} ${entry.status}`, entry.error_code]));
    const goesQuiet = async () => {
      await d.settle(matchId);
      const asked = server.log.length;
      await holdsFor(() => server.log.length === asked, 300, "the server is not asked again");
    };

    it("because it was deleted: every row ends refused, with its reason", async () => {
      await d.scoreMatch(matchId);
      d.goOffline();
      const set = await d.startSet(matchId);
      await score(set.id, 3);
      await d.db.events.insert(anEvent(matchId, null) as any);
      await until("pending-force");
      server.hardDelete("matches", matchId);
      d.goOnline();
      await waitFor(async () => (await d.pending.count({ matchId, statuses: ["rejected"] })) === 8, { message: "all rows refused" });
      expect(await codes()).toMatchObject({ "sets rejected": "too_many_attempts", "score_points rejected": "parent_rejected" });
      await goesQuiet();
    });
  });

  describe("telling the device whose record was replaced", () => {
    it("is true once a point it shows was deleted by the kept record", async () => {
      await d.scoreMatch(matchId);
      const set = await d.startSet(matchId);
      await score(set.id, 2);
      await d.settle(matchId);
      server.setScorer(matchId, { deviceId: "device-b", name: "Sam" });
      d.platform.foreground();
      await until("lost");
      expect(await d.manager.wasReplaced(matchId)).toBe(false);
      const [first, second] = live("score_points");
      // The scoring device undid this one: that is no replacement.
      server.seed("score_points", { ...first, _deleted: true, updated_at: new Date(Date.now() + 1000).toISOString() });
      expect(await d.manager.wasReplaced(matchId)).toBe(false);
      server.seed("score_points", { ...second, _deleted: true });
      expect(await d.manager.wasReplaced(matchId)).toBe(true);
    });

    it("is true for a finished match, which is opened without asking for scoring", async () => {
      await d.scoreMatch(matchId);
      const set = await d.startSet(matchId);
      await score(set.id, 2);
      await d.db.matches.findOne(matchId).update({ $set: { status: "completed" } });
      await d.settle(matchId);
      for (const point of live("score_points")) server.seed("score_points", { ...point, _deleted: true });
      otherDeviceScores(5);
      await d.openMatch(matchId);
      await until("lost");
      expect(await d.manager.tracked.entry(matchId)).toMatchObject({ lostTo: { name: "Sam" } });
      expect(await d.manager.wasReplaced(matchId)).toBe(true);
      expect(await d.db.score_points.find({ selector: { match_id: matchId } }).exec(), "the points it shows").toHaveLength(5);
    });

    describe("when the other record is on the server before this device knows it lost scoring", () => {
      const reopen = async () => {
        await d.openMatch(matchId);
        await d.manager.awaitMatchInSync(matchId);
        await d.manager.claimMatch(matchId);
      };

      /** This device records two points; the other one then deletes them as they were, or undoes them. */
      async function pointsDeletedByOtherDevice(change: Row = {}): Promise<void> {
        await d.scoreMatch(matchId);
        const set = await d.startSet(matchId);
        await score(set.id, 2);
        await d.settle(matchId);
        for (const point of live("score_points")) server.seed("score_points", { ...point, _deleted: true, ...change });
        otherDeviceScores(5);
      }

      it.each([
        { how: "comes back to the foreground", learn: async () => d.platform.foreground() },
        { how: "opens the match again", learn: reopen },
      ])("is true when it $how, and until it scores the match again", async ({ learn }) => {
        await pointsDeletedByOtherDevice();
        await learn();
        await until("lost");
        expect(await d.manager.wasReplaced(matchId)).toBe(true);
        await d.openMatch(matchId);
        expect(await d.manager.wasReplaced(matchId), "opened again").toBe(true);

        expect(await d.manager.takeScoring(matchId)).toBe("reload");
        server.setScorer(matchId, { deviceId: "device-b", name: "Sam" });
        d.platform.foreground();
        await until("lost");
        expect(await d.manager.wasReplaced(matchId), "taken over again, nothing replaced").toBe(false);
      });

      it("is false when the other device only undid points", async () => {
        await pointsDeletedByOtherDevice({ updated_at: new Date(Date.now() + 1000).toISOString() });
        await reopen();
        await until("lost");
        expect(await d.db.score_points.find({ selector: { match_id: matchId } }).exec(), "the points it shows").toHaveLength(5);
        expect(await d.manager.wasReplaced(matchId)).toBe(false);
      });
    });
  });

  it("reads a match of more rows than the server gives at once", async () => {
    await d.openMatch(matchId);
    const theirs = otherDeviceScores(0);
    for (let n = 1; n <= 1100; n++) server.seed("player_stats", aPlayerStat(matchId, theirs.id));
    otherDeviceScores(1, { set: theirs });
    expect(await d.manager.takeScoring(matchId)).toBe("reload");
    expect((await d.db.player_stats.find({ selector: { match_id: matchId } }).exec()).length).toBe(1100);
  });
});
