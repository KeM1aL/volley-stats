import type { Match } from "@/lib/types";

type ClosedMatch = Pick<
  Match,
  "status" | "home_score" | "away_score" | "home_total" | "away_total" | "match_formats"
>;

/**
 * Whether the match was closed before a team won it (rain, injury, gym closing): it is completed, yet neither team
 * has the sets the format asks for. The only place this is decided. Needs `match_formats`: without it the answer
 * is no. A match whose official result was imported (`home_total`/`away_total`) is over, whatever its format says.
 */
export function isInterruptedMatch(match: ClosedMatch): boolean {
  if (match.status !== "completed" || !match.match_formats) return false;
  if (match.home_total != null || match.away_total != null) return false;
  // A match imported before it was played has no score until its first set is won.
  return Math.max(match.home_score ?? 0, match.away_score ?? 0) < match.match_formats.sets_to_win;
}

/** The status to show (`enums.matchStatus.*`): the stored one, or "interrupted". */
export function shownMatchStatus(match: ClosedMatch): string {
  return isInterruptedMatch(match) ? "interrupted" : match.status;
}
