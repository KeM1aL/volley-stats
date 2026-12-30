import { createElement } from "react";
import { describe, expect, it } from "vitest";
import { SetSetup } from "@/components/sets/set-setup";
import type { Match, Set, Team } from "@/lib/types";
import { aSet, AWAY_TEAM_ID, HOME_TEAM_ID } from "../helpers/fixtures";
import { renderHtml } from "../helpers/render";

const MATCH_ID = "20000000-0000-4000-8000-000000000001";
const SERVING_TEAM_SELECT = 'data-testid="serving-team-select"';

function setSetupHtml(options: { setsToWin: number; setNumber: number; onUndo?: () => Promise<void> }): string {
  const match = {
    id: MATCH_ID,
    match_formats: { format: "6x6", sets_to_win: options.setsToWin },
  } as Match;
  const sets = Array.from(
    { length: options.setNumber - 1 },
    (_, index) => aSet(MATCH_ID, { set_number: index + 1, status: "completed" }) as unknown as Set
  );
  return renderHtml(
    createElement(SetSetup, {
      match,
      sets,
      setNumber: options.setNumber,
      players: [],
      playerById: new Map(),
      homeTeam: { id: HOME_TEAM_ID, name: "Home" } as Team,
      awayTeam: { id: AWAY_TEAM_ID, name: "Away" } as Team,
      onComplete: async () => {},
      onUndo: options.onUndo,
    })
  );
}

describe("which team serves a new set", () => {
  it("is asked at sets 1 and 3 of a match in two sets to win", () => {
    expect(setSetupHtml({ setsToWin: 2, setNumber: 1 })).toContain(SERVING_TEAM_SELECT);
    expect(setSetupHtml({ setsToWin: 2, setNumber: 2 })).not.toContain(SERVING_TEAM_SELECT);
    expect(setSetupHtml({ setsToWin: 2, setNumber: 3 })).toContain(SERVING_TEAM_SELECT);
  });

  it("is asked at sets 1 and 5 of a match in three sets to win", () => {
    const asked = [1, 2, 3, 4, 5].filter((setNumber) =>
      setSetupHtml({ setsToWin: 3, setNumber }).includes(SERVING_TEAM_SELECT)
    );
    expect(asked).toEqual([1, 5]);
  });

  it("is asked at set 9, not at set 5, of a match in five sets to win", () => {
    expect(setSetupHtml({ setsToWin: 5, setNumber: 5 })).not.toContain(SERVING_TEAM_SELECT);
    expect(setSetupHtml({ setsToWin: 5, setNumber: 9 })).toContain(SERVING_TEAM_SELECT);
  });
});

describe("the title of the set setup", () => {
  it.each([
    { setsToWin: 1, setNumber: 1, title: "First Set Setup" },
    { setsToWin: 2, setNumber: 3, title: "Tie-Break Setup" },
    { setsToWin: 3, setNumber: 3, title: "Third Set Setup" },
    { setsToWin: 3, setNumber: 5, title: "Tie-Break Setup" },
    { setsToWin: 5, setNumber: 5, title: "Set 5 Setup" },
  ])("is $title for set $setNumber with $setsToWin set(s) to win", ({ setsToWin, setNumber, title }) => {
    expect(setSetupHtml({ setsToWin, setNumber })).toContain(`>${title}</h2>`);
  });
});

describe("undo from the set setup", () => {
  it("is offered only when there is something to undo", () => {
    expect(setSetupHtml({ setsToWin: 3, setNumber: 2, onUndo: async () => {} })).toContain('data-testid="undo-btn"');
    expect(setSetupHtml({ setsToWin: 3, setNumber: 2 })).not.toContain('data-testid="undo-btn"');
  });
});
