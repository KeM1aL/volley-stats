import type { WithDeleted } from "rxdb";
import { setWinner, type ScoringRules } from "@/lib/matches/set-winner";
import { docsEqual } from "./conflict-handler";
import { isoToMicros } from "./timestamps";
import type { MatchCollectionName } from "./types";

/** One side's rows of a match, deleted ones included: this device's, or the server's. */
export type MatchRecord = Record<MatchCollectionName, WithDeleted<any>[]>;

const TABLES_OF_A_SET = ["sets", "player_stats", "score_points", "events"] as const;

const byId = (rows: WithDeleted<any>[]): Map<string, WithDeleted<any>> => new Map(rows.map((row) => [row.id, row]));

/** Comments and events outside the sets are kept from both sides, so they never count for either. */
export const isLooseEvent = (table: MatchCollectionName, row: { set_id?: string | null }): boolean =>
  table === "events" && !row.set_id;

/**
 * Whether another device recorded something in the match since this device last knew the server's version: the
 * server has a row this device never had, or deleted one this device has. Rows only this device has, or removed, are
 * its own unsent work. Edited rows don't count: a claim alone changes the match row, and old matches have set rows
 * that disagree with their points.
 *
 * `knownDeleted`: rows this device knew the server had deleted. One of them live here was recorded again on this
 * device (undone online, then redone without network), not deleted by another one.
 */
export function changedElsewhere(
  server: MatchRecord,
  here: MatchRecord,
  knownDeleted: ReadonlySet<string> = new Set()
): boolean {
  return TABLES_OF_A_SET.some((table) => {
    const local = byId(here[table]);
    return server[table].some((row) => {
      if (isLooseEvent(table, row)) return false;
      const mine = local.get(row.id);
      if (!row._deleted) return !mine;
      return !!mine && !mine._deleted && !knownDeleted.has(row.id);
    });
  });
}

/**
 * Whether the record on this device replaces the server's: a match won beats one that isn't, then the most rallies
 * played. The server's stays on a tie. `rules` null: the format isn't on this device, only the rallies count.
 */
export function isMoreComplete(here: MatchRecord, server: MatchRecord, rules: ScoringRules | null): boolean {
  const theirs = withoutReplacedRows(server, here);
  const mySets = playedSets(here, theirs);
  const theirSets = playedSets(theirs, here);
  if (rules) {
    const won = isWon(mySets, rules);
    if (won !== isWon(theirSets, rules)) return won;
  }
  return rallies(mySets) > rallies(theirSets);
}

/**
 * The server's record without the rows this device already replaced by its own record (removed here, with the time of
 * the server's version: an undo moves it). An upload cut midway leaves both on the server; counted together, they
 * would look like a longer match than either device recorded.
 */
function withoutReplacedRows(server: MatchRecord, here: MatchRecord): MatchRecord {
  const kept = (table: MatchCollectionName) => {
    const local = byId(here[table]);
    return server[table].filter((row) => {
      const mine = local.get(row.id);
      return !mine?._deleted || isoToMicros(mine.updated_at) !== isoToMicros(row.updated_at);
    });
  };
  return {
    matches: server.matches,
    sets: kept("sets"),
    player_stats: kept("player_stats"),
    score_points: kept("score_points"),
    events: kept("events"),
  };
}

interface PlayedSet {
  number: number;
  rows: WithDeleted<any>[];
  points: WithDeleted<any>[];
}

/**
 * The sets of a record with their points. They are counted from the points, never from the set rows, which an older
 * score written over them can contradict. Only a set without any point (old matches) counts by its row; not when the
 * other side has the same row with points: then it is that side's own upload, cut before its points.
 */
function playedSets(record: MatchRecord, other: MatchRecord): PlayedSet[] {
  const sets = new Map<number, PlayedSet>();
  const setById = new Map<string, PlayedSet>();
  for (const row of record.sets) {
    if (row._deleted) continue;
    const played: PlayedSet = sets.get(row.set_number) ?? { number: row.set_number, rows: [], points: [] };
    played.rows.push(row);
    sets.set(row.set_number, played);
    setById.set(row.id, played);
  }
  for (const point of record.score_points) {
    if (!point._deleted) setById.get(point.set_id)?.points.push(point);
  }
  const otherSets = byId(other.sets);
  const otherSetsWithPoints = new Set(other.score_points.filter((point) => !point._deleted).map((point) => point.set_id));
  for (const played of sets.values()) {
    played.rows = played.rows.filter((row) => !otherSetsWithPoints.has(row.id) || !docsEqual(row, otherSets.get(row.id)));
  }
  return [...sets.values()];
}

/** A point number recorded twice (two devices on the same match) is one rally. */
function rallies(sets: PlayedSet[]): number {
  return sets.reduce((total, { rows, points }) => {
    if (points.length > 0) return total + new Set(points.map((point) => point.point_number)).size;
    return total + Math.max(0, ...rows.map((row) => row.home_score + row.away_score));
  }, 0);
}

function isWon(sets: PlayedSet[], rules: ScoringRules): boolean {
  const winners = sets.map((set) => winnerOf(set, rules));
  return (["home", "away"] as const).some(
    (side) => winners.filter((winner) => winner === side).length >= rules.sets_to_win
  );
}

/** Null too when the last point, or the row of a set without points, exists with scores that disagree. */
function winnerOf({ number, rows, points }: PlayedSet, rules: ScoringRules): "home" | "away" | null {
  const lastNumber = Math.max(...points.map((point) => point.point_number));
  const scores = points.length > 0 ? points.filter((point) => point.point_number === lastNumber) : rows;
  const winners = new Set(scores.map((row) => setWinner(rules, number, row.home_score, row.away_score)));
  return winners.size === 1 ? [...winners][0] : null;
}
