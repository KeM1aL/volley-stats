import type { WithDeleted } from "rxdb";
import { setWinner, type ScoringRules } from "@/lib/matches/set-winner";
import { docsEqual } from "./conflict-handler";
import { isoToMicros } from "./timestamps";
import { MATCH_COLLECTIONS, type MatchCollectionName } from "./types";

/** One side's rows of a match, deleted ones included: this device's, or the server's. */
export type MatchRecord = Record<MatchCollectionName, WithDeleted<any>[]>;

/** A record made table by table. */
export const eachTable = (rowsOf: (table: MatchCollectionName) => WithDeleted<any>[]): MatchRecord =>
  Object.fromEntries(MATCH_COLLECTIONS.map((table) => [table, rowsOf(table)])) as MatchRecord;

export type Side = "here" | "server";

/** A score in numbers, for a person to compare. */
export interface ScoreSummary {
  /** From the last point of the set, else from its row. */
  sets: { number: number; home: number; away: number }[];
  /** Live rows of live sets. */
  points: number;
  statistics: number;
  events: number;
  /** When the latest of these rows was recorded. */
  lastActionAt: string | null;
}

const byId = (rows: WithDeleted<any>[]): Map<string, WithDeleted<any>> => new Map(rows.map((row) => [row.id, row]));

/** Comments and events outside the sets are kept from both sides, so they never count for either. */
export const isLooseEvent = (table: MatchCollectionName, row: { set_id?: string | null }): boolean =>
  table === "events" && !row.set_id;

/** How far a record goes. */
export interface Completeness {
  won: boolean;
  rallies: number;
}

/** Strictly: a match won beats one that isn't, then the most rallies played. An advice for the person who chooses. */
export const goesFurther = (a: Completeness, b: Completeness): boolean =>
  a.won === b.won ? a.rallies > b.rallies : a.won;

/** `rules` null: the format isn't on this device, only the rallies count. */
export function completeness(record: MatchRecord, other: MatchRecord, rules: ScoringRules | null): Completeness {
  const sets = playedSets(record, other);
  return { won: rules !== null && isWon(sets, rules), rallies: rallies(sets) };
}

/**
 * The rows a record is made of: the live rows of its live sets. A removed set can keep live rows (a timeout of an
 * undone set): they are no part of it.
 */
export function recordRows(rows: MatchRecord): Omit<MatchRecord, "matches"> {
  const sets = rows.sets.filter((set) => !set._deleted);
  const ids = new Set(sets.map((set) => set.id));
  const ofSets = (list: WithDeleted<any>[]) => list.filter((row) => !row._deleted && ids.has(row.set_id));
  return {
    sets,
    player_stats: ofSets(rows.player_stats),
    score_points: ofSets(rows.score_points),
    events: ofSets(rows.events),
  };
}

export function summarize(rows: MatchRecord): ScoreSummary {
  const { sets, player_stats, score_points, events } = recordRows(rows);
  const actions = [...player_stats, ...score_points, ...events].map((row) => row.created_at).filter((at) => isoToMicros(at) !== null);
  return {
    sets: [...sets]
      .sort((a, b) => a.set_number - b.set_number)
      .map((set) => {
        const points = score_points.filter((point) => point.set_id === set.id);
        const last = points.reduce((latest, point) => (point.point_number >= latest.point_number ? point : latest), points[0]);
        const { home_score, away_score } = last ?? set;
        return { number: set.set_number, home: home_score ?? 0, away: away_score ?? 0 };
      }),
    points: score_points.length,
    statistics: player_stats.length,
    events: events.length,
    lastActionAt: actions.reduce((latest, at) => (isoToMicros(at)! > (isoToMicros(latest) ?? 0) ? at : latest), null),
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

/** A point number recorded twice (two devices on the same match) is one rally. An old set may have no score. */
function rallies(sets: PlayedSet[]): number {
  return sets.reduce((total, { rows, points }) => {
    if (points.length > 0) return total + new Set(points.map((point) => point.point_number)).size;
    return total + Math.max(0, ...rows.map((row) => (row.home_score ?? 0) + (row.away_score ?? 0)));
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
  const winners = new Set(scores.map((row) => setWinner(rules, number, row.home_score ?? 0, row.away_score ?? 0)));
  return winners.size === 1 ? [...winners][0] : null;
}
