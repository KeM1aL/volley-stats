import type { RxDocumentData } from "rxdb";
import type { MatchState } from "@/lib/commands/command";
import type { LocalDatabase } from "@/lib/rxdb/collections";
import { storedRows } from "@/lib/rxdb/stored-rows";
import { docsEqual } from "@/lib/rxdb/sync/conflict-handler";
import type { Match, ScorePoint, Set } from "@/lib/types";

/** What the next action of a live match is computed from, as stored on this device. */
export interface ScoreState {
  match: Match;
  /** By set number. The score of the last one is never behind its points. */
  sets: Set[];
  lastSetPoints: ScorePoint[];
}

/** A copy without RxDB's own fields: the storage may hand out the object it keeps. */
function toRow<T>(stored: RxDocumentData<T>): T {
  const { _meta: _m, _rev: _r, _attachments: _a, _deleted: _d, ...row } = structuredClone(stored);
  return row as T;
}

/** Null when the match isn't on this device. */
export async function readScoreState(db: LocalDatabase, matchId: string): Promise<ScoreState | null> {
  const [[match], storedSets] = await Promise.all([
    storedRows(db.matches, { id: matchId }),
    storedRows(db.sets, { match_id: matchId }),
  ]);
  if (!match) return null;
  const sets = storedSets.map(toRow).sort((a, b) => a.set_number - b.set_number || (a.id < b.id ? -1 : 1));
  const lastSet = sets.at(-1);
  const lastSetPoints = lastSet ? (await storedRows(db.score_points, { set_id: lastSet.id })).map(toRow) : [];
  if (lastSet) {
    // The set row arrives through another replication than its points: it can be behind them.
    const home = Math.max(0, ...lastSetPoints.map((point) => point.home_score));
    const away = Math.max(0, ...lastSetPoints.map((point) => point.away_score));
    if (home > lastSet.home_score || away > lastSet.away_score) Object.assign(lastSet, { home_score: home, away_score: away });
  }
  return { match: toRow(match), sets, lastSetPoints };
}

/**
 * Whether the screen shows the score stored on this device. An action is computed from what the screen shows, so one
 * from a screen left behind (another tab scored, the match was read again) would write its old score over the match.
 * Edit times are left out: writing a row moves them without changing the score.
 */
export function showsStoredScore(displayed: MatchState, stored: ScoreState): boolean {
  if (!displayed.match) return false;
  return docsEqual(
    comparable(displayed.match, displayed.sets, displayed.setPoints),
    comparable(stored.match, stored.sets, stored.lastSetPoints)
  );
}

function comparable(match: Match, sets: Set[], lastSetPoints: ScorePoint[]) {
  return {
    match: [match.status, match.home_score, match.away_score],
    sets: sets.map((set) => [
      set.id,
      set.set_number,
      set.status,
      set.home_score,
      set.away_score,
      set.server_team_id,
      set.current_lineup,
    ]),
    lastSetPoints: lastSetPoints.map((point) => point.id).sort(),
  };
}
