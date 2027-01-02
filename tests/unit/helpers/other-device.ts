import { replaceMatchRecord } from "@/lib/rxdb/sync/replace-record";
import { claimMatchScorer, getMatchScorer } from "@/lib/rxdb/sync/scorer-claim";
import type { MatchRecord } from "@/lib/rxdb/sync/match-record";
import { seenOf } from "@/lib/rxdb/sync/settlement";
import { MATCH_COLLECTIONS, type MatchCollectionName } from "@/lib/rxdb/sync/types";
import type { FakeSupabaseServer, Row } from "../fakes/fake-supabase";
import { aPlayerStat, aScorePoint, aSet, evenScore } from "./fixtures";

const live = <T extends object>(row: T) => ({ ...row, _deleted: false });

/** The server's rows of a match, as a device reads them. */
export const serverRows = (server: FakeSupabaseServer, matchId: string): MatchRecord =>
  Object.fromEntries(
    MATCH_COLLECTIONS.map((table) => [
      table,
      server.rows(table, (row) => (table === "matches" ? row.id : row.match_id) === matchId),
    ])
  ) as MatchRecord;

/**
 * Another device that recorded the match: its rows without a local database (RxDB's free edition caps the open
 * collections of a process, so a second TestDevice can't exist). It claims, replaces the server's record and scores
 * online as the app does, when the test says so.
 */
export class OtherDevice {
  rows: MatchRecord;
  private readonly client: any;

  constructor(
    private readonly server: FakeSupabaseServer,
    private readonly matchId: string,
    readonly deviceId = "device-b",
    name = "Sam"
  ) {
    this.client = server.client({ userName: name, userId: "user-2" });
    this.rows = serverRows(server, matchId);
  }

  /** Forgets what the server had: this device recorded the match from its start. */
  fromScratch(): this {
    Object.assign(this.rows, { sets: [], score_points: [], player_stats: [], events: [] });
    return this;
  }

  /** Records more sets, without the server. */
  recordSets(rallies: number[]): this {
    for (const count of rallies) {
      const set = live(aSet(this.matchId, { set_number: this.rows.sets.filter((row) => !row._deleted).length + 1 }));
      this.rows.sets.push(set);
      for (let n = 1; n <= count; n++) this.rally(set, n);
    }
    return this;
  }

  private rally(set: Row, n: number): Row[] {
    const stat = live(aPlayerStat(this.matchId, set.id));
    const point = live(aScorePoint(this.matchId, set.id, n, { player_stat_id: stat.id, ...evenScore(n) }));
    this.rows.player_stats.push(stat);
    this.rows.score_points.push(point);
    Object.assign(set, evenScore(n));
    return [stat, point];
  }

  async takeScoring(force = true): Promise<boolean> {
    const { matchId, deviceId } = this;
    return (await claimMatchScorer(this.client, { matchId, deviceId, label: "iPad", force })).claimed;
  }

  /** Puts its record in the place of the server's, read just before. */
  async replace(): Promise<void> {
    const rows = serverRows(this.server, this.matchId);
    const holder = await getMatchScorer(this.client, this.matchId, this.deviceId);
    const read = { holder, rows, seen: await seenOf(rows), version: "", rules: null };
    const local = { rows: this.rows as any, entries: [] };
    if (!(await replaceMatchRecord(this.client, this.deviceId, this.matchId, read, local))) throw new Error("the match changed");
  }

  /** Goes on from the server's record. */
  adopt(): this {
    this.rows = serverRows(this.server, this.matchId);
    return this;
  }

  /** One row in one request, as a device alone uploads. */
  async insert(table: MatchCollectionName, row: Row): Promise<void> {
    const { error } = await this.client.from(table).insert(row).setHeader("x-device-id", this.deviceId);
    if (error) throw error;
  }

  /** Scores one more rally of the last set, online: three requests. */
  async scoreOnline(): Promise<void> {
    const set = this.rows.sets.filter((row) => !row._deleted).sort((a, b) => a.set_number - b.set_number).at(-1)!;
    const played = this.rows.score_points.filter((row) => !row._deleted && row.set_id === set.id).length;
    const [stat, point] = this.rally(set, played + 1);
    await this.insert("player_stats", stat);
    await this.insert("score_points", point);
    const { home_score, away_score, updated_at } = set;
    const { error } = await this.client.from("sets").update({ home_score, away_score, updated_at }).eq("id", set.id).setHeader("x-device-id", this.deviceId);
    if (error) throw error;
  }
}
