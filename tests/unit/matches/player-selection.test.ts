import { describe, expect, it } from "vitest";
import { PlayerRole } from "@/lib/enums";
import { selectionAfterSetChange } from "@/lib/matches/player-selection";
import type { Set } from "@/lib/types";
import { aSet, AWAY_TEAM_ID, HOME_TEAM_ID } from "../helpers/fixtures";

const LINEUP = { p1: "one", p2: "two", p3: "three", p4: "four", p5: "five", p6: "six" };
const ROTATED = { p1: "two", p2: "three", p3: "four", p4: "five", p5: "six", p6: "one" };

const aSetInPlay = (overrides: Partial<Set>) =>
  aSet("match", {
    current_lineup: LINEUP,
    player_roles: { libero: PlayerRole.LIBERO },
    ...overrides,
  }) as unknown as Set;
/** The home team is the managed one. */
const select = (previous: Set | null, current: Set, selected: string | null) =>
  selectionAfterSetChange(previous, current, HOME_TEAM_ID, selected);

const theyServe = aSetInPlay({ server_team_id: AWAY_TEAM_ID, home_score: 3, away_score: 5 });
const weWonTheServe = aSetInPlay({ server_team_id: HOME_TEAM_ID, home_score: 4, away_score: 5, current_lineup: ROTATED });
const weServe = aSetInPlay({ server_team_id: HOME_TEAM_ID, home_score: 4, away_score: 5 });

describe("the player selected when the opponent serves", () => {
  it("is nobody once the point that gave us the serve is undone", () => {
    expect(select(theyServe, weWonTheServe, null)).toBe("two");
    expect(select(weWonTheServe, theyServe, "two")).toBeNull();
  });

  it("is nobody when the set is first shown", () => {
    expect(select(null, theyServe, null)).toBeNull();
  });

  it("stays the one the user picked when another player is replaced or the score is corrected", () => {
    const replaced = { ...theyServe, current_lineup: { ...LINEUP, p1: "seven" } };
    expect(select(theyServe, replaced, "five")).toBe("five");
    expect(select(theyServe, replaced, "libero")).toBe("libero");
    expect(select(theyServe, { ...theyServe, away_score: 4 }, "five")).toBe("five");
  });

  it("is nobody once the picked player left the court", () => {
    expect(select(theyServe, { ...theyServe, current_lineup: { ...LINEUP, p5: "seven" } }, "five")).toBeNull();
  });
});

describe("the player selected when we serve", () => {
  it("is our server when the set is first shown and after each point", () => {
    expect(select(null, weServe, null)).toBe("one");
    expect(select(weServe, { ...weServe, home_score: 5 }, null)).toBe("one");
  });

  it("is the server of that moment after an undo, even if another player was picked", () => {
    expect(select(theyServe, weServe, "five")).toBe("one");
    expect(select({ ...weServe, home_score: 5 }, weServe, "five")).toBe("one");
  });

  it("follows the rotation when an undo changes it without changing the serving team", () => {
    expect(select(weWonTheServe, weServe, "two")).toBe("one");
  });

  it("stays the one the user picked when another player is replaced", () => {
    expect(select(weServe, { ...weServe, current_lineup: { ...LINEUP, p3: "seven" } }, "five")).toBe("five");
  });
});
