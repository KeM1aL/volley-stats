"use client";

import { useEffect, useState } from "react";
import { useLocalDb } from "@/components/providers/local-database-provider";

export interface MatchLabel {
  /** "Home – Away · 07/10/2026" */
  text: string;
  teamIds: [home: string, away: string];
}

/** What names each match and leads to it, read from the local database. */
export function useMatchLabels(matchIds: string[]): Map<string, MatchLabel> {
  const { localDb } = useLocalDb();
  const [labels, setLabels] = useState<Map<string, MatchLabel>>(new Map());
  const key = matchIds.join(",");

  useEffect(() => {
    const ids = key ? key.split(",") : [];
    if (!localDb || ids.length === 0) return;
    let cancelled = false;
    void (async () => {
      const matches = await localDb.matches.findByIds(ids).exec();
      const teamIds = [...matches.values()].flatMap((match) => [match.home_team_id, match.away_team_id]);
      const teams = await localDb.teams.findByIds(teamIds).exec();
      const next = new Map<string, MatchLabel>();
      for (const [id, match] of matches) {
        const home = teams.get(match.home_team_id)?.name ?? "?";
        const away = teams.get(match.away_team_id)?.name ?? "?";
        next.set(id, {
          text: `${home} – ${away} · ${new Date(match.date).toLocaleDateString()}`,
          teamIds: [match.home_team_id, match.away_team_id],
        });
      }
      if (!cancelled) setLabels(next);
    })();
    return () => {
      cancelled = true;
    };
  }, [localDb, key]);

  return labels;
}
