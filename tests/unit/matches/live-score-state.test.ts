import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { MatchState } from "@/lib/commands/command";
import { PlayerStatCommand, ScorePointCommand, SetSetupCommand, SubstitutionCommand } from "@/lib/commands/match-commands";
import { readScoreState, showsStoredScore } from "@/lib/matches/live-score-state";
import type { VolleyballDatabase } from "@/lib/rxdb/database";
import type { PlayerStat, ScorePoint, Set } from "@/lib/types";
import { aPlayerStat, aScorePoint, aSet, AWAY_TEAM_ID, HOME_TEAM_ID } from "../helpers/fixtures";
import { TestDevice } from "../helpers/test-device";
import { setupManagerSuite } from "../sync/manager-helpers";

const LINEUP = Object.fromEntries(["p1", "p2", "p3", "p4", "p5", "p6"].map((position) => [position, randomUUID()]));

describe("the score on screen and the one stored on the device", () => {
  const suite = setupManagerSuite();
  let d: TestDevice;
  let db: VolleyballDatabase;
  let matchId: string;

  beforeEach(async () => {
    d = await suite.device();
    db = d.db as unknown as VolleyballDatabase;
    matchId = suite.matchId();
    await d.signIn();
    await d.scoreMatch(matchId);
  });
  afterEach(() => d.manager.destroy());

  const agrees = async (state: MatchState) => showsStoredScore(state, (await readScoreState(d.db, matchId))!);
  const nextSet = (overrides: Partial<Set> = {}) =>
    aSet(matchId, { first_lineup: LINEUP, current_lineup: LINEUP, server_team_id: AWAY_TEAM_ID, ...overrides }) as unknown as Set;
  const point = (state: MatchState, home: number, away: number, winner = HOME_TEAM_ID) =>
    aScorePoint(matchId, state.currentSet!.id, home + away, { home_score: home, away_score: away, scoring_team_id: winner }) as unknown as ScorePoint;

  it("agree after every action of a set and after every undo", async () => {
    let state = await d.screen(matchId);
    expect(await agrees(state)).toBe(true);
    const done: Array<{ undo(): Promise<MatchState> }> = [];
    const play = async (command: { execute(): Promise<MatchState>; undo(): Promise<MatchState> }, what: string) => {
      const before = state;
      state = await command.execute();
      expect(await agrees(state), what).toBe(true);
      expect(await agrees(before), `${what}: the screen from before it`).toBe(false);
      done.push(command);
    };
    await play(new SetSetupCommand(state, nextSet(), db), "set setup");
    await play(new ScorePointCommand(state, point(state, 1, 0), true, db), "point with a rotation");
    await play(new PlayerStatCommand(state, aPlayerStat(matchId, state.currentSet!.id) as unknown as PlayerStat, db), "stat with its point");
    await play(
      new SubstitutionCommand(state, {
        id: randomUUID(),
        match_id: matchId,
        set_id: state.currentSet!.id,
        team_id: HOME_TEAM_ID,
        player_out_id: LINEUP.p1,
        player_in_id: randomUUID(),
        position: "p1",
        comments: "",
        timestamp: new Date().toISOString(),
      }, db),
      "substitution"
    );
    await play(new ScorePointCommand(state, point(state, 25, 1), true, db), "last point of the set");
    expect(state.currentSet!.status).toBe("completed");
    for (const command of done.reverse()) {
      state = await command.undo();
      expect(await agrees(state)).toBe(true);
    }
  });

  it("agree after a statistic alone, which changes no score", async () => {
    const state = await d.screen(matchId);
    const started = await new SetSetupCommand(state, nextSet(), db).execute();
    const stat = aPlayerStat(matchId, started.currentSet!.id, { result: "good" }) as unknown as PlayerStat;
    expect(await agrees(await new PlayerStatCommand(started, stat, db).execute())).toBe(true);
  });

  it("disagree once the stored match, its last set, its lineup or its points moved on", async () => {
    const set = nextSet();
    await d.db.sets.insert(set as any);
    const state = await d.screen(matchId);
    const row = await d.db.sets.findOne(set.id).exec(true);
    for (const patch of [{ home_score: 4 }, { server_team_id: HOME_TEAM_ID }, { status: "completed" }, { current_lineup: { ...LINEUP, p1: randomUUID() } }]) {
      const before = row.toMutableJSON();
      await row.getLatest().incrementalPatch(patch as any);
      expect(await agrees(state), JSON.stringify(patch)).toBe(false);
      await row.getLatest().incrementalPatch(Object.fromEntries(Object.keys(patch).map((key) => [key, (before as any)[key]])));
      expect(await agrees(state)).toBe(true);
    }
    const inserted = await d.db.score_points.insert(aScorePoint(matchId, set.id, 1, { home_score: 0 }) as any);
    expect(await agrees(state)).toBe(false);
    await inserted.remove();
    await d.db.matches.findOne(matchId).update({ $set: { home_score: 1 } });
    expect(await agrees(state)).toBe(false);
  });

  it("takes the score of the last set from its points when the set row is behind them", async () => {
    const set = nextSet({ home_score: 1, away_score: 0 });
    await d.db.sets.insert(set as any);
    await d.db.score_points.insert(aScorePoint(matchId, set.id, 5, { home_score: 3, away_score: 2 }) as any);
    const stored = (await readScoreState(d.db, matchId))!;
    expect(stored.sets).toMatchObject([{ id: set.id, home_score: 3, away_score: 2 }]);
  });

  it("refuses the action of a screen left behind: no row and no unsent change", async () => {
    const set = nextSet();
    await d.db.sets.insert(set as any);
    const behind = await d.screen(matchId);
    // Another tab of this device scores four points.
    for (let n = 1; n <= 4; n++) await d.recordPoint(matchId, set.id, n);
    await d.settle(matchId);

    const command = new ScorePointCommand(behind, point(behind, 1, 0), true, db);
    await expect(d.manager.record(matchId, behind, () => command.execute())).rejects.toMatchObject({ reason: "screen-behind" });
    expect(await d.pending.count({ matchId })).toBe(0);
    expect((await readScoreState(d.db, matchId))!.lastSetPoints).toHaveLength(4);
    expect(suite.server().row("sets", set.id)).toMatchObject({ home_score: 4 });

    const upToDate = await d.screen(matchId);
    const fifth = new ScorePointCommand(upToDate, point(upToDate, 5, 0), true, db);
    await expect(d.manager.record(matchId, upToDate, () => fifth.execute())).resolves.toMatchObject({ score: { home: 5, away: 0 } });
  });
});
