export type SyncErrorKind = "temporary" | "permanent" | "superseded";
export type SyncErrorCode =
  | "network"
  | "auth"
  | "server"
  | "parent_missing"
  | "unknown"
  | "scorer_mismatch"
  | "rls"
  | "invalid_data"
  | "schema_mismatch"
  | "duplicate"
  | "reference_missing"
  | "deleted_on_server"
  | "parent_rejected"
  | "too_many_attempts"
  | "too_slow"
  | "not_stored"
  | "server_outdated";

export interface ClassifiedError {
  kind: SyncErrorKind;
  code: SyncErrorCode;
  params?: Record<string, string>;
}

/** The error object supabase-js returns (PostgrestError), or the adapter's own `row_missing`. */
export interface PostgrestLikeError {
  code?: string;
  message?: string;
  details?: string | null;
}

/** After this many failures that connectivity can't explain, a row is rejected. */
export const MAX_TEMPORARY_ATTEMPTS = 20;
/** The same for a whole record (replace-record.ts), a much larger request. */
export const MAX_RECORD_ATTEMPTS = 5;

/** Tables of the same match: a missing parent there arrives through its own replication. */
const IN_MATCH_TABLES = new Set(["matches", "sets", "player_stats"]);

export function referencedTable(details: string | null | undefined): string | null {
  const match = /is not present in table "([^"]+)"/.exec(details ?? "");
  return match ? match[1] : null;
}

export function classifyPushError(error: PostgrestLikeError, status: number): ClassifiedError {
  const code = error.code ?? "";
  const message = error.message ?? "";

  if (code === "P0001" && message === "scorer_mismatch") return { kind: "superseded", code: "scorer_mismatch" };
  if (code === "row_missing") return { kind: "permanent", code: "deleted_on_server" };
  if (code === "23503") {
    const table = referencedTable(error.details);
    if (table && IN_MATCH_TABLES.has(table)) return { kind: "temporary", code: "parent_missing", params: { table } };
    return { kind: "permanent", code: "reference_missing", params: { table: table ?? "unknown" } };
  }
  // Before 42501: a request sent with the anon key (refresh failed, no session) gets 401 + 42501.
  if (status === 401 || code === "PGRST301" || code === "PGRST303" || /jwt expired/i.test(message)) {
    return { kind: "temporary", code: "auth" };
  }
  if (code === "42501") return { kind: "permanent", code: "rls" };
  if (code === "23505") return { kind: "permanent", code: "duplicate" };
  if (code === "42703" || code === "PGRST204") return { kind: "permanent", code: "schema_mismatch" };
  if (code === "23514" || code === "23502" || code.startsWith("22")) return { kind: "permanent", code: "invalid_data" };
  if (status === 0 || status === 408) return { kind: "temporary", code: "network" };
  if (status === 429 || status >= 500) return { kind: "temporary", code: "server" };
  return { kind: "temporary", code: "unknown" };
}

/** Network, auth and server outages never turn into rejections, however long they last. */
export function countsTowardsAttemptLimit(code: SyncErrorCode): boolean {
  return code === "parent_missing" || code === "unknown" || code === "too_slow";
}

/**
 * Discarding refused changes (SyncManager.discardRejected) couldn't run, nothing was changed:
 * `other-tab` another tab of the app replicates the matches and didn't hand over in time;
 * `timeout` the server's version of the rows couldn't be read in time.
 */
export class DiscardBlockedError extends Error {
  constructor(readonly reason: "other-tab" | "timeout") {
    super(reason === "other-tab" ? "another tab replicates the matches" : "the server could not be read in time");
    this.name = "DiscardBlockedError";
  }
}

/**
 * An action was not recorded, and nothing changed on this device: `scoring-moved` this device may not write the match
 * now (another one scores it, or scoring was not obtained yet); `screen-behind` the screen shows an older score than
 * the one stored here.
 */
export class WriteRefusedError extends Error {
  constructor(readonly reason: "scoring-moved" | "screen-behind") {
    super(reason === "scoring-moved" ? "this device may not write the match" : "the screen is behind the stored match");
    this.name = "WriteRefusedError";
  }
}
