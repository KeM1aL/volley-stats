import type { MatchFormat } from "@/lib/types";

/** The rules of a match format that say when a set, then the match, is won. */
export type ScoringRules = Pick<MatchFormat, "sets_to_win" | "point_by_set" | "point_final_set" | "decisive_point">;

/** The side that won the set with this score, or null while it goes on. */
export function setWinner(rules: ScoringRules, setNumber: number, home: number, away: number): "home" | "away" | null {
  //TODO manage 1 set to win & no tie break (means draw possible)
  const tieBreak = rules.sets_to_win * 2 - 1;
  if (setNumber > tieBreak) return null;
  const pointsToWin = setNumber === tieBreak ? rules.point_final_set : rules.point_by_set;
  if (Math.max(home, away) < pointsToWin) return null;
  if (Math.abs(home - away) < (rules.decisive_point ? 1 : 2)) return null;
  return home > away ? "home" : "away";
}
