import { createElement } from "react";
import { describe, expect, it } from "vitest";
import { TeamStats } from "@/components/matches/history/team-stats";
import type { Match, MatchFormat } from "@/lib/types";
import { AWAY_TEAM_ID, HOME_TEAM_ID } from "../helpers/fixtures";
import { renderHtml } from "../helpers/render";

const match = (home_score: number | null, away_score: number | null, overrides: Partial<Match> = {}) =>
  ({
    status: "completed",
    home_team_id: HOME_TEAM_ID,
    away_team_id: AWAY_TEAM_ID,
    home_score,
    away_score,
    home_total: null,
    away_total: null,
    match_formats: { sets_to_win: 3 } as MatchFormat,
    ...overrides,
  }) as Match;

const record = (matches: Match[]) => renderHtml(createElement(TeamStats, { teamId: HOME_TEAM_ID, matches }));

const PLAYED = [match(3, 0), match(3, 2), match(1, 3), match(2, 3, { home_team_id: AWAY_TEAM_ID, away_team_id: HOME_TEAM_ID })];

describe("the team record", () => {
  it("counts the matches a team won", () => {
    const html = record(PLAYED);
    expect(html).toContain("75.0%");
    expect(html).toContain("3 wins out of 4 matches");
    expect(html.match(/bg-green-500/g)).toHaveLength(3);
    expect(html.match(/bg-red-500/g)).toHaveLength(1);
  });

  it.each([
    ["at 1-1", match(1, 1)],
    ["at 1-0", match(1, 0)],
    ["at 0-2", match(0, 2)],
    ["at 0-0", match(0, 0)],
    ["before any score", match(null, null)],
  ])("is the same with a match interrupted %s", (_score, interrupted) => {
    expect(record([interrupted, ...PLAYED, interrupted])).toBe(record(PLAYED));
    expect(record([interrupted])).toBe(record([]));
  });

  it("keeps an imported result that doesn't fit the format", () => {
    expect(record([match(2, 0, { home_total: 50, away_total: 30 })])).toContain("1 wins out of 1 matches");
  });
});
