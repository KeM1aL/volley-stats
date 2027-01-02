import { describe, expect, it } from "vitest";
import { isInterruptedMatch, shownMatchStatus } from "@/lib/matches/interrupted";
import type { Match, MatchFormat } from "@/lib/types";

const match = (overrides: Partial<Match> = {}) =>
  ({
    status: "completed",
    home_score: 1,
    away_score: 0,
    home_total: null,
    away_total: null,
    match_formats: { sets_to_win: 3 } as MatchFormat,
    ...overrides,
  }) as Match;

describe("isInterruptedMatch", () => {
  it.each([
    ["one set ahead", { home_score: 1, away_score: 0 }],
    ["level", { home_score: 1, away_score: 1 }],
    ["before the end of the first set", { home_score: 0, away_score: 0 }],
    ["one set short of a win", { home_score: 2, away_score: 2 }],
    ["imported, then closed before a set was won (no score yet)", { home_score: null, away_score: null }],
    ["one score missing", { home_score: null, away_score: 2 }],
  ])("is true for a match closed %s", (_case, score) => {
    expect(isInterruptedMatch(match(score))).toBe(true);
  });

  it.each([
    ["won at home", { home_score: 3, away_score: 1 }],
    ["won away", { home_score: 2, away_score: 3 }],
    ["won away with no home score", { home_score: null, away_score: 3 }],
    ["won with more sets than the format asks for", { home_score: 4, away_score: 0 }],
    ["in progress", { status: "live" }],
    ["not started", { status: "upcoming", home_score: 0 }],
  ])("is false for a match %s", (_case, overrides) => {
    expect(isInterruptedMatch(match(overrides))).toBe(false);
  });

  it("is false when the format is unknown", () => {
    expect(isInterruptedMatch(match({ match_formats: undefined }))).toBe(false);
  });

  it("is false for a match whose official result was imported, even if the format doesn't fit", () => {
    expect(isInterruptedMatch(match({ home_score: 2, away_score: 0, home_total: 50, away_total: 31 }))).toBe(false);
    expect(isInterruptedMatch(match({ home_score: 2, away_score: 0, home_total: 0, away_total: null }))).toBe(false);
  });

  it("follows the format's number of sets", () => {
    const score = { home_score: 1, away_score: 0 };
    expect(isInterruptedMatch(match({ ...score, match_formats: { sets_to_win: 1 } as MatchFormat }))).toBe(false);
    expect(isInterruptedMatch(match({ ...score, match_formats: { sets_to_win: 2 } as MatchFormat }))).toBe(true);
  });
});

describe("shownMatchStatus", () => {
  it("says interrupted only for an interrupted match", () => {
    expect(shownMatchStatus(match())).toBe("interrupted");
    expect(shownMatchStatus(match({ home_score: 3 }))).toBe("completed");
    expect(shownMatchStatus(match({ status: "live" }))).toBe("live");
  });
});
