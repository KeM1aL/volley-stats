import { describe, expect, it } from "vitest";
import { setWinner } from "@/lib/matches/set-winner";

const format = { sets_to_win: 3, point_by_set: 25, point_final_set: 15, decisive_point: false };

describe("the winner of a set", () => {
  it.each([
    { reason: "nobody before 25 points", set: 1, home: 24, away: 10, winner: null },
    { reason: "the first at 25 with two points ahead", set: 1, home: 25, away: 23, winner: "home" },
    { reason: "the away team as well", set: 2, home: 20, away: 25, winner: "away" },
    { reason: "nobody with a single point ahead", set: 1, home: 25, away: 24, winner: null },
    { reason: "the first two points ahead after 25", set: 1, home: 26, away: 28, winner: "away" },
    { reason: "nobody at 15 points before the tie-break", set: 4, home: 15, away: 3, winner: null },
    { reason: "the first at 15 in the tie-break", set: 5, home: 15, away: 13, winner: "home" },
    { reason: "nobody in a set that can't exist", set: 6, home: 25, away: 0, winner: null },
  ])("is $reason", ({ set, home, away, winner }) => {
    expect(setWinner(format, set, home, away)).toBe(winner);
  });

  it("needs a single point ahead when the format has a decisive point", () => {
    expect(setWinner({ ...format, decisive_point: true }, 1, 24, 25)).toBe("away");
  });
});
