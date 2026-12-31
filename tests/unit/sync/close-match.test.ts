import { beforeEach, describe, expect, it } from "vitest";
import { CommandHistory, type MatchState } from "@/lib/commands/command";
import { CloseMatchCommand, ScorePointCommand } from "@/lib/commands/match-commands";
import { isInterruptedMatch } from "@/lib/matches/interrupted";
import { resumeInterruptedMatch } from "@/lib/matches/resume-match";
import type { VolleyballDatabase } from "@/lib/rxdb/database";
import type { Match, MatchFormat, ScorePoint, Set } from "@/lib/types";
import { aScorePoint, FORMAT_ID } from "../helpers/fixtures";
import { expectServerEqualsDevice, type TestDevice } from "../helpers/test-device";
import { serverPoints, setupManagerSuite } from "./manager-helpers";

const FORMAT = {
  id: FORMAT_ID,
  description: null,
  format: "6x6",
  sets_to_win: 2,
  point_by_set: 25,
  point_final_set: 15,
  decisive_point: false,
  rotation: true,
} as MatchFormat;

describe("closing a match no team has won, and resuming it", () => {
  const suite = setupManagerSuite();
  let device: TestDevice;
  let db: VolleyballDatabase;

  beforeEach(async () => {
    suite.server().seed("match_formats", { ...FORMAT });
    device = await suite.device();
    await device.signIn();
    await device.openMatch(suite.matchId());
    await device.manager.awaitReferenceRows({ match_formats: [FORMAT_ID] }, 5000);
    db = device.db as unknown as VolleyballDatabase;
  });

  const localMatch = async () =>
    (await device.db.matches.findOne(suite.matchId()).exec(true)).toMutableJSON() as Match;
  const serverMatch = () => suite.server().row("matches", suite.matchId())!;

  /** What the live page holds with these sets, the last one being the current one. */
  async function pageState(sets: Set[]): Promise<MatchState> {
    const currentSet = sets.at(-1) ?? null;
    return {
      match: { ...(await localMatch()), match_formats: FORMAT },
      currentSet,
      setPoints: [],
      points: [],
      sets,
      setStats: [],
      stats: [],
      setEvents: [],
      events: [],
      score: { home: currentSet?.home_score ?? 0, away: currentSet?.away_score ?? 0 },
    };
  }

  /** The first set won, a second one at 2-0. */
  async function duringSecondSet() {
    const first = (await device.startSet(suite.matchId(), { status: "completed", home_score: 25, away_score: 20 })) as unknown as Set;
    await device.db.matches.findOne(suite.matchId()).update({ $set: { home_score: 1 } });
    const second = (await device.startSet(suite.matchId(), { set_number: 2 })) as unknown as Set;
    await device.recordPoint(suite.matchId(), second.id, 1);
    await device.recordPoint(suite.matchId(), second.id, 2);
    return { first, second, state: await pageState([first, { ...second, home_score: 2 }]) };
  }

  it.each([
    ["during a set", async () => (await duringSecondSet()).state],
    [
      "between two sets",
      async () => {
        const set = (await device.startSet(suite.matchId(), { status: "completed", home_score: 25 })) as unknown as Set;
        await device.db.matches.findOne(suite.matchId()).update({ $set: { home_score: 1 } });
        return pageState([set]);
      },
    ],
    ["before the first set", () => pageState([])],
  ])("%s, changes the match's status only, and undoing puts it back", async (_when, prepare) => {
    const state = await prepare();
    await device.settle(suite.matchId());
    const before = { match: await localMatch(), sets: suite.server().rows("sets") };
    const history = new CommandHistory();

    const closed = await history.executeCommand(new CloseMatchCommand(state, db), state);
    expect(closed).toEqual({ ...state, match: { ...state.match, status: "completed" } });
    expect(isInterruptedMatch(closed.match!)).toBe(true);
    await device.settle(suite.matchId());
    const { updated_at: _closedAt, ...stored } = await localMatch();
    const { updated_at: _openedAt, ...expected } = before.match;
    expect(stored).toEqual({ ...expected, status: "completed" });
    expect(serverMatch().status).toBe("completed");
    expect(suite.server().rows("sets")).toEqual(before.sets);

    expect(await history.undo(closed)).toEqual(state);
    await device.settle(suite.matchId());
    expect(serverMatch()).toMatchObject({ status: "live", home_score: before.match.home_score });
    await expectServerEqualsDevice(device, suite.matchId());
  });

  it("offline, uploads the closed match with its unfinished set once the network is back", async () => {
    device.goOffline();
    const { first, second, state } = await duringSecondSet();
    await new CloseMatchCommand(state, db).execute();
    expect(serverMatch().status).toBe("live");
    device.goOnline();
    await device.settle(suite.matchId());
    expect(serverMatch()).toMatchObject({ status: "completed", home_score: 1, away_score: 0 });
    expect(suite.server().row("sets", first.id)).toMatchObject({ status: "completed", home_score: 25 });
    expect(suite.server().row("sets", second.id)).toMatchObject({ status: "live", home_score: 2, away_score: 0 });
    expect(serverPoints(suite.server(), suite.matchId())).toHaveLength(2);
    await expectServerEqualsDevice(device, suite.matchId());
  });

  it("closed, then reopened by the app after a restart, resumes offline and goes on where it stopped", async () => {
    const { second, state } = await duringSecondSet();
    await new CloseMatchCommand(state, db).execute();
    await device.settle(suite.matchId());
    device.goOffline();
    await device.restart();
    await device.signIn();

    const resumed = (await resumeInterruptedMatch(device.db, suite.matchId()))!;
    expect(resumed.match).toMatchObject({ status: "live", home_score: 1, away_score: 0, match_formats: { sets_to_win: 2 } });
    expect(resumed.currentSet!.id).toBe(second.id);
    expect(resumed.score).toEqual({ home: 2, away: 0 });
    expect((await localMatch()).status).toBe("live");
    const point = aScorePoint(suite.matchId(), second.id, 3) as unknown as ScorePoint;
    await new ScorePointCommand(resumed, point, true, db).execute();
    expect(serverMatch().status).toBe("completed");

    device.goOnline();
    await device.settle(suite.matchId());
    expect(serverMatch()).toMatchObject({ status: "live", home_score: 1 });
    expect(suite.server().row("sets", second.id)).toMatchObject({ status: "live", home_score: 3 });
    expect(serverPoints(suite.server(), suite.matchId())).toHaveLength(3);
    await expectServerEqualsDevice(device, suite.matchId());
  });

  it("resuming a match that is not interrupted writes nothing", async () => {
    const before = await localMatch();
    expect((await resumeInterruptedMatch(device.db, suite.matchId()))!.match).toMatchObject({ status: "live" });
    expect(await localMatch()).toEqual(before);

    await device.db.matches.findOne(suite.matchId()).update({ $set: { status: "completed", home_score: 2 } });
    const won = await localMatch();
    expect((await resumeInterruptedMatch(device.db, suite.matchId()))!.match).toMatchObject({ status: "completed", home_score: 2 });
    expect(await localMatch()).toEqual(won);
  });

  it("given up meanwhile, a resume writes nothing", async () => {
    const { state } = await duringSecondSet();
    await new CloseMatchCommand(state, db).execute();
    const closed = await localMatch();
    expect(await resumeInterruptedMatch(device.db, suite.matchId(), () => false)).toBeNull();
    expect(await localMatch()).toEqual(closed);
  });

  it.each([
    ["finished", { status: "completed", home_score: 2 }],
    ["resumed", { status: "live" }],
  ])("taken back from another device, a match that device %s meanwhile stays as it is", async (_what, elsewhere) => {
    const { state } = await duringSecondSet();
    await new CloseMatchCommand(state, db).execute();
    await device.settle(suite.matchId());
    suite.server().setScorer(suite.matchId(), { deviceId: "device-b", name: "Sam" });
    suite.server().editAsWebsite("matches", suite.matchId(), elsewhere);

    expect(await device.manager.claimMatch(suite.matchId())).toMatchObject({ claimed: false });
    expect(await device.manager.claimMatch(suite.matchId(), true)).toMatchObject({ claimed: true });
    expect(await device.manager.refreshMatch(suite.matchId())).toBe(true);
    expect((await resumeInterruptedMatch(device.db, suite.matchId()))!.match).toMatchObject(elsewhere);
    await device.settle(suite.matchId());
    expect(serverMatch()).toMatchObject(elsewhere);
  });
});
