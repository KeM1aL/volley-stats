import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { CourtDiagram } from "@/components/matches/live/court-diagram";
import { PlayerSelector } from "@/components/matches/live/player-selector";
import type { ButtonProps } from "@/components/ui/button";
import { SetSetup } from "@/components/sets/set-setup";
import { PlayerPosition, PlayerRole } from "@/lib/enums";
import { emptyLineup, existingPositions, lineupFromSet, setRole, type SetLineup } from "@/lib/matches/set-lineup";
import type { Match, Set, Team, TeamMember } from "@/lib/types";
import { aSet, AWAY_TEAM_ID, HOME_TEAM_ID } from "../helpers/fixtures";
import { renderHtml } from "../helpers/render";

/** The click handler of each button of the last rendered screen, by test id: the tests have no DOM to click in. */
const clicks = vi.hoisted(() => new Map<string, () => unknown>());
vi.mock("@/components/ui/button", async (importOriginal) => {
  const { Button } = await importOriginal<typeof import("@/components/ui/button")>();
  return {
    Button: (props: ButtonProps & { "data-testid"?: string }) => {
      if (props["data-testid"]) clicks.set(props["data-testid"], props.onClick as () => unknown);
      return createElement(Button, props);
    },
  };
});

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
      lineup: emptyLineup,
      onLineupChange: () => {},
      servingTeamId: null,
      onServingTeamChange: () => {},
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

describe("the lineup of the set setup", () => {
  const PLAYER_IDS = ["a", "b", "c", "d", "e", "f"];
  const players = [...PLAYER_IDS, "lib"].map(
    (id, index) => ({ id, name: `Name ${id}`, number: index + 1 }) as TeamMember
  );
  const playerById = new Map(players.map((player) => [player.id, player]));
  const FORMATS = [
    { format: "2x2", shown: ["#1", "#2"], rotated: ["#2", "#1"] },
    { format: "3x3", shown: ["#1", "#2", "#3"], rotated: ["#2", "#3", "#1"] },
    { format: "4x4", shown: ["#1", "#2", "#3", "#4"], rotated: ["#2", "#3", "#4", "#1"] },
    { format: "6x6", shown: ["#1", "#2", "#3", "#4", "#5", "#6"], rotated: ["#2", "#3", "#4", "#5", "#6", "#1"] },
  ];

  /** The next set of a match (the second one, unless told otherwise), after one the players started in order. */
  function nextSetSetup(format: string, options: { rotation?: boolean; setNumber?: number; servingTeamId?: string } = {}) {
    const { rotation = true, setNumber = 2, servingTeamId = null } = options;
    const existing = existingPositions(format);
    const starters = Object.fromEntries(existing.map((position, index) => [position, PLAYER_IDS[index]]));
    const roles = Object.fromEntries(existing.map((_, index) => [PLAYER_IDS[index], PlayerRole.OUTSIDE_HITTER]));
    if (format === "6x6") Object.assign(roles, { a: PlayerRole.SETTER, lib: PlayerRole.LIBERO });
    const firstSet = aSet(MATCH_ID, { status: "completed", first_lineup: starters, player_roles: roles }) as unknown as Set;
    let lineup: SetLineup = lineupFromSet(firstSet, playerById, existing);
    const started: Set[] = [];
    const html = () =>
      renderHtml(
        createElement(SetSetup, {
          match: { id: MATCH_ID, match_formats: { format, rotation, sets_to_win: 3 } } as Match,
          sets: [firstSet],
          setNumber,
          lineup,
          onLineupChange: (change) => {
            lineup = change(lineup);
          },
          servingTeamId,
          onServingTeamChange: () => {},
          players,
          playerById,
          homeTeam: { id: HOME_TEAM_ID, name: "Home" } as Team,
          awayTeam: { id: AWAY_TEAM_ID, name: "Away" } as Team,
          onComplete: async (set) => void started.push(set),
        })
      );
    return {
      html,
      /** What the court shows, position after position. */
      court: () => [...html().matchAll(/data-testid="court-position-p\d".*?<span[^>]*>(.*?)<\/span>/g)].map((m) => m[1]),
      click: async (testId: string) => {
        html();
        await clicks.get(testId)!();
      },
      started,
      roles,
    };
  }

  it.each(FORMATS)("turns by one position with the button in $format, even when the format does not rotate", async ({ format, shown, rotated }) => {
    for (const rotation of [true, false]) {
      const setup = nextSetSetup(format, { rotation });
      expect(setup.court()).toEqual(shown);
      await setup.click("rotate-players-btn");
      expect(setup.court()).toEqual(rotated);
    }
  });

  it("starts the set as displayed, with nothing typed", async () => {
    const setup = nextSetSetup("6x6");
    await setup.click("start-set-btn");
    const starters = { p1: "a", p2: "b", p3: "c", p4: "d", p5: "e", p6: "f" };
    expect(setup.started).toHaveLength(1);
    expect(setup.started[0]).toMatchObject({ set_number: 2, first_lineup: starters, current_lineup: starters });
    expect(setup.started[0].player_roles).toEqual(setup.roles);
  });

  it("starts the set as displayed after two rotations", async () => {
    const setup = nextSetSetup("6x6");
    await setup.click("rotate-players-btn");
    await setup.click("rotate-players-btn");
    await setup.click("start-set-btn");
    const rotatedTwice = { p1: "c", p2: "d", p3: "e", p4: "f", p5: "a", p6: "b" };
    expect(setup.started[0]).toMatchObject({ first_lineup: rotatedTwice, current_lineup: rotatedTwice });
    expect(setup.started[0].player_roles).toEqual(setup.roles);
  });

  it("shows the team chosen to serve the deciding set and starts with it", async () => {
    const placeholder = ">Select serving team</span>";
    const notChosen = nextSetSetup("6x6", { setNumber: 5 });
    expect(notChosen.html()).toContain(placeholder);
    await notChosen.click("start-set-btn");
    expect(notChosen.started).toEqual([]);

    // Home: the team served first in the previous set, so not the one the setup would deduce by itself
    const chosen = nextSetSetup("6x6", { setNumber: 5, servingTeamId: HOME_TEAM_ID });
    expect(chosen.html()).not.toContain(placeholder);
    await chosen.click("start-set-btn");
    expect(chosen.started[0]).toMatchObject({ first_server_team_id: HOME_TEAM_ID, server_team_id: HOME_TEAM_ID });
  });

  it("offers the rotation at the first set too, away from the button that turns the court drawing", () => {
    const html = setSetupHtml({ setsToWin: 3, setNumber: 1 });
    expect(html).toContain('data-testid="rotate-players-btn"');
    expect(html).toContain("Rotate Players");
    expect(html).toContain("Rotate Court");
  });
});

describe("picking a player for a position", () => {
  const setter = { id: "a", name: "Name a", number: 1, position: "setter" } as TeamMember;
  const opposite = { id: "b", name: "Name b", number: 2, position: "opposite" } as TeamMember;
  const { P1 } = PlayerPosition;

  /** The props of the first element of a component in what another one returned. */
  function propsOf<P>(tree: ReactNode, component: (props: P) => ReactNode): P | null {
    if (Array.isArray(tree)) return tree.map((child) => propsOf(child, component)).find(Boolean) ?? null;
    if (!isValidElement(tree)) return null;
    const { type, props } = tree as ReactElement<{ children?: ReactNode }>;
    return type === component ? (props as P) : propsOf(props.children, component);
  }

  /** The lineup once the scorer opened P1 and picked the player there. */
  function pickAtP1(lineup: SetLineup, player: TeamMember): SetLineup {
    let picked = lineup;
    let pick: ((player: TeamMember) => void) | undefined;
    // Calls the screen as a hook would be, to reach the state it keeps: which position is open
    const useScreen = SetSetup;
    function Screen() {
      const tree = useScreen({
        match: { id: MATCH_ID, match_formats: { format: "2x2", sets_to_win: 3 } } as Match,
        sets: [],
        setNumber: 1,
        lineup,
        onLineupChange: (change) => {
          picked = change(picked);
        },
        servingTeamId: null,
        onServingTeamChange: () => {},
        players: [setter, opposite],
        playerById: new Map([setter, opposite].map((member) => [member.id, member])),
        homeTeam: { id: HOME_TEAM_ID, name: "Home" } as Team,
        awayTeam: { id: AWAY_TEAM_ID, name: "Away" } as Team,
        onComplete: async () => {},
      });
      pick = propsOf(tree, PlayerSelector)?.onPlayerSelect;
      if (!pick) propsOf(tree, CourtDiagram)!.onSelect!(P1);
      return null;
    }
    renderHtml(createElement(Screen));
    pick!(player);
    return picked;
  }

  it("keeps the role chosen by hand when it is the player already there", () => {
    const placed = pickAtP1(emptyLineup, setter);
    expect(placed).toMatchObject({ positions: { p1: "a" }, roles: { a: PlayerRole.SETTER } });

    const chosenByHand = setRole(placed, P1, PlayerRole.MIDDLE_HITTER);
    expect(pickAtP1(chosenByHand, setter)).toEqual(chosenByHand);
    expect(pickAtP1(chosenByHand, opposite)).toMatchObject({ positions: { p1: "b" }, roles: { b: PlayerRole.OPPOSITE } });
  });
});
