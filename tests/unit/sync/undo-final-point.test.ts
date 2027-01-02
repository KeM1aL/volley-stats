import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import type { Command, MatchState } from "@/lib/commands/command";
import { PlayerStatCommand, ScorePointCommand } from "@/lib/commands/match-commands";
import type { VolleyballDatabase } from "@/lib/rxdb/database";
import type { Match, MatchFormat, PlayerStat, ScorePoint, Set } from "@/lib/types";
import { aPlayerStat, aScorePoint, AWAY_TEAM_ID } from "../helpers/fixtures";
import { expectServerEqualsDevice, type TestDevice } from "../helpers/test-device";
import { waitFor } from "../helpers/wait";
import { serverPoints, setupManagerSuite } from "./manager-helpers";

const LINEUP = Object.fromEntries(["p1", "p2", "p3", "p4", "p5", "p6"].map((position) => [position, randomUUID()]));
const ONE_SET_TO_WIN = {
  format: "6x6",
  sets_to_win: 1,
  point_by_set: 25,
  point_final_set: 25,
  decisive_point: false,
  rotation: true,
} as MatchFormat;

describe("undoing the point that ended an uploaded match", () => {
  const suite = setupManagerSuite();
  let device: TestDevice;
  let db: VolleyballDatabase;
  let set: Set;
  /** 24-23, the away team serves: the home team's final point also changes the server and rotates. */
  let beforeFinalPoint: MatchState;

  beforeEach(async () => {
    device = await suite.device();
    db = device.db as unknown as VolleyballDatabase;
    await device.signIn();
    await device.scoreMatch(suite.matchId());
    set = (await device.startSet(suite.matchId(), {
      home_score: 24,
      away_score: 23,
      server_team_id: AWAY_TEAM_ID,
      first_lineup: LINEUP,
      current_lineup: LINEUP,
    })) as unknown as Set;
    const match = (await device.db.matches.findOne(suite.matchId()).exec(true)).toMutableJSON() as Match;
    beforeFinalPoint = {
      match: { ...match, match_formats: ONE_SET_TO_WIN },
      currentSet: set,
      setPoints: [],
      points: [],
      sets: [set],
      setStats: [],
      stats: [],
      setEvents: [],
      events: [],
      score: { home: 24, away: 23 },
    };
  });

  const finalPoint = () =>
    new ScorePointCommand(
      beforeFinalPoint,
      aScorePoint(suite.matchId(), set.id, 48, { home_score: 25, away_score: 23 }) as unknown as ScorePoint,
      true,
      db
    );

  async function endMatch(command: Command) {
    await command.execute();
    await device.settle(suite.matchId());
    expect(suite.server().row("matches", suite.matchId())).toMatchObject({ status: "completed", home_score: 1 });
    expect(suite.server().row("sets", set.id)).toMatchObject({ status: "completed", home_score: 25 });
    expect(suite.server().row("sets", set.id)!.current_lineup).not.toEqual(LINEUP);
  }

  async function expectMatchBackInProgress() {
    await device.settle(suite.matchId());
    expect(suite.server().row("matches", suite.matchId())).toMatchObject({ status: "live", home_score: 0, away_score: 0 });
    expect(suite.server().row("sets", set.id)).toMatchObject({
      status: "live",
      home_score: 24,
      away_score: 23,
      server_team_id: AWAY_TEAM_ID,
      current_lineup: LINEUP,
    });
    expect(serverPoints(suite.server(), suite.matchId())).toEqual([]);
    await expectServerEqualsDevice(device, suite.matchId());
  }

  it("puts the match back in progress on the server", async () => {
    const command = finalPoint();
    await endMatch(command);
    await command.undo();
    await expectMatchBackInProgress();
  });

  it("does so when the network returns after an undo made offline", async () => {
    const command = finalPoint();
    await endMatch(command);
    device.goOffline();
    await command.undo();
    expect(suite.server().row("matches", suite.matchId())!.status).toBe("completed");
    device.goOnline();
    await expectMatchBackInProgress();
  });

  it("does so for a point recorded as a player's action", async () => {
    const stat = aPlayerStat(suite.matchId(), set.id) as unknown as PlayerStat;
    const command = new PlayerStatCommand(beforeFinalPoint, stat, db);
    await endMatch(command);
    await command.undo();
    await expectMatchBackInProgress();
    expect(suite.server().rows("player_stats", (row) => row.id === stat.id && !row._deleted)).toEqual([]);
  });

  it("undone, the answer lost as the app closes, then won again: the match stays won", async () => {
    const final = finalPoint();
    await endMatch(final);
    suite.server().loseNextResponse("matches");
    await final.undo();
    await waitFor(() => suite.server().row("matches", suite.matchId())!.status === "live", { message: "the undo on the server" });
    await device.manager.destroy();
    await finalPoint().execute();
    await device.restart();
    await device.signIn();
    await device.settle(suite.matchId());
    expect(suite.server().row("matches", suite.matchId())).toMatchObject({ status: "completed", home_score: 1 });
    await expectServerEqualsDevice(device, suite.matchId());
  });
});
