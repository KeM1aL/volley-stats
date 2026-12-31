import { createElement, useState } from "react";
import { describe, expect, it } from "vitest";
import { useSetLineup } from "@/hooks/use-set-lineup";
import { PlayerPosition, PlayerRole } from "@/lib/enums";
import { placePlayer, rotateLineup, setRole, type SetLineup } from "@/lib/matches/set-lineup";
import type { Set, TeamMember } from "@/lib/types";
import { aSet } from "../helpers/fixtures";
import { renderHtml } from "../helpers/render";

type Change = (lineup: SetLineup) => SetLineup;
interface Step {
  previousSet: Set | null;
  available: string[];
  /** What the scorer does on this step's screen, one after the other. */
  changes?: Change[];
  /** The team the scorer then chooses to serve. */
  serving?: string;
}

/** Goes through the steps in one mounted component and returns what each step showed at first. */
function playSets(steps: Step[]) {
  const shown: Array<{ lineup: SetLineup; servingTeamId: string | null }> = [];
  function Page() {
    const [step, setStep] = useState(0);
    const { previousSet, available, changes = [], serving } = steps[step];
    const { lineup, changeLineup, servingTeamId, chooseServingTeam } = useSetLineup(
      previousSet,
      new Map(available.map((id) => [id, { id } as TeamMember])),
      "2x2"
    );
    shown.push({ lineup, servingTeamId });
    if (step < steps.length - 1) {
      changes.forEach(changeLineup);
      if (serving) chooseServingTeam(serving);
      setStep(step + 1);
    }
    return null;
  }
  renderHtml(createElement(Page));
  return shown;
}

const play = (steps: Step[]) => playSets(steps).map(({ lineup }) => lineup);

const previousSet = (id: string) =>
  aSet("match", {
    id,
    first_lineup: { p1: "a", p2: "b" },
    current_lineup: { p1: "b", p2: "a" },
    player_roles: { a: PlayerRole.SETTER, b: PlayerRole.OPPOSITE },
  }) as unknown as Set;
const rotate: Change = (lineup) => rotateLineup(lineup, "2x2");

describe("the lineup being prepared for the next set", () => {
  it("keeps what the scorer changed when the page is updated in the background", () => {
    const [prefilled, changed, updated] = play([
      {
        previousSet: previousSet("set-1"),
        available: ["a", "b"],
        changes: [rotate, (lineup) => setRole(lineup, PlayerPosition.P1, PlayerRole.MIDDLE_HITTER)],
      },
      { previousSet: previousSet("set-1"), available: ["a", "b"] },
      { previousSet: { ...previousSet("set-1"), updated_at: "2030-01-01T00:00:00.000Z" }, available: ["a", "b", "late"] },
    ]);
    expect(prefilled.positions).toEqual({ p1: "a", p2: "b" });
    const expected = { positions: { p1: "b", p2: "a" }, roles: { a: PlayerRole.SETTER, b: PlayerRole.MIDDLE_HITTER }, liberoId: null };
    expect(changed).toEqual(expected);
    expect(updated).toEqual(expected);
  });

  it("applies a change to the lineup as it is then, not as it was displayed", () => {
    const [, changed] = play([
      {
        previousSet: previousSet("set-1"),
        available: ["a", "b"],
        changes: [rotate, (lineup) => placePlayer(lineup, PlayerPosition.P1, "late", "setter")],
      },
      { previousSet: previousSet("set-1"), available: ["a", "b", "late"] },
    ]);
    expect(changed.positions).toEqual({ p1: "late", p2: "a" });
  });

  it("starts again from the previous set at each new set, and finds the changes again after an undo", () => {
    const [first, second, third, undone] = play([
      { previousSet: null, available: ["a", "b"], changes: [(lineup) => placePlayer(lineup, PlayerPosition.P1, "b", null)] },
      { previousSet: previousSet("set-1"), available: ["a", "b"], changes: [rotate] },
      { previousSet: previousSet("set-2"), available: ["a", "b"] },
      { previousSet: previousSet("set-1"), available: ["a", "b"] },
    ]);
    expect(first.positions).toEqual({});
    expect(second.positions).toEqual({ p1: "a", p2: "b" });
    expect(third.positions).toEqual({ p1: "a", p2: "b" });
    expect(undone.positions).toEqual({ p1: "b", p2: "a" });
  });
});

describe("the team chosen to serve the next set", () => {
  const available = ["a", "b"];

  it("is kept with the lineup when the page is updated, and found again after an undo", () => {
    const shown = playSets([
      { previousSet: null, available, serving: "home" },
      { previousSet: null, available: ["a", "b", "late"], changes: [rotate] },
      { previousSet: previousSet("set-1"), available },
      { previousSet: null, available },
    ]);
    expect(shown.map(({ servingTeamId }) => servingTeamId)).toEqual([null, "home", null, "home"]);
  });

  it("is never the one of another set", () => {
    const shown = playSets([
      { previousSet: null, available, serving: "home" },
      { previousSet: previousSet("set-1"), available },
      { previousSet: previousSet("set-2"), available, serving: "away" },
      { previousSet: previousSet("set-2"), available },
    ]);
    expect(shown.map(({ servingTeamId }) => servingTeamId)).toEqual([null, null, null, "away"]);
  });
});
