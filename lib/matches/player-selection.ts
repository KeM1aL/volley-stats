import { PlayerRole } from "@/lib/enums";
import type { Set } from "@/lib/types";

type SetInPlay = Pick<
  Set,
  "server_team_id" | "home_score" | "away_score" | "current_lineup" | "player_roles"
>;

/**
 * The player selected for the next stat once the set on screen changed (a point, an undo, a
 * substitution). A new serve starts from its own selection: our server when we serve, nobody when the
 * opponent does. Any other change keeps the player the user picked, as long as they can still play.
 * `previous` is null when the set is first shown.
 */
export function selectionAfterSetChange(
  previous: SetInPlay | null,
  current: SetInPlay,
  managedTeamId: string,
  selectedPlayerId: string | null
): string | null {
  const weServe = current.server_team_id === managedTeamId;
  const server = weServe ? (current.current_lineup.p1 ?? null) : null;

  const newServe =
    !previous ||
    previous.server_team_id !== current.server_team_id ||
    (weServe &&
      (previous.current_lineup.p1 !== current.current_lineup.p1 ||
        previous.home_score !== current.home_score ||
        previous.away_score !== current.away_score));
  if (newServe || !selectedPlayerId) return server;

  const canPlay =
    Object.values(current.current_lineup).includes(selectedPlayerId) ||
    current.player_roles[selectedPlayerId] === PlayerRole.LIBERO;
  return canPlay ? selectedPlayerId : server;
}
