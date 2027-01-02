import { createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import ChampionshipPage from "@/app/championships/view/page";
import MatchesPage from "@/app/matches/page";
import { isInterruptedMatch } from "@/lib/matches/interrupted";
import { mount, shown } from "../helpers/mount";
import { waitFor } from "../helpers/wait";

const page = vi.hoisted(() => {
  const team = { id: "10000000-0000-4000-8000-000000000001" };
  return {
    params: new URLSearchParams({ id: "70000000-0000-4000-8000-000000000001" }),
    auth: { user: { id: "user-1", profile: { favorite_team_id: team.id, favorite_team: team } } },
    toast: { toast: () => {} },
    // Like the server, gives a match the relations it was asked for, and only those.
    matchApi: {
      getMatchs: async (_filters: unknown, _sort: unknown, joins: string[] = []) => [
        {
          id: "20000000-0000-4000-8000-000000000001",
          status: "completed",
          home_score: 1,
          away_score: 0,
          ...(joins.includes("match_formats") && { match_formats: { sets_to_win: 2 } }),
        },
      ],
    },
    championshipApi: { getChampionships: async () => [{ id: "70000000-0000-4000-8000-000000000001", name: "Regional" }] },
    teamApi: { getTeams: async () => [] },
    clubApi: {},
  };
});
vi.mock("next/navigation", () => ({ useSearchParams: () => page.params, useRouter: () => ({}), notFound: () => {} }));
vi.mock("@/contexts/auth-context", () => ({ useAuth: () => page.auth }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => page.toast }));
vi.mock("@/hooks/use-match-api", () => ({ useMatchApi: () => page.matchApi }));
vi.mock("@/hooks/use-championship-api", () => ({ useChampionshipApi: () => page.championshipApi }));
vi.mock("@/hooks/use-season-api", () => ({ useSeasonApi: () => ({}) }));
vi.mock("@/hooks/use-team-api", () => ({ useTeamApi: () => page.teamApi }));
vi.mock("@/hooks/use-club-api", () => ({ useClubApi: () => page.clubApi }));

const stubbed = vi.hoisted(() => async (...components: string[]) => {
  const { stub } = await import("../helpers/mount");
  return Object.fromEntries(components.map((component) => [component, stub(component)]));
});
vi.mock("@/components/matches/history/match-history-table", () => stubbed("MatchHistoryTable"));
vi.mock("@/components/matches/history/team-stats", () => stubbed("TeamStats"));
vi.mock("@/components/matches/history/statistics-dialog", () => stubbed("StatisticsDialog"));
vi.mock("@/components/matches/new-match-dialog", () => stubbed("NewMatchDialog"));
vi.mock("@/components/clubs/club-select", () => stubbed("ClubSelect"));
vi.mock("@/components/championships/championship-select", () => stubbed("ChampionshipSelect"));
vi.mock("@/components/teams/team-select", () => stubbed("TeamSelect"));
vi.mock("@/components/ui/date-picker-with-range", () => stubbed("DatePickerWithRange"));
vi.mock("@/components/ui/collapsible", () => stubbed("Collapsible", "CollapsibleContent", "CollapsibleTrigger"));
vi.mock("@/components/ui/label", () => stubbed("Label"));
vi.mock("@/components/ui/switch", () => stubbed("Switch"));
vi.mock("@/components/loading-page", () => stubbed("LoadingPage"));
vi.mock("@/components/native/app-breadcrumb", () => stubbed("AppBreadcrumb"));
vi.mock("@/components/championships/ffvb-import-button", () => stubbed("FfvbImportButton"));
vi.mock("@/components/championships/championship-teams-summary", () => stubbed("ChampionshipTeamsSummary"));
vi.mock("@/components/championships/championship-teams-list", () => stubbed("ChampionshipTeamsList"));

let mounted: Awaited<ReturnType<typeof mount>> | undefined;
afterEach(() => mounted?.unmount());

// Without its format a match can't be told interrupted, and nothing else would say so.
it.each([
  ["matches page", MatchesPage],
  ["championship page", ChampionshipPage],
])("the %s loads what it takes to tell an interrupted match", async (_name, Page) => {
  mounted = await mount(createElement(Page));
  await waitFor(() => shown.get("MatchHistoryTable")?.matches.length === 1, { message: "the match in the list" });
  expect(isInterruptedMatch(shown.get("MatchHistoryTable")!.matches[0])).toBe(true);
});
