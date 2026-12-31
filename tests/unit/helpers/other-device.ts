import { wholeRecord, type MatchRecord } from "@/lib/rxdb/sync/match-record";
import { uploadRows, type Upload } from "@/lib/rxdb/sync/record-upload";
import { claimMatchScorer } from "@/lib/rxdb/sync/scorer-claim";
import { recordToUpload, uploadsFor } from "@/lib/rxdb/sync/settlement";
import { MATCH_COLLECTIONS } from "@/lib/rxdb/sync/types";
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
 * collections of a process, so a second TestDevice can't exist). It claims and uploads as the app does, one request at
 * a time, when the test says so.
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

  /** The requests that put its record in place of the server's. */
  replacement(): Upload[] {
    const server = serverRows(this.server, this.matchId);
    return uploadsFor(server, recordToUpload(server, { rows: this.rows as any, entries: [] }));
  }

  async send(uploads: Upload[]): Promise<void> {
    for (const upload of uploads) await uploadRows(this.client, this.deviceId, upload);
  }

  /** Goes on from the server's record, finishing an upload that stopped midway, as a device without a record does. */
  async adopt(): Promise<void> {
    const server = serverRows(this.server, this.matchId);
    await this.send(uploadsFor(server, wholeRecord(server, null)));
    this.rows = serverRows(this.server, this.matchId);
  }

  /** Scores one more rally of the last set, online: three requests. */
  async scoreOnline(): Promise<void> {
    const set = this.rows.sets.filter((row) => !row._deleted).sort((a, b) => a.set_number - b.set_number).at(-1)!;
    const played = this.rows.score_points.filter((row) => !row._deleted && row.set_id === set.id).length;
    const [stat, point] = this.rally(set, played + 1);
    const { _modified: _m, ...row } = set as Row;
    await this.send([
      { table: "player_stats", rows: [stat as any] },
      { table: "score_points", rows: [point as any] },
      { table: "sets", rows: [row as any] },
    ]);
  }
}
