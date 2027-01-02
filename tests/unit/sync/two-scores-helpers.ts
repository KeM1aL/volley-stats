import { afterEach, beforeEach, expect, vi } from "vitest";
import type { BothScores, KeptScore, Settlement } from "@/lib/rxdb/sync/manager";
import type { Side } from "@/lib/rxdb/sync/match-record";
import type { SetAsideScore } from "@/lib/rxdb/sync/set-aside";
import type { ClaimState } from "@/lib/rxdb/sync/tracked-matches";
import type { FakeSupabaseServer, Row } from "../fakes/fake-supabase";
import { aFormat, anEvent } from "../helpers/fixtures";
import { OtherDevice } from "../helpers/other-device";
import { expectServerEqualsDevice, type TestDevice } from "../helpers/test-device";
import { waitFor } from "../helpers/wait";
import { setupManagerSuite } from "./manager-helpers";

export const REPLACE = "rpc:replace_match_record";
export const CLAIM = "rpc:claim_match_scorer";
export const TABLES = ["sets", "player_stats", "score_points", "events"] as const;

/** The ids of each table's live rows, on this device and on the server. */
export type BothRecords = { mine: Record<string, string[]>; theirs: Record<string, string[]> };

export const ids = (rows: { id: string }[]) => rows.map((row) => row.id).sort();

/**
 * One match recorded on two devices. The device under test (`d`) is a real one; the other one is played by OtherDevice
 * (RxDB's free edition caps the open collections of a process). Call once at the top of a describe.
 */
export function setupTwoScores() {
  const suite = setupManagerSuite();
  let server: FakeSupabaseServer;
  let matchId: string;
  let d: TestDevice;
  let settled: Settlement[];
  /** The times a person was asked to choose. */
  let asked: string[];

  beforeEach(async () => {
    server = suite.server();
    matchId = suite.matchId();
    server.seed("match_formats", aFormat());
    vi.spyOn(console, "debug").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    d = await suite.device();
    settled = [];
    asked = [];
    await signIn();
  });
  afterEach(() => {
    server.onWrite = null;
    server.onRpc = null;
    server.releaseHung();
    vi.restoreAllMocks();
  });

  async function signIn(): Promise<void> {
    d.manager.settled$.subscribe((settlement) => settled.push(settlement));
    d.manager.twoScores$.subscribe((id) => asked.push(id));
    await d.signIn();
  }

  const claimOf = async () => (await d.manager.tracked.entry(matchId))?.claim;
  const live = (table: string) => server.rows(table, (row) => row.match_id === matchId && !row._deleted);
  const liveHere = async (table: string): Promise<Row[]> =>
    (await (d.db as any)[table].find({ selector: { match_id: matchId } }).exec()).map((doc: any) => doc.toJSON());
  const by = (deviceId: string) => server.log.filter((entry) => entry.headers["x-device-id"] === deviceId);
  const api = {
    suite,
    get server() {
      return server;
    },
    get matchId() {
      return matchId;
    },
    get d() {
      return d;
    },
    get settled() {
      return settled;
    },
    get asked() {
      return asked;
    },
    signIn,
    /** The app closed and opened again. */
    async reopenApp(): Promise<void> {
      await d.restart();
      await signIn();
    },
    claimOf,
    until: (claim: ClaimState | null) => waitFor(async () => (await claimOf()) === claim, { message: `claim ${claim}` }),
    holder: () => server.row("matches", matchId)!.scorer_device_id,
    live,
    liveHere,
    onServer: () => ids(live("score_points") as any),
    pointsHere: async () => ids((await liveHere("score_points")) as any),
    unsent: () => d.pending.count({ matchId }),
    by,
    /** Rows sent one by one, as a device alone does. */
    writes: () => by("device-a").filter((entry) => ["insert", "update"].includes(entry.op)),
    calls: () => by("device-a").filter((entry) => entry.table === REPLACE && entry.code !== "22023"),
    claims: () => by("device-a").filter((entry) => entry.table === CLAIM && entry.status === 200).length,

    /** The other device's score is on the server, whole. */
    async otherRecord(rallies: number[], deviceId = "device-b"): Promise<OtherDevice> {
      const other = new OtherDevice(server, matchId, deviceId).fromScratch().recordSets(rallies);
      await other.takeScoring();
      await other.replace();
      return other;
    },
    async recordOffline(rallies: number[]): Promise<string[]> {
      await d.openMatch(matchId);
      d.goOffline();
      await d.manager.claimMatchOffline(matchId);
      return d.recordSets(matchId, rallies);
    },
    /** This device recorded offline while the other one scored: a person has to choose. */
    async twoScores(here: number[], there: number[]): Promise<OtherDevice> {
      await api.recordOffline(here);
      const other = await api.otherRecord(there);
      d.goOnline();
      await api.until("two-scores");
      await waitFor(() => asked.length > 0, { message: "the person asked" });
      server.log.length = 0;
      settled.length = 0;
      return other;
    },
    /**
     * Both recorded a first set together, then each went on without the other: this device in the same set, with an
     * event removed, one added and a second set; the other one a rally, then a second set of its own.
     */
    async partInTheMiddle(): Promise<OtherDevice> {
      await d.scoreMatch(matchId);
      const [setId] = await d.recordSets(matchId, [4]);
      const event = anEvent(matchId, setId);
      await d.db.events.insert(event as any);
      await d.settle(matchId);
      const other = new OtherDevice(server, matchId);
      d.goOffline();
      for (let n = 5; n <= 10; n++) await d.recordRally(matchId, setId, n);
      await d.db.events.findOne(event.id).remove();
      const second = await d.startSet(matchId, { set_number: 2 });
      await d.recordRally(matchId, second.id, 1);
      await d.db.events.insert(anEvent(matchId, second.id) as any);
      await d.db.matches.findOne(matchId).update({ $set: { home_score: 1 } });
      await api.until("pending-force");
      await other.takeScoring();
      await other.scoreOnline();
      await other.recordSets([2]).replace();
      d.goOnline();
      await api.until("two-scores");
      server.log.length = 0;
      settled.length = 0;
      return other;
    },
    async read(): Promise<BothScores> {
      const scores = await d.manager.readBothScores(matchId);
      if (!scores) throw new Error("nothing to choose");
      return scores;
    },
    /** The person reads both scores and keeps one. */
    async keep(side: Side): Promise<KeptScore> {
      return d.manager.keepScore(matchId, side, (await api.read()).seen);
    },
    async setAside(): Promise<SetAsideScore[]> {
      const list = await d.manager.setAside.list();
      return Promise.all(list.map(async ({ id }) => (await d.manager.setAside.get(id))!));
    },
    /** Every set and point number once, every row in a live set, set scores that follow from the points. */
    expectOneWholeRecord(rallies: number[]): void {
      const sets = live("sets").sort((a, b) => a.set_number - b.set_number);
      expect(sets.map((set) => set.set_number)).toEqual(rallies.map((_, index) => index + 1));
      for (const [index, set] of sets.entries()) {
        const numbers = live("score_points").filter((point) => point.set_id === set.id).map((point) => point.point_number);
        expect(numbers.sort((a, b) => a - b), `points of set ${index + 1}`).toEqual(Array.from({ length: rallies[index] }, (_, n) => n + 1));
        expect(set.home_score + set.away_score, `score of set ${index + 1}`).toBe(rallies[index]);
      }
      const setIds = new Set(sets.map((set) => set.id));
      for (const table of ["score_points", "player_stats", "events"]) {
        for (const row of live(table)) if (row.set_id) expect(setIds.has(row.set_id), `${table} of a live set`).toBe(true);
      }
      expect(live("player_stats"), "one statistic per rally").toHaveLength(live("score_points").length);
    },
    /** This device scores, all of it is on the server, and nothing else is. */
    async finishes(rallies: number[]): Promise<void> {
      await api.until("held");
      await d.settle(matchId);
      api.expectOneWholeRecord(rallies);
      // What the server made of a row (a default, its time) comes back with a later pull.
      await vi.waitFor(() => expectServerEqualsDevice(d, matchId), { timeout: 5000, interval: 20 });
      expect(await api.unsent(), "nothing unsent").toBe(0);
    },
    /** Both scores, row by row, to compare with later. */
    async bothRecords(): Promise<BothRecords> {
      const mine: Record<string, string[]> = {};
      const theirs: Record<string, string[]> = {};
      for (const table of TABLES) {
        mine[table] = ids((await liveHere(table)) as any);
        theirs[table] = ids(live(table) as any);
      }
      return { mine, theirs };
    },
    /** The rule: every row of both scores is still the match's somewhere, or in a score put aside on this device. */
    async expectNothingLost({ mine, theirs }: BothRecords): Promise<void> {
      const aside = (await api.setAside()).map(({ record }) => record);
      for (const table of TABLES) {
        const kept = new Set([
          ...ids(live(table) as any),
          ...aside.flatMap((record) => ids(record[table].filter((row) => !row._deleted) as any)),
        ]);
        expect(theirs[table].filter((id) => !kept.has(id)), `${table} of the other device`).toEqual([]);
        for (const id of ids((await liveHere(table)) as any)) kept.add(id);
        expect(mine[table].filter((id) => !kept.has(id)), `${table} of this device`).toEqual([]);
      }
    },
  };
  return api;
}
