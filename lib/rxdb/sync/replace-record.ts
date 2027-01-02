import type { SupabaseClient } from "@supabase/supabase-js";
import type { WithDeleted } from "rxdb";
import { classifyPushError, referencedTable, type ClassifiedError, type PostgrestLikeError } from "./errors";
import { isLooseEvent, recordRows, type MatchRecord } from "./match-record";
import { mergedMatch, type LocalRecord, type ServerRecord } from "./settlement";

/**
 * This device's record in the place of the server's, through the database function `replace_match_record`: all of it in
 * one transaction, or nothing. Its contract and its answers: .claude/docs/04-offline-sync.md.
 */

type Row = Record<string, unknown>;

/** What of the match row belongs to the record. The rest (date, place, who scores) is never sent. */
const MATCH_FIELDS = [
  "status",
  "home_score",
  "away_score",
  "home_available_players",
  "away_available_players",
  "updated_at",
] as const;

/** Columns that can't be null, which a set recorded by an older version may lack: what the database gives them. */
const SET_DEFAULTS: Row = { home_score: 0, away_score: 0, first_lineup: {}, current_lineup: {}, player_roles: {} };

/** The rows of one table with the same fields in each, as the function wants them. */
function alike(rows: WithDeleted<any>[], defaults: Row = {}): Row[] {
  const skipped = ["_deleted", "_modified", "_meta", "_rev", "_attachments"];
  const fields = [...new Set(rows.flatMap(Object.keys))].filter((field) => !skipped.includes(field));
  return rows.map((row) => Object.fromEntries(fields.map((field) => [field, row[field] ?? defaults[field] ?? null])));
}

/** The record as the function takes it. */
export function recordToSend(server: MatchRecord, { rows, entries }: LocalRecord) {
  const [theirs] = server.matches;
  if (!theirs) throw new ReplaceError({ kind: "permanent", code: "deleted_on_server" });
  const match = mergedMatch(theirs, rows.matches[0] ?? theirs, entries.some((entry) => entry.table_name === "matches"));
  const { sets, player_stats, score_points, events } = recordRows(rows);
  return {
    match: Object.fromEntries(MATCH_FIELDS.map((field) => [field, match[field] ?? null])),
    sets: alike(sets, SET_DEFAULTS),
    player_stats: alike(player_stats),
    score_points: alike(score_points),
    events: alike(events),
  };
}

/**
 * Whether the server has a live row that this record hasn't, in a removed set or not: after a replacement, one that the
 * other device was still inserting.
 */
export function hasMoreThan(server: MatchRecord, rows: MatchRecord): boolean {
  const record = recordRows(rows);
  return (["sets", "player_stats", "score_points", "events"] as const).some((table) => {
    const ids = new Set(record[table].map((row) => row.id));
    return server[table].some((row) => !row._deleted && !ids.has(row.id) && !isLooseEvent(table, row));
  });
}

/** The record was not taken, and nothing changed on the server. `permanent` reasons don't go away by themselves. */
export class ReplaceError extends Error {
  constructor(readonly reason: ClassifiedError) {
    super(`replacing the record: ${reason.code}`);
    this.name = "ReplaceError";
  }
}

function classify(error: PostgrestLikeError, status: number): ClassifiedError {
  const code = error.code ?? "";
  const message = error.message ?? "";
  if (code === "P0001" && message === "record_not_stored") return { kind: "permanent", code: "not_stored" };
  if (code === "P0002") return { kind: "permanent", code: "deleted_on_server" };
  // The function isn't in the database yet.
  if (code === "PGRST202") return { kind: "permanent", code: "server_outdated" };
  // Too slow for the server, or for this device, which gave up waiting (supabase-fetch.ts).
  if (code === "57014" || status === 504 || (status === 0 && /abort/i.test(message))) {
    return { kind: "temporary", code: "too_slow" };
  }
  // The rows of the match come with it: what is missing is something else, and doesn't arrive by itself.
  if (code === "23503") {
    return { kind: "permanent", code: "reference_missing", params: { table: referencedTable(error.details) ?? "unknown" } };
  }
  const reason = classifyPushError(error, status);
  return reason.code === "unknown" && code.startsWith("23") ? { kind: "permanent", code: "invalid_data" } : reason;
}

type Send = { p_seen: string; p_record: object };

async function call(client: SupabaseClient<any>, deviceId: string, matchId: string, sent: Send) {
  return client.rpc("replace_match_record", { p_match_id: matchId, ...sent }).setHeader("x-device-id", deviceId);
}

/** Throws ReplaceError when the database doesn't have the function. An empty record is refused before anything is read. */
export async function checkCanReplace(client: SupabaseClient<any>, deviceId: string, matchId: string): Promise<void> {
  const { error, status } = await call(client, deviceId, matchId, { p_seen: "", p_record: {} });
  if (error && error.code !== "22023") throw new ReplaceError(classify(error, status));
}

/**
 * Puts this device's record in the place of the server's, as it was read. False when the match changed since, or when
 * another device scores it by now: nothing changed then. Throws ReplaceError otherwise.
 */
export async function replaceMatchRecord(
  client: SupabaseClient<any>,
  deviceId: string,
  matchId: string,
  server: ServerRecord,
  local: LocalRecord
): Promise<boolean> {
  // Without all the times read, the function can't tell whether the match is still the one that was read.
  if (!server.seen) throw new ReplaceError({ kind: "temporary", code: "unknown" });
  const { error, status } = await call(client, deviceId, matchId, { p_seen: server.seen, p_record: recordToSend(server.rows, local) });
  if (!error) return true;
  if (error.code === "P0001" && ["match_changed", "scorer_mismatch"].includes(error.message)) return false;
  throw new ReplaceError(classify(error, status));
}
