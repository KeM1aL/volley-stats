import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { changedElsewhere, isMoreComplete, type MatchRecord } from "@/lib/rxdb/sync/match-record";
import { aPlayerStat, aScorePoint, aSet, anEvent, HOME_TEAM_ID } from "../helpers/fixtures";

const MATCH = "20000000-0000-4000-8000-000000000001";
/** Two sets to win, five points each. */
const FORMAT = { sets_to_win: 2, point_by_set: 5, point_final_set: 5, decisive_point: false };

const emptyRecord = (): MatchRecord => ({ matches: [], sets: [], player_stats: [], score_points: [], events: [] });
const live = <T extends object>(row: T) => ({ ...row, _deleted: false });

/** A record with one set per string: "HHA" is a set at 2-1 with its three points. */
function played(...sets: string[]): MatchRecord {
  const record = emptyRecord();
  sets.forEach((rallies, index) => {
    const set = live(aSet(MATCH, { set_number: index + 1 }));
    let home = 0;
    let away = 0;
    for (const winner of rallies) {
      if (winner === "H") home += 1;
      else away += 1;
      record.score_points.push(live(aScorePoint(MATCH, set.id, home + away, { home_score: home, away_score: away })));
    }
    record.sets.push({ ...set, home_score: home, away_score: away });
  });
  return record;
}

const copy = (record: MatchRecord): MatchRecord => structuredClone(record);

describe("the more complete of two records", () => {
  it("is the one with more rallies, summed over the sets", () => {
    expect(isMoreComplete(played("HHHHH", "HA"), played("HHHHHA", ""), FORMAT)).toBe(true);
    expect(isMoreComplete(played("HA"), played("HHA"), FORMAT)).toBe(false);
  });

  it("is the server's on a tie", () => {
    expect(isMoreComplete(played("HHA"), played("AAH"), FORMAT)).toBe(false);
  });

  it("is the one of a match won, however many rallies the other has", () => {
    const won = played("HHHHH", "HHHHH");
    const longer = played("HAHAHAHH", "HAHAHA");
    expect(isMoreComplete(won, longer, FORMAT)).toBe(true);
    expect(isMoreComplete(longer, won, FORMAT)).toBe(false);
  });

  it("does not tell a won match apart when the format is unknown", () => {
    expect(isMoreComplete(played("HHHHH", "HHHHH"), played("HAHAHAHH", "HAHAHA"), null)).toBe(false);
  });

  // The defect this rule replaces left set rows at an older score than their points, and point numbers twice.
  it("counts the points, not a set row left at an older score", () => {
    const server = played("HHAAHHA");
    Object.assign(server.sets[0], { home_score: 3, away_score: 0 });
    expect(isMoreComplete(played("HHHAAA"), server, FORMAT)).toBe(false);
    expect(isMoreComplete(played("HHHAAAHA"), server, FORMAT)).toBe(true);
  });

  it("counts a point number recorded twice once", () => {
    const server = played("HHA");
    server.score_points.push(live(aScorePoint(MATCH, server.sets[0].id, 3, { home_score: 3, away_score: 0 })));
    expect(isMoreComplete(played("HHAA"), server, FORMAT)).toBe(true);
  });

  it("ignores deleted points, and the points of a deleted set", () => {
    const server = played("HHA", "HH");
    server.score_points[0]._deleted = true;
    server.sets[1]._deleted = true;
    expect(isMoreComplete(played("HHA"), server, FORMAT)).toBe(true);
  });

  it("counts a set without any point by its score", () => {
    const server = played("");
    Object.assign(server.sets[0], { home_score: 4, away_score: 3 });
    expect(isMoreComplete(played("HHAHAH"), server, FORMAT)).toBe(false);
    expect(isMoreComplete(played("HHAHAHAH"), server, FORMAT)).toBe(true);
  });

  it("does not take a set row uploaded without its points for evidence against the device that sent it", () => {
    const here = played("HAHAHA", "HA");
    const server = { ...emptyRecord(), sets: copy(here).sets };
    // Another device scored one point of set 2 over what the cut upload left.
    server.score_points.push(live(aScorePoint(MATCH, server.sets[1].id, 3)));
    expect(isMoreComplete(here, server, FORMAT)).toBe(true);
  });

  // This device's record replaces the other one row by row: a cut upload leaves both on the server.
  it("does not count what this device already uploaded of its own record for the other one", () => {
    const theirs = played("HAHAHA", "HA");
    const mine = played("HAHAH", "HAHA");
    const server = copy(theirs);
    server.sets.push(...copy(mine).sets);
    // Its second set is already there: with the other record's first set, that makes 10 rallies.
    server.score_points.push(...copy(mine).score_points.slice(5));
    const here = copy(mine);
    here.sets.push(...theirs.sets.map((row) => ({ ...row, _deleted: true })));
    here.score_points.push(...theirs.score_points.map((row) => ({ ...row, _deleted: true })));
    expect(isMoreComplete(here, server, FORMAT)).toBe(true);
  });

  it("counts the other record whole when it went on before this device uploaded anything", () => {
    const server = played("HAHAHA", "HAHA");
    const here = played("HAHAH", "HAHA");
    here.sets.push(...server.sets.map((row) => ({ ...row, _deleted: true })));
    here.score_points.push(...server.score_points.slice(0, 6).map((row) => ({ ...row, _deleted: true })));
    expect(isMoreComplete(here, server, FORMAT)).toBe(false);
  });

  it("counts for both the points recorded before they parted, after a cut upload too", () => {
    const start = played("HAHA");
    const go = (rallies: number) => {
      const record = copy(start);
      for (let n = 5; n < 5 + rallies; n++) {
        record.score_points.push(live(aScorePoint(MATCH, record.sets[0].id, n, { home_score: 2, away_score: n - 2 })));
      }
      return record;
    };
    const theirs = go(3);
    const mine = go(2);
    const server = copy(theirs);
    server.score_points.push(...copy(mine).score_points.slice(4));
    mine.score_points.push(...theirs.score_points.slice(4).map((row) => ({ ...row, _deleted: true })));
    expect(isMoreComplete(mine, server, FORMAT)).toBe(false);
  });

  it("still counts a point of the server that this device undid", () => {
    const server = played("HHA");
    const here = copy(server);
    Object.assign(here.score_points[2], { _deleted: true, updated_at: new Date(Date.now() + 5000).toISOString() });
    expect(isMoreComplete(here, server, FORMAT)).toBe(false);
  });

  it("does not believe a set won that only its rewritten row says is won", () => {
    const server = played("HHHAA", "HHHAA");
    for (const set of server.sets) Object.assign(set, { home_score: 5, away_score: 0, status: "completed" });
    server.matches.push(live({ id: MATCH, status: "completed", home_score: 2, away_score: 0 }));
    expect(isMoreComplete(played("HHHAA", "HHHAAA"), server, FORMAT)).toBe(true);
  });

  it("does not believe a set won when its last point was recorded with two scores", () => {
    const server = played("HHHHH", "AAHHH");
    server.score_points.push(live(aScorePoint(MATCH, server.sets[1].id, 5, { home_score: 5, away_score: 0 })));
    expect(isMoreComplete(played("HHHHH", "HAHAHA"), server, FORMAT)).toBe(true);
  });
});

describe("whether another device changed the match", () => {
  it("is so when the server has a row this device never had", () => {
    const here = played("HH");
    for (const table of ["sets", "score_points", "player_stats", "events"] as const) {
      const server = copy(here);
      const setId = here.sets[0].id as string;
      const row = {
        sets: aSet(MATCH, { set_number: 2 }),
        score_points: aScorePoint(MATCH, setId, 3),
        player_stats: aPlayerStat(MATCH, setId),
        events: anEvent(MATCH, setId),
      }[table];
      server[table].push(live(row));
      expect(changedElsewhere(server, here), table).toBe(true);
    }
  });

  it("is so when the server deleted a row this device has", () => {
    const here = played("HH");
    const server = copy(here);
    server.score_points[1]._deleted = true;
    expect(changedElsewhere(server, here)).toBe(true);
  });

  it("is not so for this device's own unsent work: points and undos the server doesn't have", () => {
    const here = played("HHA");
    const server = copy(here);
    server.score_points.pop();
    here.score_points[0]._deleted = true;
    expect(changedElsewhere(server, here)).toBe(false);
  });

  it("is not so for a row this device had deleted on the server itself, then recorded again", () => {
    const here = played("HH");
    const event = live(anEvent(MATCH, here.sets[0].id as string));
    here.events.push(event);
    const server = copy(here);
    server.events[0]._deleted = true;
    expect(changedElsewhere(server, here)).toBe(true);
    expect(changedElsewhere(server, here, new Set([event.id]))).toBe(false);
  });

  it("is not so for a claim, an edit of the match, or a set row with another score", () => {
    const here = played("HH");
    here.matches.push(live({ id: MATCH, location: null }));
    const server = copy(here);
    Object.assign(server.matches[0], { location: "Gym", updated_at: new Date().toISOString() });
    Object.assign(server.sets[0], { home_score: 1 });
    expect(changedElsewhere(server, here)).toBe(false);
  });

  it("is not so for a comment outside the sets, kept from both sides anyway", () => {
    const here = played("HH");
    const server = copy(here);
    server.events.push(live(anEvent(MATCH, null, { team_id: HOME_TEAM_ID, id: randomUUID() })));
    expect(changedElsewhere(server, here)).toBe(false);
  });
});
