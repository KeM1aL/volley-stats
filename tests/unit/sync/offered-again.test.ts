import { getComposedPrimaryKeyOfDocumentData } from "rxdb";
import { RxReplicationState } from "rxdb/plugins/replication";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toLocalRow } from "@/lib/rxdb/sync/helper";
import { SyncManager } from "@/lib/rxdb/sync/manager";
import { matchReplicationIdentifier } from "@/lib/rxdb/sync/match-sync";
import { SETTLE_GRACE_MS } from "@/lib/rxdb/sync/pending-changes";
import * as replicationMeta from "@/lib/rxdb/sync/replication-meta";
import type { ClaimState } from "@/lib/rxdb/sync/tracked-matches";
import { MATCH_COLLECTIONS, type MatchCollectionName } from "@/lib/rxdb/sync/types";
import { aScorePoint } from "../helpers/fixtures";
import { OtherDevice } from "../helpers/other-device";
import { testUser } from "../helpers/test-device";
import { sleep, waitFor } from "../helpers/wait";
import { setupTwoScores } from "./two-scores-helpers";

/**
 * RxDB goes on from the time of the last row it offered for sending. Here this device's clock was ten minutes ahead then,
 * and was corrected with the app closed: what is recorded since has an earlier time.
 */
describe("rows recorded after this device's clock was set back", () => {
  const t = setupTwoScores();
  const AHEAD_MS = 600_000;
  let setId: string;

  const metaOf = (table: MatchCollectionName) => (t.d.manager as any).matches.get(t.matchId).states.get(table).metaInstance;
  const upId = (instance: any) => getComposedPrimaryKeyOfDocumentData(instance.schema, { itemId: "up", isCheckpoint: "1" } as any);
  const checkpoint = async (instance: any) => (await instance.findDocumentsById([upId(instance)], false))[0];

  async function clockWasAhead(): Promise<void> {
    for (const table of MATCH_COLLECTIONS) {
      const instance = metaOf(table);
      const previous = await checkpoint(instance);
      if (!previous) continue; // Nothing was ever offered.
      const { id, lwt } = previous.checkpointData;
      const _rev = `${Number(previous._rev.split("-")[0]) + 1}-ahead`;
      const document = { ...previous, _rev, checkpointData: { id, lwt: lwt + AHEAD_MS }, _meta: { lwt: previous._meta.lwt + 1 } };
      expect((await instance.bulkWrite([{ previous, document }], "test")).error).toEqual([]);
    }
  }
  const close = () => t.d.manager.destroy();

  /** Three points are on the server; two more were recorded without network, in an app opened and closed since. */
  beforeEach(async () => {
    await t.d.scoreMatch(t.matchId);
    [setId] = await t.d.recordSets(t.matchId, [3]);
    await t.d.settle(t.matchId);
    await clockWasAhead();
    await close();
    t.d.goOffline();
    await t.reopenApp();
    for (const n of [4, 5]) await t.d.recordRally(t.matchId, setId, n);
    expect(t.onServer()).toHaveLength(3);
    expect(await t.unsent()).toBe(5);
  });

  it("are sent at the next start, and nothing stays listed as unsent", async () => {
    await close();
    t.d.goOnline();
    await t.reopenApp();
    await t.finishes([5]);
    expect(t.asked).toEqual([]);
  });

  /** Where the uploads go on from, per table, as RxDB will read it. */
  async function checkpoints(): Promise<Record<string, unknown>> {
    await waitFor(() => MATCH_COLLECTIONS.every((table) => metaOf(table)), { message: "the replications started" });
    return Object.fromEntries(
      await Promise.all(MATCH_COLLECTIONS.map(async (table) => [table, (await checkpoint(metaOf(table)))?.checkpointData]))
    );
  }

  /** The write that lets these tables' rows be offered again fails, or never happens. */
  function cutIn(tables: readonly MatchCollectionName[]) {
    const storage = t.d.db.storage;
    const open = storage.createStorageInstance.bind(storage);
    const cut: string[] = [];
    const spy = vi.spyOn(storage, "createStorageInstance").mockImplementation(async (params: any) => {
      const instance = await open(params);
      const write = instance.bulkWrite.bind(instance);
      const names = await Promise.all(
        tables.map(async (table) => `rx-replication-meta-${await t.d.db.hashFunction(`${table}-${matchReplicationIdentifier(table, t.matchId)}`)}`)
      );
      instance.bulkWrite = async (rows: any, context: string) => {
        if (context === "sync-offer-again" && names.includes(params.collectionName)) {
          cut.push(params.collectionName);
          throw new Error("the app is gone");
        }
        return write(rows, context);
      };
      return instance as any;
    });
    return { cut, restore: () => spy.mockRestore() };
  }

  describe("with the app closed", () => {
    /** The app goes away before its replications start. */
    async function closedBeforeTheStart(): Promise<void> {
      await close();
      t.d.goOnline();
      const start = vi.spyOn(RxReplicationState.prototype, "start").mockResolvedValue(undefined);
      await t.reopenApp();
      await waitFor(() => start.mock.contexts.filter((state: any) => state.push).length === MATCH_COLLECTIONS.length, { message: "about to start" });
      await close();
      start.mockRestore();
      expect(t.onServer()).toHaveLength(3);
      expect(await t.pointsHere()).toHaveLength(5);
      expect(await t.unsent()).toBe(5);
    }

    it("once they were to be offered, before anything started: sent at the next start", async () => {
      await closedBeforeTheStart();
      await t.reopenApp();
      await t.finishes([5]);
    });

    it("when this was done for some of the tables only: sent at the next start", async () => {
      const { cut, restore } = cutIn(["score_points", "sets"]);
      await closedBeforeTheStart();
      expect(cut).toHaveLength(2);
      restore();
      await t.reopenApp();
      await t.finishes([5]);
    });
  });

  it("a failure to offer them keeps nothing else from being sent, and is made up for at the next start", async () => {
    const { cut, restore } = cutIn(MATCH_COLLECTIONS);
    await close();
    t.d.goOnline();
    await t.reopenApp();
    await waitFor(() => cut.length === 3, { message: "the three tables failed" });
    const { point } = await t.d.recordRally(t.matchId, setId, 6);
    await waitFor(() => !!t.server.row("score_points", point.id), { message: "the next point" });
    expect(t.onServer()).toHaveLength(4);
    restore();
    await close();
    await t.reopenApp();
    await t.finishes([6]);
  });

  it("only go back to the first of them, and not once this is over", async () => {
    await close();
    t.d.goOnline();
    t.server.log.length = 0;
    await t.reopenApp();
    await t.finishes([5]);
    expect(t.writes().map((entry) => `${entry.op} ${entry.table}`).sort()).toEqual([
      "insert player_stats",
      "insert player_stats",
      "insert score_points",
      "insert score_points",
      "update sets",
    ]);
    // Recorded with the right time: RxDB finds it by itself.
    await close();
    t.d.goOffline();
    await t.reopenApp();
    const before = await checkpoints();
    await t.d.recordRally(t.matchId, setId, 6);
    await close();
    await t.reopenApp();
    expect(await checkpoints()).toEqual(before);
  });

  it("a change the server refused isn't among them: it waits for the person, and isn't sent again at each start", async () => {
    await close();
    t.server.denyWrites("sets", () => true);
    t.d.goOnline();
    await t.reopenApp();
    const isRefused = async () => (await t.d.pending.count({ matchId: t.matchId, statuses: ["rejected"] })) === 1;
    await waitFor(isRefused, { message: "the refused score" });
    await t.d.settle(t.matchId);
    t.server.log.length = 0;
    await close();
    await t.reopenApp();
    await t.d.settle(t.matchId);
    await sleep(150);
    expect(t.writes()).toEqual([]);
    expect(await isRefused()).toBe(true);
  });

  it.each(["the clock was set back", "a write never landed"])("a refused change offered again with an older row isn't sent without a press, nor over a later one of the website (%s)", async (why) => {
    await close();
    t.d.goOnline();
    await t.reopenApp();
    await t.finishes([5]);
    const [first, second] = await t.liveHere("score_points");
    const change = (id: string) => t.d.db.score_points.findOne(id).update({ $set: { away_score: 20 } });
    t.server.denyWrites("score_points", (row) => row.id === second.id);
    await change(second.id);
    await waitFor(async () => (await t.d.pending.get("score_points", second.id))?.status === "rejected", { message: "refused" });
    await t.d.settle(t.matchId);
    if (why === "the clock was set back") {
      await clockWasAhead();
      await close();
      t.d.goOffline();
      await t.reopenApp();
      await change(first.id);
      // Changed again after it, as far as RxDB can tell: the refused one is offered too.
      await touch(t.d.db.score_points, second.id);
      await close();
      t.d.goOnline();
    } else {
      await close();
      await t.d.pending.markPending("score_points", { ...first, updated_at: new Date().toISOString() } as any);
    }
    t.server.allowWrites("score_points");
    t.server.seed("score_points", { ...t.server.row("score_points", second.id)!, away_score: 9, updated_at: new Date().toISOString() });
    t.server.log.length = 0;
    await t.reopenApp();
    if (why === "the clock was set back") await waitFor(() => t.server.row("score_points", first.id)!.away_score === 20, { message: "the other change" });
    await sleep(200);
    expect(t.server.row("score_points", second.id)!.away_score).toBe(9);
    expect(t.writes()).toHaveLength(why === "the clock was set back" ? 1 : 0);
    expect((await t.d.pending.get("score_points", second.id))?.status).toBe("rejected");
    // The person presses "Try again".
    await t.d.manager.retryRejected(t.matchId);
    await waitFor(() => t.server.row("score_points", second.id)!.away_score === 20, { message: "sent once asked" });
  });

  describe("with two tabs", () => {
    /** Another tab of the same app on the same storage, which replicates once `lead` was called. */
    async function waitingTab() {
      let lead: () => void = () => undefined;
      const leads = new Promise<boolean>((resolve) => (lead = () => resolve(true)));
      const { db, pending, platform } = t.d;
      Object.defineProperty(db, "multiInstance", { value: true, configurable: true, writable: true });
      vi.spyOn(db, "waitForLeadership").mockReturnValue(leads);
      const client = t.server.client({ online: () => t.d.online, userName: "Alex" });
      const tab = new SyncManager({ db, client, platform: platform.platform, pending, waitForLeadership: true, retryTime: 50 });
      await tab.setUser(testUser());
      return { tab, lead };
    }
    let tab: SyncManager | undefined;
    afterEach(async () => {
      await tab?.destroy();
      tab = undefined;
      (t.d.db as any).multiInstance = false;
    });

    it("the one that waits leaves alone where the uploads of the one that leads go on from, then does it itself", async () => {
      const before = await checkpoints();
      const waiting = await waitingTab();
      tab = waiting.tab;
      await waitFor(() => !!tab?.isTracking(t.matchId), { message: "the match in the second tab" });
      await sleep(150);
      expect(await checkpoints()).toEqual(before);
      await close();
      t.d.goOnline();
      waiting.lead();
      await waitFor(async () => (await t.unsent()) === 0, { message: "all of it sent" });
      t.expectOneWholeRecord([5]);
    });

    it("the one that waited takes over: what the other one left unsent goes, recorded after both were open too", async () => {
      await close();
      await t.reopenApp();
      const waiting = await waitingTab();
      tab = waiting.tab;
      await waitFor(() => !!tab?.isTracking(t.matchId), { message: "the match in the second tab" });
      for (const n of [6, 7]) await t.d.recordRally(t.matchId, setId, n);
      await clockWasAhead();
      await close();
      t.d.goOnline();
      waiting.lead();
      await waitFor(async () => (await t.unsent()) === 0, { message: "all of it sent" });
      t.expectOneWholeRecord([7]);
    });
  });

  it("aren't offered under a second account, and go once the first one is back", async () => {
    await close();
    t.d.goOnline();
    await t.d.restart();
    t.server.log.length = 0;
    const offered = vi.spyOn(replicationMeta, "offerAgain");
    await t.d.signIn(testUser("user-2"));
    await t.d.openMatch(t.matchId);
    await sleep(200);
    expect(offered).not.toHaveBeenCalled();
    expect(t.writes()).toEqual([]);
    expect(await t.unsent()).toBe(5);
    await t.reopenApp();
    await t.finishes([5]);
  });

  describe("when another device took the match meanwhile", () => {
    const CLAIMS: ClaimState[] = ["held", "pending-force", "lost", "settling", "two-scores"];

    it.each(CLAIMS)("nothing of them leaves, and the person is asked (%s)", async (claim) => {
      await close();
      const other = new OtherDevice(t.server, t.matchId);
      await other.takeScoring();
      await other.scoreOnline();
      const both = await t.bothRecords();
      await t.d.manager.tracked.setClaim(t.matchId, claim);
      t.d.goOnline();
      t.server.log.length = 0;
      await t.reopenApp();
      await t.until("two-scores");
      await sleep(200);
      expect(t.writes()).toEqual([]);
      expect(t.calls()).toEqual([]);
      expect(await t.bothRecords()).toEqual(both);
      await t.read();
    });

    it.each(["held", "pending-force"] as const)("same when the server still names this device, and has a row it never took in (%s)", async (claim) => {
      await close();
      t.server.seed("score_points", { ...aScorePoint(t.matchId, setId, 4), _deleted: false });
      const both = await t.bothRecords();
      await t.d.manager.tracked.setClaim(t.matchId, claim);
      t.d.goOnline();
      t.server.log.length = 0;
      await t.reopenApp();
      await t.until("two-scores");
      await sleep(200);
      expect(t.writes()).toEqual([]);
      expect(await t.bothRecords()).toEqual(both);
    });

    it("one that is taken once the first row is on its way: the next ones stay, and the person is asked", async () => {
      await close();
      t.d.goOnline();
      t.server.log.length = 0;
      let taken = false;
      t.server.onWrite = (_count, query) => {
        if (taken || query.table.startsWith("rpc:")) return;
        taken = true;
        t.server.seed("matches", { ...t.server.row("matches", t.matchId)!, scorer_device_id: "device-b", scorer_claimed_at: new Date().toISOString() });
      };
      await t.reopenApp();
      await t.until("two-scores");
      expect(t.writes().filter((entry) => entry.status < 300)).toHaveLength(1);
      expect(await t.pointsHere()).toHaveLength(5);
      // Five when the replications were stopped before the answer to the first one.
      expect(await t.unsent()).toBeGreaterThanOrEqual(4);
    });
  });

  describe("that the server has already, changed there since", () => {
    /** Past the time an entry waits for when the server's version took the place of the row it was for. */
    async function wasLongAgo(): Promise<void> {
      for (const entry of await t.d.pending.collection.find().exec()) {
        await entry.incrementalPatch({ updated_at: new Date(Date.now() - SETTLE_GRACE_MS - 1000).toISOString() });
      }
    }
    const later = () => new Date(Date.now() + 1000).toISOString();

    it("a new row whose answer was lost, corrected since: the correction stays, here and there", async () => {
      await close();
      await wasLongAgo();
      const [point] = (await t.liveHere("score_points")).filter((row) => row.point_number === 4);
      t.server.seed("score_points", { ...point, _deleted: false, away_score: 9, updated_at: later() });
      t.d.goOnline();
      await t.reopenApp();
      await t.d.settle(t.matchId);
      expect(t.server.row("score_points", point.id)!.away_score).toBe(9);
      expect((await t.d.db.score_points.findOne(point.id).exec())!.away_score).toBe(9);
      expect(await t.unsent()).toBe(0);
      expect(t.onServer()).toHaveLength(5);
    });

    it("the match row, its score sent with the answer lost, its date corrected since: both stay", async () => {
      await t.d.db.matches.findOne(t.matchId).update({ $set: { home_score: 1 } });
      await close();
      const date = "2031-05-06T10:00:00.000Z";
      t.server.seed("matches", { ...t.server.row("matches", t.matchId)!, home_score: 1, date, updated_at: later() });
      t.d.goOnline();
      await t.reopenApp();
      await t.finishes([5]);
      expect(Date.parse(t.server.row("matches", t.matchId)!.date)).toBe(Date.parse(date));
      expect(t.server.row("matches", t.matchId)!.home_score).toBe(1);
    });

    it("a copy of it, of which nothing is unsent, whose download was never noted: the server's version is taken", async () => {
      await close();
      const point = aScorePoint(t.matchId, setId, 6);
      await storeCopy(t.d.db.score_points, point);
      t.server.seed("score_points", { ...point, _deleted: false, away_score: 9 });
      t.server.log.length = 0;
      t.d.goOnline();
      await t.reopenApp();
      await t.d.settle(t.matchId);
      await waitFor(async () => (await t.d.db.score_points.findOne(point.id).exec())?.away_score === 9, { message: "the server's version" });
      expect(t.server.row("score_points", point.id)!.away_score).toBe(9);
      expect(t.writes().filter((entry) => entry.table === "score_points")).toHaveLength(2);
    });
  });
});

/** Moves the row behind the others in RxDB's order, unchanged and without marking it. */
async function touch(collection: any, id: string): Promise<void> {
  const [previous] = await collection.storageInstance.findDocumentsById([id], true);
  const { error } = await collection.storageInstance.bulkWrite([{ previous, document: { ...previous } }], "test");
  expect(error).toEqual([]);
}

/** As a download writes it: without an entry. */
async function storeCopy(collection: any, row: Record<string, any>): Promise<void> {
  const document = { ...toLocalRow(collection, { ...row, _deleted: false }), _attachments: {}, _meta: { lwt: Date.now() }, _rev: "1-copy" };
  const { error } = await collection.storageInstance.bulkWrite([{ document }], "test");
  expect(error).toEqual([]);
}
