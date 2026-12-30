import { describe, expect, it } from "vitest";
import { homeAndAwayTeams } from "@/lib/matches/match-teams";
import { AWAY_TEAM_ID, HOME_TEAM_ID } from "../helpers/fixtures";

const match = { home_team_id: HOME_TEAM_ID, away_team_id: AWAY_TEAM_ID };
const home = { id: HOME_TEAM_ID, name: "Home" };
const away = { id: AWAY_TEAM_ID, name: "Away" };

describe("home and away teams of a match", () => {
  it("are the same whatever order the local database returns them in", () => {
    expect(homeAndAwayTeams(match, new Map([[home.id, home], [away.id, away]]))).toEqual({ home, away });
    expect(homeAndAwayTeams(match, new Map([[away.id, away], [home.id, home]]))).toEqual({ home, away });
  });

  it("are unknown when one is not on this device", () => {
    expect(homeAndAwayTeams(match, new Map([[home.id, home]]))).toBeNull();
  });
});
