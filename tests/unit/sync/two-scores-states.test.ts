import { describe, expect, it, vi } from "vitest";
import { matchReplicationIdentifier } from "@/lib/rxdb/sync/match-sync";
import { toDocState, writeAssumedStates } from "@/lib/rxdb/sync/replication-meta";
import { readLocalRecord } from "@/lib/rxdb/sync/settlement";
import { TrackedMatches } from "@/lib/rxdb/sync/tracked-matches";
import type { Row } from "../fakes/fake-supabase";
import { aPlayerStat, aScorePoint, aSet, anEvent, evenScore, seedServerMatch, USER_ID } from "../helpers/fixtures";
import { OtherDevice } from "../helpers/other-device";
import { expectServerEqualsDevice, testUser } from "../helpers/test-device";
import { holdsFor, sleep, waitFor } from "../helpers/wait";
import { daysAgo, leaveRescuableMatch } from "./manager-helpers";
import { CLAIM, ids, setupTwoScores, TABLES, type BothRecords } from "./two-scores-helpers";

/** The states of a match two devices may have scored: .claude/docs/04-offline-sync.md, one test per transition. */
describe("a match two devices may have scored", () => {
  const t = setupTwoScores();
  const forced = () => vi.mocked(t.d.manager as any).requestClaim.mock.calls.filter(([, force]: [string, boolean]) => force);
  /** What a message from the server does: the tables are read again, and nothing else is asked. */
  const pull = () => (t.d.manager as any).matches.get(t.matchId).reSync();
  const nobodyScores = () => t.server.editAsWebsite("matches", t.matchId, { scorer_device_id: null });

  describe("scored without reaching the server (pending-force)", () => {
    it("the server names this device: its rows upload one by one, with no question", async () => {
      await t.d.scoreMatch(t.matchId);
      t.d.goOffline();
      await t.d.recordSets(t.matchId, [4]);
      await t.until("pending-force");
      t.d.goOnline();
      await t.finishes([4]);
      expect(t.calls()).toEqual([]);
      expect(t.asked).toEqual([]);
      expect(await t.setAside()).toEqual([]);
    });

    it("nobody is named and nobody else recorded: claimed without force, then uploaded", async () => {
      vi.spyOn(t.d.manager as any, "requestClaim");
      await t.recordOffline([4]);
      t.d.goOnline();
      await t.finishes([4]);
      expect(forced()).toEqual([]);
      expect(t.asked).toEqual([]);
    });

    it("nobody is named, and the server has another record: a person chooses", async () => {
      await t.recordOffline([4]);
      await t.otherRecord([3]);
      nobodyScores();
      const both = await t.bothRecords();
      t.d.goOnline();
      await t.until("two-scores");
      await waitFor(() => t.asked.length === 1, { message: "asked" });
      expect(await t.bothRecords()).toEqual(both);
      expect(t.writes()).toEqual([]);
    });

    it("nobody is named, the claim's answer is lost: still asked", async () => {
      await t.recordOffline([4]);
      await t.otherRecord([3]);
      nobodyScores();
      t.server.loseNextResponse(CLAIM);
      t.d.goOnline();
      await t.until("two-scores");
      expect(t.writes()).toEqual([]);
    });

    it("another device is named: a person chooses, and nothing moves meanwhile", async () => {
      vi.spyOn(t.d.manager as any, "requestClaim");
      await t.recordOffline([5]);
      await t.otherRecord([3]);
      const both = await t.bothRecords();
      t.d.goOnline();
      await t.until("two-scores");
      await waitFor(() => !t.d.manager.isTracking(t.matchId), { message: "replications stopped" });
      expect((await t.d.manager.tracked.entry(t.matchId))?.lostTo).toMatchObject({ deviceId: "device-b", name: "Sam" });
      await sleep(200);
      expect(await t.bothRecords()).toEqual(both);
      expect(t.holder()).toBe("device-b");
      expect(forced()).toEqual([]);
      expect(t.calls()).toEqual([]);
      expect(t.writes()).toEqual([]);
    });

    it("nothing was recorded here: it shows the other device's score", async () => {
      await t.recordOffline([]);
      await t.otherRecord([3]);
      t.d.goOnline();
      await t.until("lost");
      await waitFor(async () => (await t.pointsHere()).length === 3, { message: "the other score here" });
      expect(t.asked).toEqual([]);
    });
  });

  describe("another device is named", () => {
    async function heldWithAnUnsentRow(): Promise<void> {
      await t.d.scoreMatch(t.matchId);
      const [setId] = await t.d.recordSets(t.matchId, [3]);
      await t.d.settle(t.matchId);
      for (const table of ["sets", "player_stats", "score_points"]) t.server.hang(table, (query) => query.op !== "select");
      await t.d.recordRally(t.matchId, setId, 4);
      t.server.setScorer(t.matchId, { deviceId: "device-b", name: "Sam" });
    }

    it.each([
      ["a refused row", async () => t.server.releaseHung()],
      ["the next resume", async () => t.d.platform.foreground()],
      ["the answer to a claim", async () => void (await t.d.manager.claimMatch(t.matchId))],
    ])("%s tells it, with a row unsent here: a person chooses, and the row stays", async (_, learn) => {
      await heldWithAnUnsentRow();
      await learn();
      await t.until("two-scores");
      t.server.releaseHung();
      await waitFor(() => t.asked.length === 1, { message: "asked once" });
      expect(await t.pointsHere()).toHaveLength(4);
      expect(await t.unsent()).toBeGreaterThan(0);
      expect(t.onServer()).toHaveLength(3);
      expect((await t.read()).here.points).toBe(4);
    });

    it.each([
      ["the next resume", async () => t.d.platform.foreground()],
      ["the answer to a claim", async () => void (await t.d.manager.claimMatch(t.matchId))],
    ])("%s tells it, with nothing unsent: this one only shows the match", async (_, learn) => {
      await t.d.scoreMatch(t.matchId);
      await t.d.recordSets(t.matchId, [3]);
      await t.d.settle(t.matchId);
      const other = new OtherDevice(t.server, t.matchId);
      await other.takeScoring();
      await other.scoreOnline();
      await learn();
      await t.until("lost");
      await waitFor(async () => (await t.pointsHere()).length === 4, { message: "the other device's point" });
      await waitFor(() => !t.d.manager.isTracking(t.matchId), { message: "replications stopped" });
      await expect(t.d.startSet(t.matchId, { set_number: 2 })).rejects.toMatchObject({ reason: "scoring-moved" });
      expect(t.asked).toEqual([]);
    });

    it("a row undone here at that moment is unsent too", async () => {
      await t.d.scoreMatch(t.matchId);
      await t.d.recordSets(t.matchId, [3]);
      await t.d.settle(t.matchId);
      t.server.hang("score_points", (query) => query.op !== "select");
      await t.d.db.score_points.findOne({ selector: { match_id: t.matchId, point_number: 3 } }).remove();
      t.server.setScorer(t.matchId, { deviceId: "device-b" });
      t.d.platform.foreground();
      await t.until("two-scores");
      expect(await t.pointsHere()).toHaveLength(2);
      expect(t.onServer()).toHaveLength(3);
    });

    // The answer to a push was lost: the entry is there, the server has the row.
    it("the row unsent here is on the server just the same: there is nothing to choose", async () => {
      await t.d.scoreMatch(t.matchId);
      const set = await t.d.startSet(t.matchId);
      await t.d.settle(t.matchId);
      t.server.setScorer(t.matchId, { deviceId: "device-b" });
      await t.d.pending.markPending("sets", (await t.d.db.sets.findOne(set.id).exec())!.toJSON() as any);
      t.d.platform.foreground();
      await t.until("lost");
      expect(await t.unsent()).toBe(0);
      expect(t.asked).toEqual([]);
      expect(await t.setAside()).toEqual([]);
    });
  });

  // Half of the other score would enter this one.
  describe("rows of the server this device doesn't know (M2)", () => {
    it("don't enter a score of this device before it asked who scores", async () => {
      await t.d.scoreMatch(t.matchId);
      const [setId] = await t.d.recordSets(t.matchId, [3]);
      await t.d.settle(t.matchId);
      // Refused, so unsent here.
      t.server.denyWrites("score_points", (row) => row.point_number === 4);
      await t.d.recordRally(t.matchId, setId, 4);
      await waitFor(async () => (await t.d.pending.count({ matchId: t.matchId })) === 1, { message: "one point unsent" });
      const other = new OtherDevice(t.server, t.matchId);
      await other.takeScoring();
      await other.recordSets([2]).insert("sets", other.rows.sets.at(-1)!);
      for (const point of other.rows.score_points.slice(-2)) await other.insert("score_points", point);
      const seen: unknown[] = [];
      const watching = t.d.db.sets.find({ selector: { match_id: t.matchId } }).$.subscribe((sets) => seen.push(sets.length));
      pull();
      await t.until("two-scores");
      await sleep(150);
      watching.unsubscribe();
      expect(new Set(seen)).toEqual(new Set([1]));
      expect(await t.pointsHere()).toHaveLength(4);
      expect(await t.read()).toMatchObject({ here: { points: 4 }, server: { points: 5 } });
    });

    it("nor when nothing is unsent here: it asks first, then shows the other score whole", async () => {
      await t.d.scoreMatch(t.matchId);
      await t.d.recordSets(t.matchId, [3]);
      await t.d.settle(t.matchId);
      await t.otherRecord([5]);
      pull();
      await t.until("lost");
      await waitFor(async () => (await t.pointsHere()).length === 5, { message: "the other score" });
      await expectServerEqualsDevice(t.d, t.matchId);
    });

    it("an edit made on the website comes in while this device scores", async () => {
      await t.d.scoreMatch(t.matchId);
      await t.d.recordSets(t.matchId, [2]);
      await t.d.settle(t.matchId);
      t.server.editAsWebsite("matches", t.matchId, { location: "Main gym" });
      pull();
      await waitFor(async () => (await t.d.db.matches.findOne(t.matchId).exec())!.location === "Main gym", { message: "the edit here" });
      expect(await t.claimOf()).toBe("held");
    });
  });

  describe("the person takes scoring", () => {
    it("with something unsent here: nothing is taken, they choose first", async () => {
      await t.twoScores([5], [3]);
      expect(await t.d.manager.takeScoring(t.matchId)).toBe("two-scores");
      expect(t.holder()).toBe("device-b");
      expect(t.claims()).toBe(0);
      expect(await t.claimOf()).toBe("two-scores");
    });

    it("with something unsent since a moment, before anything told this device: same", async () => {
      await t.recordOffline([5]);
      await t.otherRecord([3]);
      t.d.online = true;
      expect(await t.d.manager.takeScoring(t.matchId)).toBe("two-scores");
      expect(t.holder()).toBe("device-b");
      expect(await t.pointsHere()).toHaveLength(5);
    });

    it("with nothing unsent: they go on from the server's score", async () => {
      await t.d.openMatch(t.matchId);
      await t.otherRecord([3]);
      expect(await t.d.manager.takeScoring(t.matchId)).toBe("reload");
      expect(await t.claimOf()).toBe("held");
      expect(t.holder()).toBe("device-a");
      await t.d.recordRally(t.matchId, (await t.liveHere("sets"))[0].id, 4);
      await t.finishes([4]);
    });

    it("with rows the server has just the same: nothing to choose, they go on from the server's score", async () => {
      await t.otherRecord([3]);
      await t.d.openMatch(t.matchId);
      await waitFor(async () => (await t.pointsHere()).length === 3, { message: "the match here" });
      const [set] = await t.liveHere("sets");
      await t.d.pending.markPending("sets", set as any);
      expect(await t.d.manager.takeScoring(t.matchId)).toBe("reload");
      expect(t.holder()).toBe("device-a");
      expect(await t.unsent()).toBe(0);
    });
  });

  it("claimed with nothing unsent: the match here becomes the server's first", async () => {
    await t.d.openMatch(t.matchId);
    await t.otherRecord([3]);
    nobodyScores();
    expect(await t.d.manager.claimMatch(t.matchId)).toMatchObject({ claimed: true });
    expect(await t.claimOf()).toBe("held");
    expect(await t.pointsHere()).toEqual(t.onServer());
  });

  it.each([["foreground"], ["restart"]])("a takeover whose answer was lost is finished (%s)", async (how) => {
    await t.d.scoreMatch(t.matchId);
    await t.d.settle(t.matchId);
    await t.otherRecord([3]);
    t.d.platform.foreground();
    await t.until("lost");
    t.server.loseNextResponse(CLAIM);
    await expect(t.d.manager.takeScoring(t.matchId)).rejects.toThrow();
    expect(t.holder()).toBe("device-a");
    expect(await t.claimOf()).toBe("lost");
    if (how === "foreground") t.d.platform.foreground();
    else await t.reopenApp();
    await t.until("held");
    expect(await t.pointsHere()).toEqual(t.onServer());
  });

  describe("an interrupted settlement (settling)", () => {
    it("with nothing unsent is finished at the next start", async () => {
      await t.d.openMatch(t.matchId);
      await t.otherRecord([3]);
      await t.d.manager.tracked.setClaim(t.matchId, "settling");
      await expect(t.d.startSet(t.matchId)).rejects.toMatchObject({ reason: "scoring-moved" });
      await t.reopenApp();
      await t.until("lost");
      expect(await t.pointsHere()).toEqual(t.onServer());
    });

    it("with something unsent asks the person again", async () => {
      await t.twoScores([5], [3]);
      const both = await t.bothRecords();
      await t.d.manager.tracked.setClaim(t.matchId, "settling");
      await t.reopenApp();
      await t.until("two-scores");
      expect(await t.bothRecords()).toEqual(both);
    });
  });

  describe("two scores", () => {
    it("scoring goes on here, and nothing is sent nor received", async () => {
      const other = await t.twoScores([5], [3]);
      const [set] = await t.liveHere("sets");
      await t.d.recordRally(t.matchId, set.id, 6);
      await other.scoreOnline();
      t.d.platform.foreground();
      await sleep(200);
      expect(await t.pointsHere()).toHaveLength(6);
      expect(t.onServer()).toHaveLength(4);
      expect(t.writes()).toEqual([]);
      expect(t.d.manager.isTracking(t.matchId)).toBe(false);
      expect(await t.read()).toMatchObject({ here: { points: 6 }, server: { points: 4 }, fuller: "here" });
    });

    it("makes nothing else wait: another match opens and is scored while the server doesn't answer about this one", async () => {
      await t.twoScores([5], [3]);
      const another = seedServerMatch(t.server);
      t.server.hang("score_points", (query) => query.op === "select");
      const reading = t.d.manager.readBothScores(t.matchId);
      await waitFor(() => t.server.hungCount > 0, { message: "the scores being read" });
      t.server.hang("score_points", () => false);
      expect(await t.d.openMatch(another)).toBe(true);
      expect(await t.d.manager.claimMatch(another)).toMatchObject({ claimed: true });
      t.server.releaseHung();
      expect(await reading).toMatchObject({ here: { points: 5 } });
    });

    it("is asked once, not at each resume", async () => {
      await t.twoScores([5], [3]);
      for (let n = 0; n < 3; n++) {
        t.d.platform.foreground();
        await sleep(60);
      }
      expect(t.asked).toHaveLength(1);
    });

    it("the server has this device's score and names it: the answer was lost, and the rest uploads one by one", async () => {
      await t.twoScores([5], [3]);
      const server = t.server;
      server.loseNextResponse("rpc:replace_match_record");
      // The probe goes first and isn't a success: only the real call's answer is lost.
      await expect(t.keep("here")).rejects.toThrow();
      expect(await t.claimOf()).toBe("two-scores");
      const [set] = await t.liveHere("sets");
      await t.d.recordRally(t.matchId, set.id, 6);
      const calls = t.calls().length;
      t.d.platform.foreground();
      await t.finishes([6]);
      expect(t.calls()).toHaveLength(calls);
      expect(await t.d.manager.readBothScores(t.matchId)).toBeNull();
    });

    it("nothing here differs from the server's any more: nothing to choose", async () => {
      await t.twoScores([2], [1]);
      // Undone here, one by one, until nothing is left.
      for (const table of ["score_points", "player_stats", "sets"] as const) {
        for (const row of await t.liveHere(table)) await t.d.db[table].findOne(row.id).remove();
      }
      expect(await t.read()).toMatchObject({ here: { points: 0, sets: [] } });
      await t.d.pending.collection.find().remove(); // as if each removal had been known to be sent
      expect(await t.d.manager.readBothScores(t.matchId)).toBeNull();
      expect(await t.claimOf()).toBe("lost");
      expect(await t.pointsHere()).toEqual(t.onServer());
    });

    describe("is never forgotten", () => {
      const stays = async (both: BothRecords) => {
        expect(await t.claimOf()).toBe("two-scores");
        expect((await t.bothRecords()).mine).toEqual(both.mine);
        expect(await t.unsent()).toBeGreaterThan(0);
      };

      it("closing the app, signing out, and another account signing in on the device", async () => {
        await t.twoScores([5], [3]);
        const both = await t.bothRecords();
        await t.reopenApp();
        await stays(both);
        await t.d.manager.setUser(null);
        await t.d.manager.setUser(testUser("user-2"));
        await t.d.openMatch(t.matchId);
        await t.d.manager.claimMatch(t.matchId).catch(() => undefined);
        expect((await t.d.manager.tracked.entry(t.matchId))?.userId).toBe(USER_ID);
        // The other account can't choose for the one that recorded it.
        expect(await t.d.manager.readBothScores(t.matchId)).toBeNull();
        await stays(both);
        await t.d.signIn();
        expect(await t.read()).toMatchObject({ here: { points: 5 } });
      });

      it("14 days without opening it, and a match deleted or archived on the server", async () => {
        await t.twoScores([5], [3]);
        const both = await t.bothRecords();
        await t.d.manager.tracked.track(t.matchId, USER_ID, daysAgo(15));
        await t.reopenApp();
        await stays(both);
        await t.d.manager.forgetMatch(t.matchId);
        await stays(both);
      });

      it("entries that were refused before count too", async () => {
        await t.twoScores([5], [3]);
        for (const entry of await t.d.pending.list({ matchId: t.matchId })) {
          await t.d.pending.reject(entry.table_name, { id: entry.doc_id, match_id: t.matchId }, { kind: "permanent", code: "rls" }, { neverUploaded: true });
        }
        await t.d.manager.tracked.track(t.matchId, USER_ID, daysAgo(15));
        await t.reopenApp();
        await t.d.manager.forgetMatch(t.matchId);
        expect(await t.claimOf()).toBe("two-scores");
        expect(await t.read()).toMatchObject({ here: { points: 5 } });
      });
    });
  });

  it("a lost match nobody is named for any more isn't taken at a resume: only the person takes it back", async () => {
    await t.d.scoreMatch(t.matchId);
    await t.d.settle(t.matchId);
    await new OtherDevice(t.server, t.matchId).takeScoring();
    t.d.platform.foreground();
    await t.until("lost");
    nobodyScores();
    const claims = t.claims();
    t.d.platform.foreground();
    await holdsFor(async () => t.claims() === claims && (await t.claimOf()) === "lost" && t.holder() === null, 200, "scoring is nobody's");
  });

  it("a lost match has nothing unsent: after 14 days it is only no longer tracked", async () => {
    await t.d.scoreMatch(t.matchId);
    await t.d.recordSets(t.matchId, [3]);
    await t.d.settle(t.matchId);
    t.server.setScorer(t.matchId, { deviceId: "device-b" });
    t.d.platform.foreground();
    await t.until("lost");
    await t.d.manager.tracked.track(t.matchId, USER_ID, daysAgo(10));
    await t.reopenApp();
    expect(await t.claimOf()).toBe("lost");
    await t.d.manager.tracked.track(t.matchId, USER_ID, daysAgo(15));
    await t.reopenApp();
    await waitFor(async () => (await t.claimOf()) === undefined, { message: "no longer tracked" });
    expect(await t.pointsHere()).toHaveLength(3);
    expect(t.onServer()).toHaveLength(3);
  });

  describe("left by an older version of the app", () => {
    async function supersededScore(): Promise<void> {
      await t.recordOffline([4]);
      await t.otherRecord([3]);
      await t.d.manager.destroy();
      const tracked = new TrackedMatches(t.d.db);
      await tracked.setClaim(t.matchId, "lost", null);
      for (const doc of await t.d.pending.collection.find().exec()) {
        await doc.incrementalPatch({ status: "superseded", error_code: "scorer_mismatch" });
      }
    }

    it.each([["online", true], ["offline", false]])("a score put aside as superseded is one to choose, %s, without a word", async (_, online) => {
      await supersededScore();
      const both = await t.bothRecords();
      await t.reopenApp();
      if (online) t.d.goOnline();
      await t.until("two-scores");
      await sleep(150);
      expect(await t.d.pending.count({ matchId: t.matchId, statuses: ["superseded"] })).toBe(0);
      expect(await t.bothRecords()).toEqual(both);
      expect(t.asked).toEqual([]);
      if (online) expect(await t.read()).toMatchObject({ here: { points: 4 }, server: { points: 3 } });
    });

    it("a point put aside in a set that is nowhere any more: refused in the end, and the person can save it in a file, or discard it", async () => {
      await t.d.scoreMatch(t.matchId);
      await t.d.recordSets(t.matchId, [2]);
      await t.d.settle(t.matchId);
      t.d.goOffline();
      const set = await t.d.startSet(t.matchId, { set_number: 2 });
      await t.d.recordRally(t.matchId, set.id, 1);
      await t.d.manager.destroy();
      // Closed while that version was taking the other score: the set is removed, and what was in it is left.
      await t.d.db.sets.findOne(set.id).remove();
      const [removed] = await t.d.db.sets.storageInstance.findDocumentsById([set.id], true);
      await writeAssumedStates(t.d.db, t.d.db.sets as any, matchReplicationIdentifier("sets", t.matchId), [toDocState(removed)]);
      for (const doc of await t.d.pending.collection.find().exec()) {
        if (doc.table_name === "sets" || doc.table_name === "matches") await doc.remove();
        else await doc.incrementalPatch({ status: "superseded", error_code: "scorer_mismatch" });
      }
      await t.reopenApp();
      t.d.goOnline();
      await waitFor(async () => (await t.d.pending.count({ matchId: t.matchId, statuses: ["rejected"] })) === 2, { message: "both refused" });
      expect(await t.claimOf(), "the match goes on").toBe("held");

      await t.d.settle(t.matchId);
      t.d.goOffline();
      const stored = async () => ({
        rows: (await readLocalRecord(t.d.db, t.d.pending, t.matchId)).rows,
        entries: await t.d.pending.ofMatch(t.matchId),
        tracked: await t.d.manager.tracked.get(),
        aside: await t.setAside(),
      });
      const before = await stored();
      t.server.log.length = 0;
      const file = await t.d.manager.refusedScore(t.matchId);
      expect(file).toMatchObject({ match_id: t.matchId, user_id: USER_ID, side: "here" });
      const refused = before.entries.map((entry) => entry.doc_id).sort();
      const { score_points, player_stats, sets } = file!.record;
      expect(ids([...score_points, ...player_stats].filter((row) => row.set_id === set.id) as any)).toEqual(refused);
      expect(sets.find((row) => row.id === set.id), "removed rows too").toMatchObject({ _deleted: true });
      for (const table of ["matches", ...TABLES] as const) {
        expect(ids(file!.record[table] as any), table).toEqual(ids(before.rows[table] as any));
      }
      expect(await stored(), "it only reads").toEqual(before);
      expect(t.server.log).toEqual([]);
      t.d.goOnline();

      expect(await t.d.manager.discardRejected(t.matchId)).toBe(2);
      expect(await t.d.manager.refusedScore(t.matchId), "nothing refused any more").toBeNull();
      expect(await t.unsent()).toBe(0);
      await expectServerEqualsDevice(t.d, t.matchId);
    });

    it("unsent rows without a claim meet nobody else's work: they upload when the match is opened to score", async () => {
      const { point } = await leaveRescuableMatch(t.d, t.matchId);
      await t.d.pending.markPending("score_points", point as any, { insert: true });
      await t.d.scoreMatch(t.matchId);
      await t.d.settle(t.matchId);
      expect(t.server.row("score_points", point.id)).toBeDefined();
      expect(t.asked).toEqual([]);
    });

    it.each([["nobody", null], ["another device", "device-b"]])("unsent rows without a claim, a score of another device there, %s named: a person chooses", async (_, deviceId) => {
      await t.d.openMatch(t.matchId);
      t.d.goOffline();
      await t.otherRecord([3]);
      if (deviceId) t.server.setScorer(t.matchId, { deviceId });
      else nobodyScores();
      // An older version wrote whatever the claim was.
      await t.d.manager.tracked.remove(t.matchId);
      await t.d.recordSets(t.matchId, [1]);
      await t.d.manager.tracked.track(t.matchId, USER_ID);
      const both = await t.bothRecords();
      t.d.goOnline();
      await t.until("two-scores");
      expect(await t.bothRecords()).toEqual(both);
      expect(t.writes()).toEqual([]);
    });
  });

  describe("the rows of the other device, whatever they look like", () => {
    // S-C: this device knows them as removed, and has nothing left to send about them.
    it("one this device knows as removed, live again on the server, is the other device's work", async () => {
      const other = await t.otherRecord([10]);
      await other.scoreOnline();
      const point = t.live("score_points").find((row) => row.point_number === 11)!;
      const put = (table: string, id: string, patch: Row) => t.server.seed(table, { ...t.server.row(table, id)!, ...patch });
      put("score_points", point.id, { _deleted: true });
      put("player_stats", point.player_stat_id, { _deleted: true });
      put("sets", point.set_id, evenScore(10));
      await t.d.openMatch(t.matchId);
      await waitFor(async () => (await t.pointsHere()).length === 10, { message: "the match here" });
      t.d.goOffline();
      await t.d.manager.claimMatchOffline(t.matchId);
      put("score_points", point.id, { _deleted: false });
      put("player_stats", point.player_stat_id, { _deleted: false });
      put("sets", point.set_id, evenScore(11));
      nobodyScores();
      for (let n = 11; n <= 14; n++) await t.d.recordRally(t.matchId, point.set_id, n);
      t.d.goOnline();
      await t.until("two-scores");
      expect(await t.read()).toMatchObject({ here: { points: 14 }, server: { points: 11 } });
      // Named by the server, this device is still not told that it has nothing to choose.
      t.server.setScorer(t.matchId, { deviceId: "device-a" });
      expect(await t.d.manager.readBothScores(t.matchId)).not.toBeNull();
      expect(t.server.row("score_points", point.id)).toMatchObject({ _deleted: false });
      expect(t.writes()).toEqual([]);
    });

    // S-A: this device read the match while the other one was uploading its statistics.
    it("the ones uploaded after this device read the match stay", async () => {
      const other = await t.otherRecord([20]);
      const [set] = other.rows.sets;
      await t.d.openMatch(t.matchId);
      await waitFor(async () => (await t.pointsHere()).length === 20, { message: "the match here" });
      t.d.goOffline();
      await t.d.manager.claimMatchOffline(t.matchId);
      const later = Array.from({ length: 15 }, () => aPlayerStat(t.matchId, set.id));
      for (const stat of later) await other.insert("player_stats", { ...stat, _deleted: false });
      await t.d.recordRally(t.matchId, set.id, 21);
      t.d.goOnline();
      await t.until("two-scores");
      await sleep(100);
      expect(t.live("player_stats")).toHaveLength(35);
      expect(await t.read()).toMatchObject({ here: { statistics: 21, points: 21 }, server: { statistics: 35, points: 20 } });
    });

    // S-B and M1: the other way round, this device was uploading.
    it("a device cut in the middle of its upload keeps what it hadn't sent", async () => {
      await t.d.scoreMatch(t.matchId);
      t.d.goOffline();
      const [setId] = await t.d.recordSets(t.matchId, [20]);
      for (let n = 0; n < 10; n++) await t.d.db.player_stats.insert(aPlayerStat(t.matchId, setId, { result: "good" }) as any);
      await t.until("pending-force");
      let sent = 0;
      t.server.hang("player_stats", (query) => query.op === "insert" && query.headers["x-device-id"] === "device-a" && ++sent > 10);
      t.d.goOnline();
      await waitFor(() => t.live("score_points").length === 20 && t.live("player_stats").length === 10, { message: "a part uploaded" });
      const other = new OtherDevice(t.server, t.matchId);
      await other.takeScoring();
      await other.scoreOnline();
      t.server.releaseHung();
      await t.until("two-scores");
      await sleep(100);
      expect(await t.liveHere("player_stats")).toHaveLength(30);
      expect(t.live("player_stats")).toHaveLength(11);
      expect(await t.read()).toMatchObject({ here: { statistics: 30, points: 20 }, server: { statistics: 11, points: 21 } });
    });
  });

  describe("comments and events outside the sets", () => {
    it("are kept from both sides, sent on their own, and are no reason to choose", async () => {
      await t.d.scoreMatch(t.matchId);
      await t.d.recordSets(t.matchId, [2]);
      await t.d.settle(t.matchId);
      t.d.goOffline();
      const mine = anEvent(t.matchId, null, { comment: "mine" });
      await t.d.db.events.insert(mine as any);
      await t.until("pending-force");
      const theirs = t.server.seed("events", anEvent(t.matchId, null, { comment: "theirs" }));
      t.server.setScorer(t.matchId, { deviceId: "device-b" });
      t.d.goOnline();
      await t.until("lost");
      await waitFor(() => !!t.server.row("events", mine.id), { message: "sent" });
      await waitFor(async () => (await t.d.db.events.findOne(theirs.id).exec()) !== null, { message: "received" });
      expect(t.asked).toEqual([]);
    });

    it("are sent while a score waits for the choice", async () => {
      await t.twoScores([3], [2]);
      const mine = anEvent(t.matchId, null);
      await t.d.db.events.insert(mine as any);
      t.d.platform.foreground();
      await waitFor(() => !!t.server.row("events", mine.id), { message: "sent" });
      expect(await t.claimOf()).toBe("two-scores");
      expect(await t.read()).toMatchObject({ here: { events: 0 }, server: { events: 0 } });
    });
  });

  it("a person who may not score the match keeps every row, and never takes scoring", async () => {
    vi.spyOn(t.d.manager as any, "requestClaim");
    await t.recordOffline([4]);
    await t.otherRecord([2]);
    t.server.hideFromUpdates("matches", () => true);
    const both = await t.bothRecords();
    t.d.goOnline();
    await t.until("two-scores");
    await holdsFor(async () => t.holder() === "device-b", 200, "the other device keeps scoring");
    expect(forced()).toEqual([]);
    await expect(t.keep("here")).rejects.toThrow();
    expect(await t.claimOf()).toBe("two-scores");
    expect(await t.bothRecords()).toEqual(both);
    expect(t.holder()).toBe("device-b");
    // The other score can still be kept.
    expect(await t.keep("server")).toEqual({ kind: "kept" });
    expect(await t.claimOf()).toBe("lost");
    await t.expectNothingLost(both);
  });

  it("nor does it get the rows of the other score beside its own when nobody is named", async () => {
    await t.recordOffline([4]);
    await t.otherRecord([2]);
    // Of a table with nothing unsent here: RxDB doesn't make its download wait for an upload.
    t.server.seed("events", anEvent(t.matchId, t.live("sets")[0].id));
    nobodyScores();
    t.server.hideFromUpdates("matches", () => true);
    const both = await t.bothRecords();
    // The exit rule's answer takes its time.
    t.server.hang("events", (query) => "columns" in query && query.columns !== "*");
    t.d.goOnline();
    await waitFor(() => t.server.hungCount > 0, { message: "the exit rule asking" });
    await sleep(150);
    t.server.releaseHung();
    await t.until("two-scores");
    expect(await t.bothRecords()).toEqual(both);
    expect(await t.keep("server")).toEqual({ kind: "kept" });
    await t.expectNothingLost(both);
  });

  it("an event recorded without details is stored here when it comes from the server", async () => {
    const other = await t.otherRecord([2]);
    t.server.seed("events", { ...anEvent(t.matchId, other.rows.sets[0].id), details: null });
    await t.d.openMatch(t.matchId);
    await waitFor(async () => (await t.liveHere("events")).length === 1, { message: "the event here" });
  });

  it("a point of a set the other device removed isn't one more score", async () => {
    const gone = t.server.seed("sets", { ...aSet(t.matchId), _deleted: true });
    t.server.seed("score_points", aScorePoint(t.matchId, gone.id, 1));
    await t.recordOffline([3]);
    t.d.goOnline();
    await t.until("held");
    await t.d.settle(t.matchId);
    expect(t.asked).toEqual([]);
  });
});
