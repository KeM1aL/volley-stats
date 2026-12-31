import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { MatchHistoryTable } from "@/components/matches/history/match-history-table";
import type { Match, MatchFormat, User } from "@/lib/types";
import { AWAY_TEAM_ID, HOME_TEAM_ID } from "../helpers/fixtures";
import { renderHtml } from "../helpers/render";

const user = vi.hoisted(() => ({ id: "user-1", profile: {}, teamMembers: [{ team_id: "" }], clubMembers: [] }));
vi.mock("@/contexts/auth-context", () => ({ useAuth: () => ({ user: user as unknown as User }) }));
vi.mock("@/components/providers/local-database-provider", () => ({ useLocalDb: () => ({ localDb: null }) }));
vi.mock("@/hooks/use-match-api", () => ({ useMatchApi: () => ({}) }));
vi.mock("@/hooks/use-team-members-api", () => ({ useTeamMembersApi: () => ({}) }));
vi.mock("@/hooks/use-sync-status", () => ({ useSyncStatus: () => null }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => {} }) }));

const LOCALES = ["en", "es", "fr", "it", "pt"];

async function listHtml(overrides: Partial<Match>, locale = "en") {
  user.teamMembers[0].team_id = HOME_TEAM_ID;
  const match = {
    id: "20000000-0000-4000-8000-000000000001",
    date: "2026-10-01T18:00:00.000Z",
    status: "completed",
    home_team_id: HOME_TEAM_ID,
    away_team_id: AWAY_TEAM_ID,
    home_team: { id: HOME_TEAM_ID, name: "Home" },
    away_team: { id: AWAY_TEAM_ID, name: "Away" },
    home_score: 1,
    away_score: 0,
    home_total: null,
    away_total: null,
    match_formats: { sets_to_win: 3 } as MatchFormat,
    ...overrides,
  } as Match;
  const { default: messages } = await import(`../../../messages/${locale}/index.ts`);
  const html = renderHtml(createElement(MatchHistoryTable, { matches: [match] }), { locale, messages });
  const count = (text: string) => html.split(text).length - 1;
  return { html, count, messages };
}

// Every match is in the list twice: a card for narrow screens, a table row for wide ones.
describe("a match in the match list", () => {
  it.each(LOCALES)("reads interrupted, not completed, when no team won it (%s)", async (locale) => {
    const { count, messages } = await listHtml({}, locale);
    expect(count(`>${messages.enums.matchStatus.interrupted}<`)).toBe(2);
    expect(count(`>${messages.enums.matchStatus.completed}<`)).toBe(0);
  });

  it("has both the statistics and the live page's button when interrupted", async () => {
    const { count } = await listHtml({});
    expect(count('title="Match Statistics"')).toBe(2);
    expect(count('title="Live Match"')).toBe(2);
  });

  it("reads 0 - 0 when interrupted before it had a score", async () => {
    const { html } = await listHtml({ home_score: null, away_score: null });
    expect(html).toMatch(/>0 - 0</);
  });

  it("keeps the statistics button only once a team won it", async () => {
    const { count } = await listHtml({ home_score: 3 });
    expect(count(">Completed<")).toBe(2);
    expect(count('title="Match Statistics"')).toBe(2);
    expect(count('title="Live Match"')).toBe(0);
  });

  it("keeps the live page's button only while in progress", async () => {
    const { count } = await listHtml({ status: "live" });
    expect(count(">Live<")).toBe(2);
    expect(count('title="Match Statistics"')).toBe(0);
    expect(count('title="Live Match"')).toBe(2);
  });
});
