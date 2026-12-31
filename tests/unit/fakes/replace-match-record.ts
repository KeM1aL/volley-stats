import { createHash } from "node:crypto";
import { docsEqual } from "@/lib/rxdb/sync/conflict-handler";
import { isoToMicros } from "@/lib/rxdb/sync/timestamps";
import type { Row } from "./fake-supabase";

/** An error the database function raises: nothing it did is kept. */
export class FunctionError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details: string | null = null
  ) {
    super(message);
  }
}

/** What the function needs of the fake server. */
export interface FunctionContext {
  deviceId: string | null;
  now: string;
  rows(table: string): Map<string, Row>;
  hasColumn(table: string, column: string): boolean;
  /** The access rules let the caller change this row; `hidden`: they say nothing when they don't. */
  mayUpdate(table: string, row: Row): boolean;
  mayRead(table: string, row: Row): boolean;
  /** Throws FunctionError when a policy, a constraint or a foreign key refuses the row. */
  check(table: string, row: Row, columns?: ReadonlySet<string>): void;
  /** What the database stores of a row (a trigger may change it). */
  stored(table: string, row: Row): Row;
}

const TABLES = ["sets", "player_stats", "score_points", "events"] as const;
const MATCH_FIELDS = ["status", "home_score", "away_score", "home_available_players", "away_available_players", "updated_at"];
const MOST_ROWS = 5000;
const UUID = /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

const REQUIRED: Record<string, string[]> = {
  matches: ["status", "created_at", "updated_at"],
  sets: ["set_number", "home_score", "away_score", "status", "first_server_team_id", "server_team_id", "first_lineup", "current_lineup", "player_roles", "created_at", "updated_at"],
  player_stats: ["set_id", "team_id", "player_id", "stat_type", "result", "created_at", "updated_at"],
  score_points: ["set_id", "point_number", "scoring_team_id", "action_team_id", "result", "point_type", "timestamp", "home_score", "away_score", "current_rotation", "created_at", "updated_at"],
  events: ["event_type", "timestamp", "created_at"],
};

const defaults = (table: string, now: string): Row => ({
  _deleted: false,
  created_at: now,
  updated_at: now,
  ...(table === "sets" && { home_score: 0, away_score: 0, status: "upcoming", first_lineup: {}, current_lineup: {}, player_roles: {} }),
  ...(table === "score_points" && { timestamp: now }),
  ...(table === "events" && { timestamp: now, event_type: "comment", details: {} }),
});

const isObject = (value: unknown): value is Row => typeof value === "object" && value !== null && !Array.isArray(value);

function uuid(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (!UUID.test(String(value))) throw new FunctionError("22P02", `invalid input syntax for type uuid: "${value}"`);
  return String(value);
}

function checkRecord(matchId: string, seen: unknown, record: unknown): asserts record is Record<string, Row[]> & { match: Row } {
  const match = isObject(record) ? record.match : null;
  const known = ["match", ...TABLES];
  const isValid =
    typeof seen === "string" &&
    isObject(record) &&
    isObject(match) &&
    Object.keys(record).every((key) => known.includes(key)) &&
    Object.keys(match).every((key) => MATCH_FIELDS.includes(key)) &&
    MATCH_FIELDS.slice(0, 3).every((key) => key in match);
  if (!isValid) throw new FunctionError("22023", "invalid_record", "match: fields");
}

function problemOf(table: string, record: Row, matchId: string, hasColumn: (column: string) => boolean): string | null {
  const rows = record[table];
  if (!Array.isArray(rows)) return "missing";
  if (rows.length > MOST_ROWS) return "too many rows";
  if (!rows.every(isObject)) return "not rows";
  if (rows.length === 0) return table === "sets" ? "empty" : null;
  if (new Set(rows.map((row) => Object.keys(row).sort().join())).size > 1) return "different fields";
  if (Object.keys(rows[0]).some((field) => field === "_modified" || !hasColumn(field))) return "unknown field";
  if (rows.some((row) => row.id === null || row.id === undefined) || new Set(rows.map((row) => uuid(row.id))).size < rows.length) return "ids";
  if (rows.some((row) => uuid(row.match_id) !== matchId)) return "another match";
  if (rows.some((row) => row._deleted === true)) return "deleted row";
  const sets = new Set(record.sets.map((set: Row) => set.id));
  if (table !== "sets" && rows.some((row) => !sets.has(uuid(row.set_id)))) return "set not in the record";
  return null;
}

/** As the function computes it, from every row of the match but the events outside the sets. */
function seenOf(match: Row, rowsOf: (table: string) => Row[]): string {
  const line = (table: string, row: Row) => `${table}/${row.id}/${isoToMicros(row._modified)}`;
  const lines = [
    line("matches", match),
    ...TABLES.flatMap((table) => rowsOf(table).filter((row) => table !== "events" || row.set_id).map((row) => line(table, row))),
  ];
  return createHash("sha256").update(lines.sort().join("\n")).digest("hex");
}

/**
 * The database function `replace_match_record` (.claude/docs/04-offline-sync.md): the same checks in the same order,
 * and nothing written unless everything is. Returns whether it changed something.
 */
export function replaceMatchRecord(context: FunctionContext, params: Row): boolean {
  const { p_seen: seen, p_match_id: matchId } = params;
  const record = JSON.parse(JSON.stringify(params.p_record ?? null)); // as it travels
  if (!context.deviceId) throw new FunctionError("22023", "invalid_device_id");
  checkRecord(matchId, seen, record);
  for (const table of TABLES) {
    const problem = problemOf(table, record, matchId, (column) => context.hasColumn(table, column));
    if (problem) throw new FunctionError("22023", "invalid_record", `${table}: ${problem}`);
  }

  const match = context.rows("matches").get(matchId);
  if (!match || !context.mayRead("matches", match)) throw new FunctionError("P0002", "match_not_found");
  if (!context.mayUpdate("matches", match)) throw new FunctionError("42501", "match_not_allowed");
  if (match.scorer_device_id !== context.deviceId) throw new FunctionError("P0001", "scorer_mismatch");

  const ofMatch = (table: string) => [...context.rows(table).values()].filter((row) => row.match_id === matchId);
  const plan = () => {
    const newMatch = { ...context.rows("matches").get(matchId)!, ...record.match };
    const tables = TABLES.map((table) => {
      const sent = new Map<string, Row>(record[table].map((row: Row) => [row.id, { ...row, _deleted: false }]));
      const stored = new Map(ofMatch(table).filter((row) => sent.has(row.id) || table !== "events" || row.set_id).map((row) => [row.id, row]));
      return {
        table,
        added: [...sent.values()].filter((row) => !stored.has(row.id)),
        changed: [...sent.values()].filter((row) => stored.has(row.id) && !docsEqual({ ...stored.get(row.id), ...row }, stored.get(row.id))),
        removed: [...stored.values()].filter((row) => !row._deleted && !sent.has(row.id)),
      };
    });
    const isSame =
      docsEqual(newMatch, context.rows("matches").get(matchId)) &&
      tables.every(({ added, changed, removed }) => added.length + changed.length + removed.length === 0);
    return { newMatch, tables, isSame };
  };

  const { newMatch, tables, isSame } = plan();
  if (isSame) return false;
  if (seenOf(match, ofMatch) !== seen) throw new FunctionError("P0001", "match_changed");

  // Undone if anything below throws: a transaction.
  const before = new Map(["matches", ...TABLES].map((table) => [table, new Map(context.rows(table))]));
  try {
    const write = (table: string, row: Row) => {
      const missing = REQUIRED[table].find((column) => row[column] === null || row[column] === undefined);
      if (missing) throw new FunctionError("23502", `null value in column "${missing}" of relation "${table}" violates not-null constraint`);
      context.rows(table).set(row.id, { ...context.stored(table, row), _modified: context.now });
    };
    const update = (table: string, next: Row, columns: string[]) => {
      if (!context.mayUpdate(table, before.get(table)!.get(next.id)!)) throw new FunctionError("42501", "match_not_allowed", table);
      context.check(table, next, new Set(columns));
      write(table, next);
    };
    for (const { table, removed } of tables) for (const row of removed) update(table, { ...row, _deleted: true }, ["_deleted"]);
    for (const { table, added, changed } of tables) {
      for (const row of added) {
        if (context.rows(table).has(row.id)) {
          throw new FunctionError("23505", `duplicate key value violates unique constraint "${table}_pkey"`, `Key (id)=(${row.id}) already exists.`);
        }
        context.check(table, row);
        write(table, { ...defaults(table, context.now), ...row });
        // A write the access rules swallow is counted.
        if (!context.mayUpdate(table, row)) throw new FunctionError("42501", "match_not_allowed", table);
      }
      for (const row of changed) update(table, { ...context.rows(table).get(row.id)!, ...row }, Object.keys(row));
    }
    if (!docsEqual(newMatch, match)) update("matches", newMatch, MATCH_FIELDS);
    if (!plan().isSame) throw new FunctionError("P0001", "record_not_stored");
  } catch (error) {
    for (const [table, rows] of before) {
      context.rows(table).clear();
      for (const [id, row] of rows) context.rows(table).set(id, row);
    }
    throw error;
  }
  return true;
}
