import { beforeEach, describe, expect, it, vi } from "vitest";
import { SyncManager } from "@/lib/rxdb/sync/manager";
import { docsEqual } from "@/lib/rxdb/sync/conflict-handler";
import { toLocalRow } from "@/lib/rxdb/sync/helper";
import { toDocState } from "@/lib/rxdb/sync/replication-meta";
import { TrackedMatches } from "@/lib/rxdb/sync/tracked-matches";
import { MATCH_COLLECTIONS } from "@/lib/rxdb/sync/types";
import { anEvent, aPlayerStat, aScorePoint, aSet, evenScore, USER_ID } from "../helpers/fixtures";
import type { FakeQuery } from "../fakes/fake-supabase";
import { OtherDevice } from "../helpers/other-device";
import { expectServerEqualsDevice } from "../helpers/test-device";
import { holdsFor, sleep, waitFor } from "../helpers/wait";
import { CLAIM, setupTwoScores, TABLES, type BothRecords } from "./two-scores-helpers";

/** The exit rule: what the server has is looked at before the first row leaves. Its requests read these columns only. */
const isExitCheck = ({ columns }: { columns?: string }) => columns === "id, _deleted" || columns === "id, set_id, _deleted";

describe("another device's work is on the server, and this one never took it in", () => {
  const t = setupTwoScores();
  const withoutTheNote = () => void vi.spyOn(TrackedMatches.prototype, "noteAsking").mockResolvedValue();
  const withoutTheExitRule = () => void vi.spyOn(SyncManager.prototype as any, "checkExit").mockResolvedValue(true);
  const nobodyIsNamed = () => t.server.editAsWebsite("matches", t.matchId, { scorer_device_id: null });

  /** This device shows the first points of the other one's score. */
  async function shows(rallies: number): Promise<OtherDevice> {
    const other = await t.otherRecord([rallies]);
    await t.d.openMatch(t.matchId);
    await waitFor(async () => (await t.pointsHere()).length === rallies, { message: "the other device's first points" });
    return other;
  }
  async function takeOverWithoutAnAnswer(): Promise<void> {
    t.server.loseNextResponse(CLAIM);
    await expect(t.d.manager.takeScoring(t.matchId)).rejects.toThrow();
    expect(t.holder(), "the server did it").toBe("device-a");
  }
  const rallyHere = async (n: number) => t.d.recordRally(t.matchId, (await t.liveHere("sets"))[0].id, n);
  const scoreOffline = async (n: number) => {
    await t.d.manager.claimMatchOffline(t.matchId);
    await rallyHere(n);
  };

  const stories: Record<string, () => Promise<void>> = {
    "a takeover whose answer was lost, then offline": async () => {
      const other = await shows(5);
      for (let n = 0; n < 5; n++) await other.scoreOnline();
      await takeOverWithoutAnAnswer();
      t.d.goOffline();
      await scoreOffline(6);
      t.server.log.length = 0;
      t.d.goOnline();
    },
    "the same, the app closed right after": async () => {
      const other = await shows(5);
      for (let n = 0; n < 5; n++) await other.scoreOnline();
      await takeOverWithoutAnAnswer();
      t.d.goOffline();
      await t.reopenApp();
      await scoreOffline(6);
      t.server.log.length = 0;
      t.d.goOnline();
    },
    "the same, without ever going offline": async () => {
      const other = await shows(5);
      for (let n = 0; n < 4; n++) await other.scoreOnline();
      await takeOverWithoutAnAnswer();
      t.server.log.length = 0;
      await scoreOffline(6);
    },
    "the other device only undid points before it": async () => {
      await shows(6);
      const updated_at = new Date().toISOString();
      for (const { id } of t.live("score_points").filter((point) => point.point_number > 3)) {
        t.server.seed("score_points", { ...t.server.row("score_points", id)!, _deleted: true, updated_at });
      }
      t.server.seed("sets", { ...t.live("sets")[0], ...evenScore(3), updated_at });
      await takeOverWithoutAnAnswer();
      t.d.goOffline();
      await scoreOffline(7);
      t.server.log.length = 0;
      t.d.goOnline();
    },
    "a claim that took nothing from anyone, its answer lost": async () => {
      await shows(3);
      await t.otherRecord([6]);
      nobodyIsNamed();
      t.server.loseNextResponse(CLAIM);
      await expect(t.d.manager.claimMatch(t.matchId)).rejects.toThrow();
      t.d.goOffline();
      await t.d.manager.claimMatchOffline(t.matchId);
      const set = await t.d.startSet(t.matchId, { set_number: 2 });
      await t.d.recordRally(t.matchId, set.id, 1);
      t.server.log.length = 0;
      t.d.goOnline();
    },
  };
  const names = Object.keys(stories);
  // Nobody was named, so there is no name to note: only the exit rule tells.
  const noted = names.slice(0, 4);

  it.each([
    ...names.map((name) => [name, "both protections", () => undefined] as const),
    ...names.map((name) => [name, "only the exit rule", withoutTheNote] as const),
    ...noted.map((name) => [name, "only the note of the claim", withoutTheExitRule] as const),
  ])("%s, with %s: nothing leaves, and a person chooses", async (name, _, weaken) => {
    weaken();
    await stories[name]();
    await t.until("two-scores");
    const both = await t.bothRecords();
    await holdsFor(() => t.writes().length === 0, 200, "nothing sent");
    await waitFor(() => t.asked.length === 1, { message: "asked once" });
    expect(await t.bothRecords(), "both scores stay where they are").toEqual(both);
    expect((await t.read()).server.holder.deviceId, "never this device's name on the other score").not.toBe("device-a");
  });

  it.each(["two-scores", "without the note"])("the other score keeps the name of who recorded it (%s)", async (how) => {
    if (how === "without the note") withoutTheNote();
    await stories[names[0]]();
    await t.until("two-scores");
    const { holder } = (await t.read()).server;
    expect(holder.name).toBe(how === "without the note" ? null : "Sam");
  });

  describe("a mix built in the storage, with no story behind it", () => {
    let both: BothRecords;
    const sentTo = (table: string) => t.writes().filter((entry) => entry.table === table).length;

    /** This device holds scoring, here and on the server, which has rows that came from nowhere. */
    async function mix(theirs: (setId: string) => void): Promise<void> {
      await t.d.scoreMatch(t.matchId);
      const [setId] = await t.d.recordSets(t.matchId, [4]);
      await t.d.settle(t.matchId);
      await t.d.manager.destroy();
      await t.d.recordRally(t.matchId, setId, 5);
      theirs(setId);
      both = await t.bothRecords();
      t.server.log.length = 0;
      await t.reopenApp();
    }

    it.each<[string, (setId: string) => void]>([
      ["a point", (setId) => t.server.seed("score_points", aScorePoint(t.matchId, setId, 5))],
      ["a statistic", (setId) => t.server.seed("player_stats", aPlayerStat(t.matchId, setId))],
      ["an event", (setId) => t.server.seed("events", anEvent(t.matchId, setId))],
      ["a set", () => t.server.seed("sets", aSet(t.matchId, { set_number: 2 }))],
      ["a point removed", () => {
        const { id } = t.live("score_points")[0];
        t.server.seed("score_points", { ...t.server.row("score_points", id)!, _deleted: true, updated_at: new Date().toISOString() });
      }],
    ])("%s: nothing leaves", async (_, theirs) => {
      await mix(theirs);
      await t.until("two-scores");
      await sleep(150);
      expect(t.writes()).toEqual([]);
      expect(await t.bothRecords()).toEqual(both);
      await t.keep("here");
      await t.expectNothingLost(both);
    });

    it.each<[string, (setId: string) => void]>([
      ["a comment outside the sets", () => t.server.seed("events", anEvent(t.matchId, null as any))],
      ["a point of a set that is removed there", () => {
        const set = aSet(t.matchId, { set_number: 2 });
        t.server.seed("sets", { ...set, _deleted: true });
        t.server.seed("score_points", aScorePoint(t.matchId, set.id, 1));
      }],
    ])("%s isn't another score: the rows go", async (_, theirs) => {
      await mix(theirs);
      await t.d.settle(t.matchId);
      expect(await t.claimOf()).toBe("held");
      expect(sentTo("score_points")).toBe(1);
      expect(t.asked).toEqual([]);
    });
  });

  it("rows left without a claim are held back too", async () => {
    await t.d.openMatch(t.matchId);
    await t.d.manager.destroy();
    await t.d.manager.tracked.setClaim(t.matchId, "held");
    await t.d.db.sets.insert(aSet(t.matchId) as any);
    await t.d.manager.tracked.setClaim(t.matchId, null);
    t.server.seed("sets", aSet(t.matchId));
    t.server.log.length = 0;
    await t.reopenApp();
    await t.until("two-scores");
    expect(t.writes()).toEqual([]);
  });

  it("rows that come in later, while something is unsent, lead to the same question, whoever is named", async () => {
    await t.d.scoreMatch(t.matchId);
    const [setId] = await t.d.recordSets(t.matchId, [3]);
    await t.d.settle(t.matchId);
    // Refused, past the exit rule: unsent here.
    t.server.denyWrites("score_points", (row) => row.point_number === 4);
    await t.d.recordRally(t.matchId, setId, 4);
    await waitFor(async () => (await t.unsent()) === 1, { message: "one point unsent" });
    t.server.seed("score_points", aScorePoint(t.matchId, setId, 4));
    for (const sync of (t.d.manager as any).matches.values()) sync.reSync();
    await t.until("two-scores");
    expect(await t.pointsHere()).toHaveLength(4);
  });
});

describe("when the exit rule asks", () => {
  const t = setupTwoScores();
  const checks = () => t.by("device-a").filter((entry) => entry.table === "score_points" && isExitCheck(entry)).length;
  beforeEach(() => void (t.server.log.length = 0));

  it("once for all the rows, with the ids and the removed marks only, and again when the app comes back", async () => {
    await t.d.scoreMatch(t.matchId);
    const [setId] = await t.d.recordSets(t.matchId, [4]);
    await t.d.settle(t.matchId);
    const first = t.server.log.findIndex((entry) => entry.op === "insert");
    expect(t.server.log.slice(0, first).some(isExitCheck), "before the first row").toBe(true);
    expect(checks()).toBe(1);
    t.d.platform.foreground();
    await t.d.recordRally(t.matchId, setId, 5);
    await t.d.settle(t.matchId);
    expect(checks()).toBe(2);
    await t.reopenApp();
    await t.d.recordRally(t.matchId, setId, 6);
    await t.d.settle(t.matchId);
    expect(checks()).toBe(3);
    expect(t.asked).toEqual([]);
  });

  describe("rows of another device written while this one is named all along", () => {
    let setId: string;
    const theirs = () => {
      const stat = aPlayerStat(t.matchId, setId);
      t.server.seed("player_stats", stat);
      t.server.seed("score_points", aScorePoint(t.matchId, setId, 4, { player_stat_id: stat.id, ...evenScore(4) }));
    };
    const expectNothingLeft = async () => {
      await t.until("two-scores");
      await sleep(100);
      expect(t.writes().filter((entry) => entry.status !== 0)).toEqual([]);
    };
    beforeEach(async () => {
      await t.d.scoreMatch(t.matchId);
      [setId] = await t.d.recordSets(t.matchId, [3]);
      await t.d.settle(t.matchId);
      t.server.log.length = 0;
    });

    it("while this account was signed out", async () => {
      await t.d.manager.setUser(null);
      await t.d.db.sets.findOne(setId).update({ $set: { home_score: 9 } });
      theirs();
      await t.signIn();
      await expectNothingLeft();
    });

    it("before the app came back, its first answer arriving after that", async () => {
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
      await t.d.recordRally(t.matchId, setId, 4);
      await waitFor(() => t.by("device-a").some((entry) => entry.table === "events" && isExitCheck(entry)), { message: "the first answer" });
      await sleep(30);
      theirs();
      t.d.platform.foreground();
      await sleep(30);
      answer();
      await expectNothingLeft();
    });
  });

  it("without an answer nothing leaves, and it is asked again", async () => {
    await t.d.scoreMatch(t.matchId);
    await waitFor(() => t.d.manager.awaitMatchInSync(t.matchId), { message: "the first download" });
    const events = () => t.server.log.filter((entry) => entry.table === "events" && isExitCheck(entry));
    t.server.log.length = 0;
    // The only requests for the events here are the exit rule's.
    t.server.failNextOn("events", "network", "network");
    await t.d.recordSets(t.matchId, [2]);
    await t.d.settle(t.matchId);
    expect(events().length, "asked until it is answered").toBeGreaterThanOrEqual(3);
    const answered = t.server.log.indexOf(events().find((entry) => entry.status === 200)!);
    expect(t.server.log.slice(0, answered).filter((entry) => ["insert", "update"].includes(entry.op))).toEqual([]);
    expect(t.onServer()).toHaveLength(2);
    expect(t.asked).toEqual([]);
  });
});

describe("a device alone is never asked", () => {
  const t = setupTwoScores();
  let claims: Set<unknown>;
  beforeEach(() => {
    claims = new Set();
    t.d.manager.tracked.get$().subscribe((matches) => claims.add(matches[t.matchId]?.claim));
  });
  const expectNeverAsked = async () => {
    expect(claims, "not even for a moment").not.toContain("two-scores");
    expect(t.asked).toEqual([]);
    expect(await t.setAside()).toEqual([]);
  };

  it("undone online with the answer lost, then scored again under the same id", async () => {
    await t.d.scoreMatch(t.matchId);
    const [setId] = await t.d.recordSets(t.matchId, [3]);
    const { point } = await t.d.recordRally(t.matchId, setId, 4);
    await t.d.settle(t.matchId);
    t.server.loseNextResponse("score_points");
    // Nothing asks again before the app closes.
    t.server.onWrite = () => void (t.d.online = false);
    await t.d.db.score_points.findOne(point.id).remove();
    await waitFor(() => t.server.row("score_points", point.id)!._deleted === true, { message: "the undo on the server" });
    await t.d.manager.destroy();
    t.server.onWrite = null;
    t.d.online = true;
    await t.d.db.score_points.insert({ ...point, updated_at: new Date().toISOString() } as any);
    await t.reopenApp();
    await t.d.settle(t.matchId);
    expect(t.onServer()).toHaveLength(4);
    await expectServerEqualsDevice(t.d, t.matchId);
    await expectNeverAsked();
  });

  it("a claim whose answer was lost, in both ways of asking, then offline", async () => {
    await t.d.openMatch(t.matchId);
    t.server.loseNextResponse(CLAIM);
    await expect(t.d.manager.claimMatch(t.matchId)).rejects.toThrow();
    t.server.loseNextResponse(CLAIM);
    await expect(t.d.manager.takeScoring(t.matchId)).rejects.toThrow();
    t.d.goOffline();
    await t.reopenApp();
    await t.d.manager.claimMatchOffline(t.matchId);
    await t.d.recordSets(t.matchId, [3, 1]);
    t.d.goOnline();
    await t.finishes([3, 1]);
    await expectNeverAsked();
    expect(t.calls()).toEqual([]);
  });
});

/** RxDB stores a downloaded row, then notes that the server has it: closing the app in between leaves it looking unsent. */
describe("rows whose download was cut by closing the app", () => {
  const t = setupTwoScores();
  const check = () => t.by("device-a").filter((entry) => entry.table === "events" && isExitCheck(entry)).length;

  /** The storage was erased; the match came in again, with these rows, and nothing noted about them. */
  async function cutDownload(tables: readonly ("matches" | "sets" | "player_stats" | "score_points")[], patch: object = {}): Promise<void> {
    await t.d.manager.destroy();
    for (const table of tables) {
      const collection = t.d.db[table] as any;
      const rows = t.server.rows(table, (row) => row.match_id === t.matchId || row.id === t.matchId);
      await collection.storageInstance.bulkWrite(
        rows.map((row) => ({
          document: { ...toLocalRow(collection, { ...row, ...patch }), _attachments: {}, _meta: { lwt: 0 }, _rev: "" },
        })),
        "test"
      );
    }
    await t.d.manager.tracked.track(t.matchId, USER_ID);
    t.server.log.length = 0;
  }
  const mine = () => new OtherDevice(t.server, t.matchId, "device-a", "Alex").fromScratch().recordSets([3, 2]);

  it("aren't something to ask about: the rest comes in, and nothing is sent", async () => {
    const before = mine();
    await before.takeScoring();
    await before.replace();
    await cutDownload(["matches", "sets", "player_stats"]);
    // The rest comes long after these rows are offered.
    t.server.hang("score_points", (query) => query.op === "select");
    await t.reopenApp();
    await sleep(150);
    expect(await t.claimOf()).toBeNull();
    t.server.releaseHung();
    await t.d.scoreMatch(t.matchId);
    await waitFor(async () => (await t.pointsHere()).length === 5, { message: "the rest" });
    expect(t.asked).toEqual([]);
    expect(t.writes().filter((entry) => entry.status === 200 || entry.status === 201)).toEqual([]);
    expect(check(), "nothing unsent, nothing to ask").toBe(0);
    // The first change of this device is asked about in full.
    const [set] = (await t.liveHere("sets")).filter((row) => row.set_number === 2);
    await t.d.recordRally(t.matchId, set.id, 3);
    await t.d.settle(t.matchId);
    expect(check()).toBe(1);
    expect(t.onServer()).toHaveLength(6);
  });

  it("say nothing of the next rows: the first change is asked about, whatever was let through before", async () => {
    const before = mine();
    await before.takeScoring();
    await before.replace();
    await cutDownload(["matches", "sets", "player_stats", "score_points"]);
    await t.d.manager.tracked.setClaim(t.matchId, "held");
    await t.reopenApp();
    await sleep(200);
    expect(check()).toBe(0);
    const [set] = (await t.liveHere("sets")).filter((row) => row.set_number === 2);
    await t.d.recordRally(t.matchId, set.id, 3);
    await t.d.settle(t.matchId);
    expect(check()).toBe(1);
    expect(t.onServer()).toHaveLength(6);
  });

  it.each([
    ["before the download", (query: FakeQuery) => query.op === "select" && query.ids().length === 0],
    ["after it", (query: FakeQuery) => query.op === "select" && query.ids().length > 0],
  ])("give way to the server's version, whatever the clocks say, when they are offered %s", async (_, isLast) => {
    const before = mine();
    await before.takeScoring();
    await before.replace();
    // Changed on the server since, by a device whose clock is behind.
    await cutDownload(["matches", "sets"], { updated_at: new Date(Date.now() + 3_600_000).toISOString() });
    for (const { id } of t.live("sets")) t.server.seed("sets", { ...t.server.row("sets", id)!, home_score: 21 });
    t.server.hang("sets", isLast as any);
    await t.reopenApp();
    await waitFor(() => t.server.hungCount > 0);
    await sleep(100);
    t.server.releaseHung();
    await t.d.openMatch(t.matchId);
    await waitFor(async () => (await t.liveHere("sets")).every((set) => set.home_score === 21), { message: "the server's version" });
    expect(t.live("sets").map((set) => set.home_score)).toEqual([21, 21]);
    expect(t.writes()).toEqual([]);
    expect(t.asked).toEqual([]);
  });

  it.each(["may score it", "may not write it"])("of a match another device scores, undone there since: shown as the server has them, and not sent again, for an account that %s", async (account) => {
    const other = await t.otherRecord([4]);
    await cutDownload(["matches", "sets", "player_stats", "score_points"]);
    const last = t.live("score_points").find((point) => point.point_number === 4)!;
    const undone = { _deleted: true, updated_at: new Date(Date.now() + 1000).toISOString() };
    t.server.seed("score_points", { ...last, ...undone });
    t.server.seed("player_stats", { ...t.server.row("player_stats", last.player_stat_id)!, ...undone });
    if (account === "may not write it") for (const table of TABLES) t.server.denyWrites(table, () => true);
    await t.reopenApp();
    await waitFor(async () => (await t.pointsHere()).length === 3, { message: "the point undone here too" });
    await waitFor(() => t.d.manager.awaitMatchInSync(t.matchId), { message: "nothing left to send" });
    await sleep(300);
    expect(t.writes()).toEqual([]);
    await vi.waitFor(() => expectServerEqualsDevice(t.d, t.matchId), { timeout: 3000 });
    expect(await t.unsent()).toBe(0);
    expect(t.asked).toEqual([]);
    expect(t.holder()).toBe(other.deviceId);
  });

  const CHANGES: Record<(typeof MATCH_COLLECTIONS)[number], [object, object]> = {
    matches: [{ location: "First gym" }, { location: "Second gym" }],
    sets: [{ home_score: 20 }, { home_score: 21 }],
    player_stats: [{ position: "p2" }, { position: "p3" }],
    score_points: [{ home_score: 20 }, { _deleted: true }],
    events: [{ comment: "first" }, { comment: "second" }],
  };
  /** This device knew a row; a first change was downloaded, and the app closed before it was noted; then a second one. */
  async function cutUpdate(table: (typeof MATCH_COLLECTIONS)[number]): Promise<string> {
    const [setId] = t.live("sets").map((set) => set.id);
    t.server.seed("events", anEvent(t.matchId, setId));
    await t.d.openMatch(t.matchId);
    await waitFor(async () => (await t.liveHere("events")).length === 1, { message: "the first download" });
    await waitFor(() => t.d.manager.awaitMatchInSync(t.matchId), { message: "in sync" });
    await t.d.manager.destroy();
    const id = table === "matches" ? t.matchId : t.live(table)[0].id;
    const change = (n: 0 | 1) => t.server.seed(table, { ...t.server.row(table, id)!, ...CHANGES[table][n], updated_at: new Date(Date.now() + n).toISOString() });
    change(0);
    const { storageInstance } = t.d.db[table] as any;
    const [previous] = await storageInstance.findDocumentsById([id], true);
    const document = { ...previous, ...toLocalRow(t.d.db[table] as any, t.server.row(table, id)!) };
    expect((await storageInstance.bulkWrite([{ previous, document }], "test")).error).toEqual([]);
    change(1);
    t.server.log.length = 0;
    return id;
  }
  const expectServers = async (table: (typeof MATCH_COLLECTIONS)[number], id: string) => {
    const stored = async () => (await (t.d.db[table] as any).storageInstance.findDocumentsById([id], true))[0];
    await waitFor(async () => docsEqual(toLocalRow(t.d.db[table] as any, t.server.row(table, id)!), toDocState(await stored())), { message: "the server's version" });
    await sleep(200);
    expect(t.server.row(table, id)).toMatchObject(CHANGES[table][1]);
    expect(t.writes(), "nothing recorded here, nothing written").toEqual([]);
    expect(await t.unsent()).toBe(0);
    expect(t.asked).toEqual([]);
  };

  describe.each(MATCH_COLLECTIONS)("changed twice on the server, the first change being the one cut: %s", (table) => {
    it.each([
      ["may write it", "another device"],
      ["may write it", "nobody"],
      ["may not write it", "another device"],
      ["may not write it", "nobody"],
    ])("a phone that only watches, whose account %s, %s being named", async (account, named) => {
      await t.otherRecord([4]);
      if (named === "nobody") t.server.editAsWebsite("matches", t.matchId, { scorer_device_id: null });
      const id = await cutUpdate(table);
      if (account === "may not write it") {
        for (const name of MATCH_COLLECTIONS) {
          t.server.denyWrites(name, () => true);
          t.server.hideFromUpdates(name, () => true);
        }
      }
      await t.reopenApp();
      await expectServers(table, id);
    });

    it("the device that scores the match, alone", async () => {
      const before = mine();
      await before.takeScoring();
      await before.replace();
      await t.d.scoreMatch(t.matchId);
      const id = await cutUpdate(table);
      await t.reopenApp();
      await expectServers(table, id);
    });
  });

  it("a set scored without network on such a match isn't sent beside the one already there", async () => {
    const before = mine();
    await before.takeScoring();
    await before.replace();
    await cutDownload(["matches"]);
    t.server.hang("sets", (query) => query.op === "select" && !isExitCheck(query));
    await t.reopenApp();
    await sleep(100);
    t.d.goOffline();
    await t.d.manager.claimMatchOffline(t.matchId);
    await t.d.recordSets(t.matchId, [1]);
    t.server.releaseHung();
    t.d.goOnline();
    await t.until("two-scores");
    expect(t.live("sets").map((set) => set.set_number).sort()).toEqual([1, 2]);
  });
});

describe("the note of a claim", () => {
  const t = setupTwoScores();
  const asking = async () => (await t.d.manager.tracked.entry(t.matchId))?.asking;

  it("is there before the request leaves, and stays until an answer was acted on", async () => {
    await t.otherRecord([3]);
    await t.d.openMatch(t.matchId);
    const noted: unknown[] = [];
    t.server.onRpc = (name) => {
      if (name === "claim_match_scorer") noted.push(asking());
    };
    t.server.loseNextResponse(CLAIM);
    await expect(t.d.manager.takeScoring(t.matchId)).rejects.toThrow();
    expect(await noted[0]).toMatchObject({ over: { deviceId: "device-b", name: "Sam" } });
    expect(await asking(), "an error isn't an answer").toMatchObject({ over: { name: "Sam" } });
    t.server.loseNextResponse(CLAIM);
    await expect(t.d.manager.takeScoring(t.matchId)).rejects.toThrow();
    expect(await asking(), "the server names this device now: the name noted stays").toMatchObject({ over: { name: "Sam" } });
    expect(await t.d.manager.claimMatch(t.matchId)).toMatchObject({ claimed: true });
    await t.until("held");
    expect(await asking()).toBeUndefined();
    expect(await t.pointsHere()).toHaveLength(3);
  });

  it("comes back with the two scores when a choice fails, so that taking scoring by force still names the other device", async () => {
    await t.twoScores([4], [3]);
    const { seen } = await t.read();
    t.server.loseNextResponse(CLAIM);
    await expect(t.d.manager.keepScore(t.matchId, "here", seen)).rejects.toThrow();
    expect(await asking()).toMatchObject({ over: { name: "Sam" } });
    vi.spyOn(t.d.pending, "removeUnchanged").mockRejectedValueOnce(new Error("QuotaExceededError"));
    await expect(t.d.manager.keepScore(t.matchId, "server", (await t.read()).seen)).rejects.toThrow("Quota");
    expect(await t.claimOf()).toBe("two-scores");
    expect(await asking(), "as it was").toMatchObject({ over: { name: "Sam" } });
    expect((await t.read()).server.holder.name).toBe("Sam");
  });

  it("with a name, and nothing unsent here: the server's score is taken in before scoring goes on", async () => {
    await shownThenTaken();
    t.d.goOffline();
    await t.d.manager.claimMatchOffline(t.matchId);
    await t.until("pending-force");
    t.d.goOnline();
    await t.until("held");
    expect(await t.pointsHere(), "the points recorded there meanwhile").toHaveLength(7);
    expect(t.settled.some(({ rewritten }) => rewritten)).toBe(true);
    expect(t.asked).toEqual([]);
  });

  /** This device shows 3 points, the other one goes on to 7, then scoring is taken and the answer is lost. */
  async function shownThenTaken(): Promise<void> {
    const other = await t.otherRecord([3]);
    await t.d.openMatch(t.matchId);
    await waitFor(async () => (await t.pointsHere()).length === 3, { message: "the first points" });
    for (let n = 0; n < 4; n++) await other.scoreOnline();
    t.server.loseNextResponse(CLAIM);
    await expect(t.d.manager.takeScoring(t.matchId)).rejects.toThrow();
  }
});
