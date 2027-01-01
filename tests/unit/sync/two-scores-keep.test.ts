import type { RxStorageInstance } from "rxdb";
import { describe, expect, it, vi } from "vitest";
import { SyncManager } from "@/lib/rxdb/sync/manager";
import { TrackedMatches } from "@/lib/rxdb/sync/tracked-matches";
import type { Fault, Row } from "../fakes/fake-supabase";
import { anEvent, aPlayerStat, aScorePoint, PLAYER_ID } from "../helpers/fixtures";
import { OtherDevice } from "../helpers/other-device";
import { expectServerEqualsDevice, testUser } from "../helpers/test-device";
import { holdsFor, sleep, waitFor } from "../helpers/wait";
import { CLAIM, REPLACE, setupTwoScores } from "./two-scores-helpers";

const HOLDER = "rpc:get_match_scorer";

/** What a person's choice does (SyncManager.keepScore), step by step, and when it is stopped at each of them. */
describe("keeping one of two scores", () => {
  const t = setupTwoScores();
  const lastSet = async () => (await t.liveHere("sets")).sort((a, b) => b.set_number - a.set_number)[0];

  describe("what the person reads", () => {
    it("both scores in numbers, who holds the other one, and the fuller one", async () => {
      await t.twoScores([5, 2], [4]);
      const scores = await t.read();
      expect(scores).toMatchObject({
        here: { sets: [{ number: 1, home: 3, away: 2 }, { number: 2, home: 1, away: 1 }], points: 7, statistics: 7, events: 0, incomplete: false },
        server: { sets: [{ number: 1, home: 2, away: 2 }], points: 4, statistics: 4, events: 0, holder: { deviceId: "device-b", name: "Sam" } },
        fuller: "here",
      });
      expect(Date.parse(scores.here.lastActionAt!)).toBeLessThanOrEqual(Date.now());
      expect((await t.read()).seen, "read again, the same").toBe(scores.seen);
    });

    it("equal ones: the server's is said to be the fuller", async () => {
      await t.twoScores([4], [4]);
      expect((await t.read()).fuller).toBe("server");
    });

    it("a match whose first download never finished here is never said to be the fuller", async () => {
      await t.twoScores([5], [2]);
      await t.d.manager.syncStates.set(t.matchId, "syncing");
      expect(await t.read()).toMatchObject({ here: { incomplete: true }, fuller: "server" });
    });

    it("throws when the server can't be read, having changed nothing", async () => {
      await t.twoScores([5], [2]);
      const both = await t.bothRecords();
      const { seen } = await t.read();
      t.d.goOffline();
      await expect(t.d.manager.readBothScores(t.matchId)).rejects.toThrow();
      for (const side of ["here", "server"] as const) await expect(t.d.manager.keepScore(t.matchId, side, seen)).rejects.toThrow();
      expect(await t.claimOf()).toBe("two-scores");
      expect(await t.bothRecords()).toEqual(both);
      expect(await t.setAside()).toEqual([]);
    });
  });

  describe("the server's", () => {
    it("this device's is put aside whole, then the match here is the server's; scoring stays with the other device", async () => {
      await t.partInTheMiddle();
      const both = await t.bothRecords();
      const removed = await t.d.db.events.storageInstance.findDocumentsById(
        (await t.d.pending.list({ tables: ["events"] })).map((entry) => entry.doc_id), true
      );
      expect(await t.keep("server")).toEqual({ kind: "kept" });
      expect(await t.d.manager.tracked.entry(t.matchId)).toMatchObject({ claim: "lost", lostTo: { name: "Sam" } });
      expect(t.holder()).toBe("device-b");
      expect(t.claims()).toBe(0);
      expect(t.writes()).toEqual([]);
      expect(await t.unsent()).toBe(0);
      await expectServerEqualsDevice(t.d, t.matchId);
      const [aside, ...more] = await t.setAside();
      expect(more).toEqual([]);
      expect(aside).toMatchObject({ match_id: t.matchId, user_id: "user-1", side: "here", summary: { points: 11 } });
      expect(aside.record.matches).toHaveLength(1);
      expect(aside.record.events.filter((row) => row._deleted), "removed rows too").toHaveLength(removed.filter((row) => row._deleted).length);
      await t.expectNothingLost(both);
      expect(t.settled).toEqual([{ matchId: t.matchId, rewritten: true }]);
    });

    it("this device is named: it goes on from it", async () => {
      await t.twoScores([5], [3]);
      t.server.setScorer(t.matchId, { deviceId: "device-a" });
      expect(await t.keep("server")).toEqual({ kind: "kept" });
      expect(await t.claimOf()).toBe("held");
      await t.d.recordRally(t.matchId, (await lastSet()).id, 4);
      await t.finishes([4]);
    });

    it("nobody is named: nobody scores until someone asks", async () => {
      await t.twoScores([5], [3]);
      t.server.editAsWebsite("matches", t.matchId, { scorer_device_id: null });
      expect(await t.keep("server")).toEqual({ kind: "kept" });
      expect(await t.claimOf()).toBeNull();
      expect(await t.d.manager.claimMatch(t.matchId)).toMatchObject({ claimed: true });
      expect(await t.pointsHere()).toHaveLength(3);
    });

    it("the same choice made twice puts one score aside", async () => {
      await t.twoScores([5], [3]);
      const { seen } = await t.read();
      const results = await Promise.all([t.d.manager.keepScore(t.matchId, "server", seen), t.d.manager.keepScore(t.matchId, "server", seen)]);
      expect(results).toEqual([{ kind: "kept" }, { kind: "kept" }]);
      expect(await t.setAside()).toHaveLength(1);
      expect(await t.d.manager.keepScore(t.matchId, "server", seen)).toEqual({ kind: "changed", scores: null });
    });

    it("a comment outside the sets, not sent yet, stays and is sent", async () => {
      await t.twoScores([5], [3]);
      const comment = anEvent(t.matchId, null);
      await t.d.db.events.insert(comment as any);
      await t.keep("server");
      expect(await t.d.db.events.findOne(comment.id).exec()).not.toBeNull();
      t.d.platform.foreground();
      await waitFor(() => !!t.server.row("events", comment.id), { message: "sent" });
    });

    it.each([
      ["here", async () => void (await t.d.recordRally(t.matchId, (await lastSet()).id, 6)), { here: { points: 6 } }],
      ["there", async (other: OtherDevice) => other.scoreOnline(), { server: { points: 4 } }],
    ])("a rally recorded %s since they looked: nothing is kept, and they see the new numbers", async (_, record, expected) => {
      const other = await t.twoScores([5], [3]);
      const { seen } = await t.read();
      await record(other);
      const both = await t.bothRecords();
      expect(await t.d.manager.keepScore(t.matchId, "server", seen)).toMatchObject({ kind: "changed", scores: expected });
      expect(await t.claimOf()).toBe("two-scores");
      expect(await t.bothRecords()).toEqual(both);
      expect(await t.setAside()).toEqual([]);
    });

    it("a rally recorded here while it is kept is either in what is put aside, or refused", async () => {
      await t.twoScores([5], [3]);
      const both = await t.bothRecords();
      const { seen } = await t.read();
      t.server.hang("score_points", (query) => query.op === "select");
      const keeping = t.d.manager.keepScore(t.matchId, "server", seen);
      await waitFor(() => t.server.hungCount > 0, { message: "the server read" });
      const { point } = await t.d.recordRally(t.matchId, (await lastSet()).id, 6);
      t.server.releaseHung();
      expect(await keeping).toMatchObject({ kind: "changed", scores: { here: { points: 6 } } });
      expect(await t.pointsHere()).toContain(point.id);
      await t.expectNothingLost(both);
    });

    describe("stopped", () => {
      type Stop = [string, () => { restore: () => void }];
      const failsOnce = (target: any, method: string, when: (...args: any[]) => boolean = () => true) => {
        const run = target[method].bind(target);
        let failed = false;
        const spy = vi.spyOn(target, method).mockImplementation(async (...args: any[]) => {
          if (failed || !when(...args)) return run(...args);
          failed = true;
          throw new Error("closed");
        });
        return { restore: () => spy.mockRestore() };
      };
      const storage = (table: string): RxStorageInstance<any, any, any> => (t.d.db as any)[table].storageInstance;
      const settles = (_rows: unknown, context: string) => context === "sync-settle";
      const stops: Stop[] = [
        ["as nothing can be written any more", () => failsOnce(t.d.manager.tracked, "setClaim", (_id, claim) => claim === "settling")],
        ["before the score is put aside", () => failsOnce(t.d.manager.setAside, "add")],
        ["before the entries are removed", () => failsOnce(t.d.pending, "removeUnchanged")],
        ["before the sets are written", () => failsOnce(storage("sets"), "bulkWrite", settles)],
        ["before the points are written", () => failsOnce(storage("score_points"), "bulkWrite", settles)],
        ["before the end is noted", () => failsOnce(t.d.manager.tracked, "setClaim", (_id, claim) => claim === "lost")],
      ];

      it.each(stops)("%s, then the app opened again: nothing is lost, and it is finished or asked again", async (_, stop) => {
        await t.partInTheMiddle();
        const both = await t.bothRecords();
        const { seen } = await t.read();
        const { restore } = stop();
        await expect(t.d.manager.keepScore(t.matchId, "server", seen)).rejects.toThrow();
        restore();
        await t.expectNothingLost(both);
        await t.reopenApp();
        await waitFor(async () => ["two-scores", "lost"].includes((await t.claimOf())!), { message: "asked again, or finished" });
        await t.expectNothingLost(both);
        if ((await t.claimOf()) === "two-scores") {
          expect((await t.bothRecords()).mine).toEqual(both.mine);
          await t.keep("server");
        }
        expect(await t.claimOf()).toBe("lost");
        await expectServerEqualsDevice(t.d, t.matchId);
        await t.expectNothingLost(both);
        expect((await t.setAside())[0].record.score_points.map((row) => row.id)).toEqual(expect.arrayContaining(both.mine.score_points));
      });
    });
  });

  describe("this device's", () => {
    it("the server's is put aside here, then this one takes its place in one call, and scoring with it", async () => {
      await t.partInTheMiddle();
      const both = await t.bothRecords();
      expect(await t.keep("here")).toEqual({ kind: "kept" });
      await t.finishes([10, 1]);
      expect(t.server.row("matches", t.matchId)).toMatchObject({ home_score: 1, scorer_device_id: "device-a" });
      expect(t.live("events")).toHaveLength(1);
      expect(t.calls().map((call) => call.status)).toEqual([200]);
      expect(t.writes(), "nothing row by row").toEqual([]);
      expect(t.claims()).toBe(1);
      expect(t.settled).toEqual([{ matchId: t.matchId, rewritten: false }]);
      const [aside, ...more] = await t.setAside();
      expect(more).toEqual([]);
      expect(aside).toMatchObject({ side: "server", summary: { points: 7, sets: [{ number: 1 }, { number: 2 }] } });
      await t.expectNothingLost(both);
    });

    it("180 rallies against 160, on a slow network", async () => {
      await t.twoScores([45, 45, 45, 45], [40, 40, 40, 40]);
      t.server.latencyMs = 60;
      expect(await t.keep("here")).toEqual({ kind: "kept" });
      t.server.latencyMs = 0;
      await t.finishes([45, 45, 45, 45]);
      expect(t.calls()).toHaveLength(1);
    }, 40_000);

    it("a score that goes less far can be kept too: the person chose", async () => {
      await t.twoScores([2], [9]);
      const both = await t.bothRecords();
      await t.keep("here");
      await t.finishes([2]);
      await t.expectNothingLost(both);
    });

    it("a device already named doesn't take scoring again", async () => {
      await t.twoScores([5], [3]);
      t.server.setScorer(t.matchId, { deviceId: "device-a" });
      await t.keep("here");
      expect(t.claims()).toBe(0);
      await t.finishes([5]);
    });

    it("keeps the place set on the website, and the players added late on both sides", async () => {
      await t.recordOffline([5]);
      await t.d.db.matches.findOne(t.matchId).update({ $set: { home_score: 1, home_available_players: [PLAYER_ID, "late-here"] } });
      await t.otherRecord([3]);
      t.server.editAsWebsite("matches", t.matchId, { location: "Main gym", away_score: 1, home_available_players: [PLAYER_ID, "late-there"] });
      t.d.goOnline();
      await t.until("two-scores");
      await t.keep("here");
      await t.until("held");
      await t.d.settle(t.matchId);
      expect(t.server.row("matches", t.matchId)).toMatchObject({ location: "Main gym", home_score: 1, away_score: 0 });
      expect([...t.server.row("matches", t.matchId)!.home_available_players].sort()).toEqual([PLAYER_ID, "late-here", "late-there"].sort());
      await t.d.manager.awaitMatchInSync(t.matchId);
      await expectServerEqualsDevice(t.d, t.matchId);
    });

    it("without a set left here, it can't be: the server refuses it, and nothing changes", async () => {
      await t.twoScores([2], [3]);
      for (const table of ["score_points", "player_stats", "sets"] as const) {
        for (const row of await t.liveHere(table)) await t.d.db[table].findOne(row.id).remove();
      }
      await expect(t.keep("here")).rejects.toThrow();
      expect(t.onServer()).toHaveLength(3);
      expect(await t.claimOf()).toBe("two-scores");
    });

    describe("a server without the function", () => {
      it("says so before taking scoring: the other device goes on", async () => {
        const other = await t.twoScores([5], [3]);
        const both = await t.bothRecords();
        t.server.dropFunction("replace_match_record");
        await expect(t.keep("here")).rejects.toMatchObject({ reason: { code: "server_outdated" } });
        expect(t.claims()).toBe(0);
        expect(t.holder()).toBe("device-b");
        expect(await t.claimOf()).toBe("two-scores");
        expect(await t.bothRecords()).toEqual(both);
        expect(await t.setAside()).toEqual([]);
        await other.scoreOnline();
        // The server's score can still be kept.
        expect(await t.keep("server")).toEqual({ kind: "kept" });
      });
    });

    it.each([
      ["here", async () => void (await t.d.recordRally(t.matchId, (await lastSet()).id, 6)), { here: { points: 6 } }],
      ["there", async (other: OtherDevice) => other.scoreOnline(), { server: { points: 4 } }],
    ])("a rally recorded %s since they looked: nothing is kept, scoring isn't taken, and they see the new numbers", async (_, record, expected) => {
      const other = await t.twoScores([5], [3]);
      const { seen } = await t.read();
      await record(other);
      expect(await t.d.manager.keepScore(t.matchId, "here", seen)).toMatchObject({ kind: "changed", scores: expected });
      expect(t.claims()).toBe(0);
      expect(t.calls()).toEqual([]);
      expect(await t.setAside()).toEqual([]);
    });

    it("a rally the other device sent as scoring was taken: nothing is replaced, and they see it", async () => {
      const other = await t.twoScores([5], [3]);
      const { seen } = await t.read();
      t.server.hang(CLAIM);
      const keeping = t.d.manager.keepScore(t.matchId, "here", seen);
      await waitFor(() => t.server.hungCount > 0, { message: "scoring asked for" });
      await other.scoreOnline();
      t.server.releaseHung();
      expect(await keeping).toMatchObject({ kind: "changed", scores: { server: { points: 4, holder: { deviceId: "device-b" } } } });
      expect(await t.claimOf()).toBe("two-scores");
      expect(t.onServer()).toHaveLength(4);
      expect(await t.keep("here")).toEqual({ kind: "kept" });
      await t.finishes([5]);
    });

    it("what is recorded, or undone, here meanwhile is kept and uploads one by one afterwards", async () => {
      const [setId] = await t.recordOffline([5]);
      await t.otherRecord([3]);
      t.d.goOnline();
      await t.until("two-scores");
      const { seen } = await t.read();
      // Not the question whether the function exists, which comes first.
      t.server.hang(REPLACE, (call) => (call as any).params.p_seen !== "");
      const keeping = t.d.manager.keepScore(t.matchId, "here", seen);
      await waitFor(() => t.server.hungCount > 0, { message: "the score on its way" });
      await t.d.recordRally(t.matchId, setId, 6);
      await t.d.db.score_points.findOne({ selector: { match_id: t.matchId, point_number: 5 } }).remove();
      t.server.releaseHung();
      expect(await keeping).toEqual({ kind: "kept" });
      await t.until("held");
      await t.d.settle(t.matchId);
      expect(t.live("score_points").map((point) => point.point_number).sort()).toEqual([1, 2, 3, 4, 6]);
      await expectServerEqualsDevice(t.d, t.matchId);
      expect(t.calls()).toHaveLength(1);
    });

    describe("refused", () => {
      type Refusal = [string, () => void, () => void];
      const refusals: Refusal[] = [
        ["rls", () => t.server.ignoreWrites("score_points", () => true), () => t.server.heedWrites("score_points")],
        ["not_stored", () => t.server.setTrigger("sets", (row) => ({ ...row, home_score: 0 })), () => t.server.dropTrigger("sets")],
        ["reference_missing", () => t.server.hardDelete("team_members", PLAYER_ID), () => t.server.seed("team_members", { id: PLAYER_ID, name: "Back" })],
      ];

      it.each(refusals)("%s: the reason is given, both scores stay, and nothing is sent again without a press", async (code, refuse, accept) => {
        await t.twoScores([5], [3]);
        const both = await t.bothRecords();
        refuse();
        await expect(t.keep("here")).rejects.toMatchObject({ reason: { code } });
        expect(await t.claimOf()).toBe("two-scores");
        expect(await t.bothRecords()).toEqual(both);
        expect(await t.d.pending.count({ matchId: t.matchId, statuses: ["rejected"] })).toBe(0);
        const calls = t.calls().length;
        t.d.platform.foreground();
        await t.reopenApp();
        await holdsFor(() => t.calls().length === calls && t.writes().length === 0, 250, "nothing sent");
        accept();
        expect(await t.keep("here")).toEqual({ kind: "kept" });
        await t.finishes([5]);
      });

      it.each<Fault>(["network", "server-error", "deadlock", "jwt-expired", "statement-timeout", "timeout"])("%s on the call: thrown, nothing changed, and one more press works", async (fault) => {
        await t.twoScores([5], [3]);
        const both = await t.bothRecords();
        const { seen } = await t.read();
        t.server.onRpc = (name) => {
          if (name !== "claim_match_scorer") return;
          t.server.onRpc = null;
          t.server.failNextOn(REPLACE, fault);
        };
        await expect(t.d.manager.keepScore(t.matchId, "here", seen)).rejects.toThrow();
        expect(await t.claimOf()).toBe("two-scores");
        expect(await t.bothRecords()).toEqual(both);
        await holdsFor(() => t.calls().length === 1, 150, "not called again");
        expect(await t.keep("here")).toEqual({ kind: "kept" });
        await t.finishes([5]);
      });
    });

    describe("stopped", () => {
      const requests = [
        ["the first reading", HOLDER, "before"],
        ["taking scoring", CLAIM, "before"],
        ["taking scoring", CLAIM, "after"],
        ["the call", REPLACE, "before"],
        ["the call", REPLACE, "after"],
      ] as const;

      /** The device loses the network right before this request, or after it was carried out. */
      async function cut(target: string, when: "before" | "after"): Promise<void> {
        const { seen } = await t.read();
        const name = target.slice("rpc:".length);
        let isProbed = target !== REPLACE;
        if (when === "after") {
          t.server.onRpc = (rpc, { code }: any) => {
            if (rpc !== name) return;
            if (!isProbed) return void (isProbed = true);
            t.server.onRpc = null;
            t.d.goOffline();
          };
          if (isProbed) t.server.loseNextResponse(target);
          else t.server.onRpc = (rpc, response) => {
            if (rpc === "claim_match_scorer" && response.status === 200) {
              t.server.loseNextResponse(REPLACE);
              t.server.onRpc = (next) => next === name && t.d.goOffline();
            }
          };
        } else {
          t.server.onRpc = (rpc) => {
            const previous = { [HOLDER]: "replace_match_record", [CLAIM]: "get_match_scorer", [REPLACE]: "claim_match_scorer" }[target];
            if (rpc !== previous) return;
            t.server.onRpc = null;
            if (target === REPLACE) t.server.failNextOn(REPLACE, "network");
            else t.d.goOffline();
          };
        }
        await expect(t.d.manager.keepScore(t.matchId, "here", seen)).rejects.toThrow();
        t.server.onRpc = null;
        t.server.clearFaults();
        t.d.goOffline();
      }

      it.each(requests.flatMap((request) => [[...request, "at once"], [...request, "in the app opened again"]] as const))("%s (%s, %s), back %s: asked again, or finished if the server has it", async (_, target, when, back) => {
        await t.partInTheMiddle();
        const both = await t.bothRecords();
        await cut(target, when);
        await t.expectNothingLost(both);
        expect(await t.claimOf()).toBe("two-scores");
        expect((await t.bothRecords()).mine, "this device's score").toEqual(both.mine);
        // Scoring goes on meanwhile.
        await t.d.recordRally(t.matchId, (await lastSet()).id, 2);
        const calls = t.calls().length;
        if (back === "in the app opened again") {
          await t.d.manager.destroy();
          t.d.goOnline();
          await t.reopenApp();
        } else t.d.goOnline();
        const isDone = target === REPLACE && when === "after";
        if (isDone) await t.until("held");
        else await holdsFor(async () => (await t.claimOf()) === "two-scores", 200, "waits for the person");
        expect(t.calls(), "never called by itself").toHaveLength(calls);
        if (!isDone) expect(await t.keep("here")).toEqual({ kind: "kept" });
        await t.finishes([10, 2]);
        await t.expectNothingLost(both);
      });

      it("before the server's score is put aside here: scoring isn't taken", async () => {
        await t.twoScores([5], [3]);
        const both = await t.bothRecords();
        vi.spyOn(t.d.manager.setAside, "add").mockRejectedValueOnce(new Error("storage full"));
        await expect(t.keep("here")).rejects.toThrow("storage full");
        expect(t.holder()).toBe("device-b");
        expect(t.calls()).toEqual([]);
        expect(await t.bothRecords()).toEqual(both);
      });

      // Seen as endless calls: the server had the score, this device failed to note it, and sent it again and again.
      it.each(["uploadedTogether", "markNeverUploaded"] as const)("as this device notes what was sent (%s): the server is not called again", async (method) => {
        await t.twoScores([5], [3]);
        vi.spyOn(t.d.pending, method).mockRejectedValueOnce(new Error("page closed"));
        await expect(t.keep("here")).rejects.toThrow("page closed");
        expect(t.calls()).toHaveLength(1);
        await t.reopenApp();
        await t.finishes([5]);
        expect(t.calls()).toHaveLength(1);
      });

      it("an old event without details doesn't make it fail after the server took it", async () => {
        const [setId] = await t.recordOffline([5]);
        const { details: _details, ...event } = anEvent(t.matchId, setId);
        await t.d.db.events.insert(event as any);
        await t.otherRecord([3]);
        t.d.goOnline();
        await t.until("two-scores");
        expect(await t.keep("here")).toEqual({ kind: "kept" });
        await t.finishes([5]);
        expect(t.calls()).toHaveLength(1);
        expect(t.live("events")).toHaveLength(1);
      });

      it("by signing out: it waits for the same person", async () => {
        await t.twoScores([5], [3]);
        const both = await t.bothRecords();
        const { seen } = await t.read();
        t.server.hang(CLAIM);
        const keeping = t.d.manager.keepScore(t.matchId, "here", seen).catch(() => null);
        await waitFor(() => t.server.hungCount > 0, { message: "scoring asked for" });
        await t.d.manager.setUser(null);
        t.server.releaseHung();
        await keeping;
        await t.d.manager.setUser(testUser("user-2"));
        await sleep(100);
        await t.expectNothingLost(both);
        await t.d.manager.setUser(null);
        await t.d.signIn();
        if ((await t.claimOf()) === "two-scores" && (await t.d.manager.readBothScores(t.matchId))) await t.keep("here");
        await t.finishes([5]);
      });
    });

    describe("a row the other device was still sending, written after the call", () => {
      /** Written right after each of the first `times` calls that succeed. */
      function late(times: number, row: () => [string, Row]): { table: string; id: string }[] {
        const written: { table: string; id: string }[] = [];
        t.server.onRpc = (name, { status }) => {
          if (name !== "replace_match_record" || status !== 200 || written.length === times) return;
          const [table, values] = row();
          t.server.seed(table, values);
          written.push({ table, id: values.id });
        };
        return written;
      }

      it.each(["a point of the set that was removed", "a statistic of the set that was removed", "a point of the set both have"])("%s: put aside too, then replaced by a second call", async (kind) => {
        const other = await t.partInTheMiddle();
        const [shared, theirs] = other.rows.sets;
        const [written] = [late(1, () => {
          if (kind.startsWith("a statistic")) return ["player_stats", aPlayerStat(t.matchId, theirs.id)];
          return ["score_points", aScorePoint(t.matchId, (kind.endsWith("removed") ? theirs : shared).id, 11)];
        })];
        expect(await t.keep("here")).toEqual({ kind: "kept" });
        await t.finishes([10, 1]);
        expect(t.calls().map((call) => call.status)).toEqual([200, 200]);
        const [{ table, id }] = written;
        expect(t.server.row(table, id)).toMatchObject({ _deleted: true });
        const aside = await t.setAside();
        expect(aside.some(({ record }) => (record as any)[table].some((row: Row) => row.id === id && !row._deleted))).toBe(true);
      });

      it("three calls at most for one press, then it says so, and the person can press again", async () => {
        const other = await t.twoScores([5], [3]);
        const written = late(3, () => ["player_stats", aPlayerStat(t.matchId, other.rows.sets[0].id)]);
        await expect(t.keep("here")).rejects.toThrow();
        expect(t.calls()).toHaveLength(3);
        expect(await t.claimOf()).toBe("two-scores");
        await holdsFor(() => t.calls().length === 3, 150, "not called by itself");
        expect(await t.keep("here")).toEqual({ kind: "kept" });
        await t.finishes([5]);
        const kept = (await t.setAside()).flatMap(({ record }) => record.player_stats.map((row) => row.id));
        for (const { id } of written) expect(kept).toContain(id);
      });

      it("a comment outside the sets stays, without a second call", async () => {
        await t.twoScores([5], [3]);
        const [written] = [late(1, () => ["events", anEvent(t.matchId, null)])];
        await t.keep("here");
        await t.finishes([5]);
        expect(t.server.row("events", written[0].id)).toMatchObject({ _deleted: false });
        expect(t.calls()).toHaveLength(1);
      });
    });
  });

  describe("in a tab that doesn't lead", () => {
    it.each(["here", "server"] as const)("works the same (%s)", async (side) => {
      await t.twoScores([5], [3]);
      const both = await t.bothRecords();
      vi.spyOn(t.d.db, "isLeader").mockReturnValue(false);
      expect(await t.keep(side)).toEqual({ kind: "kept" });
      expect(t.onServer()).toHaveLength(side === "here" ? 5 : 3);
      await t.expectNothingLost(both);
    });
  });

  describe("with a second tab open", () => {
    /** Another tab of the same app: its own manager on the same storage. */
    async function secondTab(): Promise<SyncManager> {
      const { db, pending, platform } = t.d;
      const client = t.server.client({ online: () => t.d.online, userName: "Alex" });
      const tab = new SyncManager({ db, client, platform: platform.platform, pending, waitForLeadership: false, retryTime: 50 });
      await tab.setUser(testUser());
      return tab;
    }

    it("a rally it records just before nobody can write any more isn't dropped", async () => {
      await t.twoScores([4], [3]);
      const { seen } = await t.read();
      const set = await lastSet();
      const real = TrackedMatches.prototype.setClaim;
      let point = "";
      vi.spyOn(TrackedMatches.prototype, "setClaim").mockImplementation(async function (this: TrackedMatches, ...args) {
        if (args[1] === "settling" && !point) point = (await t.d.recordRally(t.matchId, set.id, 5)).point.id;
        return real.apply(this, args);
      });
      expect(await t.d.manager.keepScore(t.matchId, "server", seen)).toMatchObject({ kind: "changed" });
      expect(point).not.toBe("");
      expect(await t.pointsHere()).toContain(point);
      expect(await t.claimOf()).toBe("two-scores");
    });

    it.each(["before its claim", "during its claim"])("only one of two opposite choices applies: the other is stopped %s", async (when) => {
      await t.twoScores([4], [3]);
      const both = await t.bothRecords();
      const tab = await secondTab();
      const { seen } = await t.read();
      let goOn: () => void = () => t.server.releaseHung();
      let isStopped = () => t.server.hungCount > 0;
      if (when === "during its claim") t.server.hang(CLAIM);
      else {
        const waiting = new Promise<void>((resolve) => (goOn = resolve));
        const add = t.d.manager.setAside.add.bind(t.d.manager.setAside);
        let stored = false;
        isStopped = () => stored;
        vi.spyOn(t.d.manager.setAside, "add").mockImplementation(async (score) => {
          await add(score);
          stored = true;
          await waiting;
        });
      }
      const here = t.d.manager.keepScore(t.matchId, "here", seen).catch((error) => error);
      await waitFor(isStopped, { message: "stopped" });
      const shown = (await tab.readBothScores(t.matchId))!;
      expect(await tab.keepScore(t.matchId, "server", shown.seen)).toEqual({ kind: "kept" });
      goOn();
      expect(await here).not.toEqual({ kind: "kept" });
      await sleep(100);
      expect(t.onServer(), "the score kept").toEqual(both.theirs.score_points);
      expect(t.calls()).toEqual([]);
      if (when === "before its claim") expect(t.holder(), "nor is scoring taken").toBe("device-b");
      await t.expectNothingLost(both);
      await tab.destroy();
    });
  });

  describe("what was put aside", () => {
    it("stays after closing the app, signing out, another account and 14 days", async () => {
      await t.twoScores([5], [3]);
      await t.keep("server");
      const before = await t.setAside();
      await t.d.manager.tracked.remove(t.matchId);
      await t.reopenApp();
      await t.d.manager.setUser(null);
      await t.d.manager.setUser(testUser("user-2"));
      await t.d.openMatch(t.matchId);
      expect(await t.setAside()).toEqual(before);
      expect(before[0].record.score_points).toHaveLength(5);
    });
  });
});
