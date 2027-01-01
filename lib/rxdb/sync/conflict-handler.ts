import type { RxConflictHandler } from "rxdb";
import { isoToMicros } from "./timestamps";

const IGNORED_FIELDS = new Set(["_meta", "_rev", "_attachments", "_modified"]);

function normalize(value: unknown, topLevel = false): unknown {
  if (value === null || value === undefined) return null;
  const micros = isoToMicros(value);
  if (micros !== null) return `ts:${micros}`;
  if (Array.isArray(value)) return value.map((item) => normalize(item));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      if (topLevel && IGNORED_FIELDS.has(key)) continue;
      const normalized = normalize((value as Record<string, unknown>)[key]);
      if (normalized !== null) out[key] = normalized;
    }
    return out;
  }
  return value;
}

/**
 * Field-by-field equality of two row versions: timestamps compared as
 * instants (Postgres returns `+00:00` and microseconds, the device writes `Z`
 * and milliseconds), missing equals null, server-only and RxDB bookkeeping
 * fields ignored (at the top level of the document only: a nested JSON key named `_meta` is data).
 */
export function docsEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(normalize(a, true)) === JSON.stringify(normalize(b, true));
}

export function updatedAtMicros(doc: { updated_at?: unknown }): number {
  return isoToMicros(doc.updated_at) ?? 0;
}

/** Rows offered for sending of which nothing is unsent: by the object itself, which RxDB hands over as it is. */
export const copiesOfServer = new WeakSet<object>();

/**
 * One scoring device per match (spec section 3):
 * - the device knew a previous server version → the device's version wins;
 * - no record of the server version (retry after an interrupted push, first
 *   push after the upgrade) → the later `updated_at` wins, ties to the server;
 * - nothing unsent here (a download cut before it was noted) → the server's, whatever the times.
 */
export const matchConflictHandler: RxConflictHandler<any> = {
  isEqual: (a, b) => docsEqual(a, b),
  resolve: async ({ newDocumentState, assumedMasterState, realMasterState }) => {
    if (copiesOfServer.has(newDocumentState)) return realMasterState;
    if (assumedMasterState) return newDocumentState;
    return updatedAtMicros(newDocumentState) > updatedAtMicros(realMasterState) ? newDocumentState : realMasterState;
  },
};

/** Written by the scoring screen alone. A value may come back to the one known, after another the server took. */
const SCORE_FIELDS = new Set(["status", "home_score", "away_score"]);
const PLAYER_LISTS = new Set(["home_available_players", "away_available_players"]);

/**
 * The match row is also edited on the website (date, place) and by the device that adds a late player: only the score,
 * and what this device changed since the version it knew, replace the server's, and the players of both are kept.
 */
export const matchRowConflictHandler: RxConflictHandler<any> = {
  isEqual: matchConflictHandler.isEqual,
  resolve: async (input, context) => {
    const { newDocumentState: mine, assumedMasterState: known, realMasterState: theirs } = input;
    if (!known || copiesOfServer.has(mine)) return matchConflictHandler.resolve(input, context);
    const merged: Record<string, unknown> = { ...theirs };
    for (const field of Object.keys(mine)) {
      if (!SCORE_FIELDS.has(field) && docsEqual({ value: mine[field] }, { value: known[field] })) continue;
      merged[field] = PLAYER_LISTS.has(field) ? [...new Set([...(theirs[field] ?? []), ...(mine[field] ?? [])])] : mine[field];
    }
    return merged as typeof mine;
  },
};
