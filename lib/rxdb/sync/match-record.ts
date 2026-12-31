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

/** How far a record goes. */
export interface Completeness {
  won: boolean;
  rallies: number;
}

/** Strictly: a match won beats one that isn't, then the most rallies played. */
export const goesFurther = (a: Completeness, b: Completeness): boolean =>
  a.won === b.won ? a.rallies > b.rallies : a.won;

/** `rules` null: the format isn't on this device, only the rallies count. */
export function completeness(record: MatchRecord, other: MatchRecord, rules: ScoringRules | null): Completeness {
  const sets = playedSets(record, other);
  return { won: rules !== null && isWon(sets, rules), rallies: rallies(sets) };
}

/**
 * The record that the server's rows make, whatever request a replacement stopped after (`uploadsFor`, settlement.ts).
 * All the points change hands in one request, so they are always those of one record; the sets follow. Until then:
 * - a set of the new record is still marked deleted, and has live points written after it. An undo does the opposite:
 *   the set is removed after its points were uploaded;
 * - a set of the replaced record is still there without its points.
 * And at any time, a removed set can have statistics and events left of the record that is not the server's.
 * `server`: the rows as the server returns them, with `_modified`.
 */
export function wholeRecord(server: MatchRecord, rules: ScoringRules | null): MatchRecord {
  const pointsBySet = new Map<string, WithDeleted<any>[]>();
  for (const point of server.score_points) {
    pointsBySet.set(point.set_id, [...(pointsBySet.get(point.set_id) ?? []), point]);
  }
  const pointsOf = (set: WithDeleted<any>) => pointsBySet.get(set.id) ?? [];
  const writtenAt = (row: WithDeleted<any>) => isoToMicros(row._modified) ?? 0;
  const isHidden = (set: WithDeleted<any>) =>
    set._deleted && pointsOf(set).some((point) => !point._deleted && writtenAt(point) > writtenAt(set));
  const hidden = server.sets.filter(isHidden);
  const hiddenNumbers = new Set(hidden.map((set) => set.set_number));
  const isEmptied = (set: WithDeleted<any>) =>
    !set._deleted &&
    pointsOf(set).every((point) => point._deleted) &&
    (hiddenNumbers.has(set.set_number) || (pointsOf(set).length > 0 && set.home_score + set.away_score > 0));
  const setsChange = hidden.length > 0 || server.sets.some(isEmptied);
  const sets = server.sets.map((set) => {
    if (hidden.includes(set)) return { ...set, _deleted: false };
    return isEmptied(set) ? { ...set, _deleted: true } : set;
  });
  const kept = new Set(sets.filter((set) => !set._deleted).map((set) => set.id));
  const isLeft = (row: WithDeleted<any>) => !row._deleted && !!row.set_id && !kept.has(row.set_id);
  const tables = [server.player_stats, server.score_points, server.events];
  if (!setsChange && !tables.some((rows) => rows.some(isLeft))) return server;
  const ofKeptSets = (rows: WithDeleted<any>[]) => rows.map((row) => (isLeft(row) ? { ...row, _deleted: true } : row));
  const record: MatchRecord = {
    matches: server.matches,
    sets,
    player_stats: ofKeptSets(server.player_stats),
    score_points: ofKeptSets(server.score_points),
    events: ofKeptSets(server.events),
  };
  return rules && setsChange ? withScoresOfPoints(record, rules) : record;
}

/** The set rows and the match row may still be those of the replaced record: their scores follow from the points. */
function withScoresOfPoints(record: MatchRecord, rules: ScoringRules): MatchRecord {
  const now = new Date().toISOString();
  const changed = (row: WithDeleted<any>, patch: object) =>
    docsEqual({ ...row, ...patch }, row) ? row : { ...row, ...patch, updated_at: now };
  const played = playedSets(record, { ...record, sets: [], score_points: [] });
  const winners = played.map((set) => winnerOf(set, rules));
  const won = (side: "home" | "away") => winners.filter((winner) => winner === side).length;
  return {
    ...record,
    sets: record.sets.map((set) => {
      const index = played.findIndex((candidate) => candidate.rows.includes(set));
      const last = played[index]?.points.reduce((a, b) => (b.point_number > a.point_number ? b : a), played[index].points[0]);
      if (!last) return set;
      const { home_score, away_score } = last;
      return changed(set, { home_score, away_score, status: winners[index] ? "completed" : "live" });
    }),
    matches: record.matches.map((match) =>
      changed(match, {
        home_score: won("home"),
        away_score: won("away"),
        status: isWon(played, rules) ? "completed" : "live",
      })
    ),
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
