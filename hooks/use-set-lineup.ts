import { useState } from "react";
import { type LineupDraft, type SetLineup, existingPositions, setupLineup } from "@/lib/matches/set-lineup";
import type { Set, TeamMember } from "@/lib/types";

/**
 * The lineup being prepared for the set that follows `previousSet` (null: the first set). It starts as the one
 * the previous set started with. Kept by the page, not by the setup screen: turning the phone mounts another one.
 */
export function useSetLineup(
  previousSet: Set | null,
  playerById: ReadonlyMap<string, TeamMember>,
  format: string | undefined
) {
  const [draft, setDraft] = useState<LineupDraft | null>(null);
  const lineupWith = (current: LineupDraft | null) =>
    setupLineup(current, previousSet, playerById, existingPositions(format));

  return {
    lineup: lineupWith(draft),
    changeLineup: (change: (lineup: SetLineup) => SetLineup) =>
      setDraft((current) => ({
        previousSetId: previousSet?.id ?? null,
        lineup: change(lineupWith(current)),
      })),
  };
}
