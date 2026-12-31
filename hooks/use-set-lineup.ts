import { useState } from "react";
import { type LineupDraft, type SetLineup, existingPositions, setupLineup } from "@/lib/matches/set-lineup";
import type { Set, TeamMember } from "@/lib/types";

/**
 * What the scorer prepares for the set that follows `previousSet` (null: the first set): the lineup, which starts
 * as the one the previous set started with, and the serving team, which starts as not chosen (null).
 * Kept by the page, not by the setup screen: turning the phone mounts another one.
 */
export function useSetLineup(
  previousSet: Set | null,
  playerById: ReadonlyMap<string, TeamMember>,
  format: string | undefined
) {
  const previousSetId = previousSet?.id ?? null;
  const [draft, setDraft] = useState<LineupDraft | null>(null);
  const [serving, setServing] = useState<{ previousSetId: string | null; teamId: string } | null>(null);
  const lineupWith = (current: LineupDraft | null) =>
    setupLineup(current, previousSet, playerById, existingPositions(format));

  return {
    lineup: lineupWith(draft),
    changeLineup: (change: (lineup: SetLineup) => SetLineup) =>
      setDraft((current) => ({
        previousSetId,
        lineup: change(lineupWith(current)),
      })),
    servingTeamId: serving?.previousSetId === previousSetId ? serving.teamId : null,
    chooseServingTeam: (teamId: string) => setServing({ previousSetId, teamId }),
  };
}
