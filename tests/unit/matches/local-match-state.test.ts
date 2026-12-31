import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LocalDatabase } from "@/lib/rxdb/collections";
import { readAvailablePlayers, readMatchAndSets, readMatchState } from "@/lib/matches/local-match-state";
import { anEvent, aPlayerStat, aScorePoint, aSet, AWAY_TEAM_ID, FORMAT_ID, HOME_TEAM_ID, PLAYER_ID } from "../helpers/fixtures";
import { createTestDb } from "../helpers/test-db";

const MATCH_ID = "20000000-0000-4000-8000-000000000001";
const OTHER_MATCH_ID = "20000000-0000-4000-8000-000000000002";
const AWAY_PLAYER_ID = "10000000-0000-4000-8000-000000000009";
const at = (second: number) => new Date(Date.UTC(2026, 9, 1, 18, 0, second)).toISOString();

describe("a match read from this device", () => {
  let db: LocalDatabase;
  beforeEach(async () => {
    db = (await createTestDb()).db;
    await db.matches.insert({
      id: MATCH_ID,
      date: at(0),
      home_team_id: HOME_TEAM_ID,
      away_team_id: AWAY_TEAM_ID,
      match_format_id: FORMAT_ID,
      status: "live",
      home_score: 1,
      away_score: 0,
      home_available_players: [PLAYER_ID],
      away_available_players: [AWAY_PLAYER_ID],
      created_at: at(0),
      updated_at: at(0),
    } as never);
  });
  afterEach(() => db.remove());

  const read = async () => {
    const { match, sets } = await readMatchAndSets(db, MATCH_ID);
    return readMatchState(db, match!, sets);
  };

  it("before its first set, is empty at 0-0", async () => {
    expect(await read()).toMatchObject({
      match: { id: MATCH_ID, home_score: 1 },
      currentSet: null,
      sets: [],
      points: [],
      setPoints: [],
      stats: [],
      setStats: [],
      events: [],
      setEvents: [],
      score: { home: 0, away: 0 },
    });
  });

  it("has all its rows in order, and those of its last set apart", async () => {
    const second = aSet(MATCH_ID, { set_number: 2, home_score: 2, away_score: 1 });
    const first = aSet(MATCH_ID, { status: "completed", home_score: 25 });
    await db.sets.bulkInsert([second, first, aSet(OTHER_MATCH_ID, { set_number: 3 })] as never[]);
    const row = (make: typeof aPlayerStat | typeof anEvent, set: { id: string }, second: number) =>
      make(MATCH_ID, set.id, { created_at: at(second) });
    const point = (set: { id: string }, n: number, second: number) => aScorePoint(MATCH_ID, set.id, n, { created_at: at(second) });
    const points = [point(first, 1, 1), point(second, 1, 2), point(second, 2, 3)];
    const stats = [row(aPlayerStat, first, 1), row(aPlayerStat, second, 2)];
    const events = [row(anEvent, first, 1), row(anEvent, second, 2)];
    await db.score_points.bulkInsert([points[2], points[0], points[1], aScorePoint(OTHER_MATCH_ID, first.id, 1)] as never[]);
    await db.player_stats.bulkInsert([stats[1], stats[0]] as never[]);
    await db.events.bulkInsert([events[1], events[0]] as never[]);

    const state = await read();
    const ids = (rows: Array<{ id: string }>) => rows.map(({ id }) => id);
    expect(ids(state.sets)).toEqual([first.id, second.id]);
    expect(state.currentSet!.id).toBe(second.id);
    expect(state.score).toEqual({ home: 2, away: 1 });
    expect(ids(state.points)).toEqual(ids(points));
    expect(ids(state.setPoints)).toEqual(ids(points.slice(1)));
    expect(ids(state.stats)).toEqual(ids(stats));
    expect(ids(state.setStats)).toEqual([stats[1].id]);
    expect(ids(state.events)).toEqual(ids(events));
    expect(ids(state.setEvents)).toEqual([events[1].id]);
  });

  it("takes the score from the points when they are ahead of the set", async () => {
    const set = aSet(MATCH_ID, { home_score: 1 });
    await db.sets.insert(set as never);
    await db.score_points.bulkInsert([
      aScorePoint(MATCH_ID, set.id, 3, { home_score: 2, away_score: 1 }),
      aScorePoint(MATCH_ID, set.id, 2, { home_score: 1, away_score: 1 }),
    ] as never[]);
    const state = await read();
    expect(state.score).toEqual({ home: 2, away: 1 });
    expect(state.currentSet).toMatchObject({ home_score: 2, away_score: 1 });
  });

  it("is missing when this device doesn't have it", async () => {
    expect(await readMatchAndSets(db, OTHER_MATCH_ID)).toEqual({ match: null, sets: [] });
  });

  it("gives each team its own players", async () => {
    const player = (id: string, team_id: string) => ({ id, team_id, name: id, number: 1, role: "player", created_at: at(0), updated_at: at(0) });
    await db.team_members.bulkInsert([player(PLAYER_ID, HOME_TEAM_ID), player(AWAY_PLAYER_ID, AWAY_TEAM_ID)] as never[]);
    const { match } = await readMatchAndSets(db, MATCH_ID);
    expect((await readAvailablePlayers(db, match!, HOME_TEAM_ID)).map(({ id }) => id)).toEqual([PLAYER_ID]);
    expect((await readAvailablePlayers(db, match!, AWAY_TEAM_ID)).map(({ id }) => id)).toEqual([AWAY_PLAYER_ID]);
  });
});
