import type { Match } from "@/lib/types";

/**
 * The home and away teams of a match, or null when one is missing. `teamsById` comes from the local
 * database (`findByIds`), whose order says nothing about which team plays at home.
 */
export function homeAndAwayTeams<T>(
  match: Pick<Match, "home_team_id" | "away_team_id">,
  teamsById: ReadonlyMap<string, T>
): { home: T; away: T } | null {
  const home = teamsById.get(match.home_team_id);
  const away = teamsById.get(match.away_team_id);
  return home && away ? { home, away } : null;
}
