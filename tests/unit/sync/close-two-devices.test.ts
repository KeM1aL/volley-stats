import { describe, expect, it, vi } from "vitest";
import { CommandHistory, type MatchState, type RecordWrite } from "@/lib/commands/command";
import { CloseMatchCommand, ScorePointCommand } from "@/lib/commands/match-commands";
import { resumeInterruptedMatch } from "@/lib/matches/resume-match";
import type { VolleyballDatabase } from "@/lib/rxdb/database";
import type { ScorePoint } from "@/lib/types";
import { aScorePoint } from "../helpers/fixtures";
import { OtherDevice } from "../helpers/other-device";
import { expectServerEqualsDevice } from "../helpers/test-device";
import { waitFor } from "../helpers/wait";
import { CLAIM, setupTwoScores } from "./two-scores-helpers";

/** Closing and resuming a match follow the rules of two scores: nothing lost, mixed or stuck, nobody asked for nothing. */
describe("a match closed before its end, and another device", () => {
  const t = setupTwoScores();
  const record: RecordWrite = (displayed, write) => t.d.manager.record(t.matchId, displayed, write);
  const serverStatus = () => t.server.row("matches", t.matchId)!.status;
  const statusHere = async () => (await t.d.db.matches.findOne(t.matchId).exec(true)).status;
  const db = () => t.d.db as unknown as VolleyballDatabase;

  /** The Close button, on the match as the screen shows it. */
  async function close(history = new CommandHistory()): Promise<{ history: CommandHistory; closed: MatchState }> {
    const state = await t.d.screen(t.matchId);
    return { history, closed: await history.executeCommand(new CloseMatchCommand(state, db()), state, record) };
  }
  const resume = () => resumeInterruptedMatch(t.d.db, t.matchId, record);

  /** What the server made of a row (its time) comes back with a later pull. */
  const sameEverywhere = () => vi.waitFor(() => expectServerEqualsDevice(t.d, t.matchId), { timeout: 5000, interval: 20 });

  /** One more rally, as the live page records it. */
  async function score(): Promise<void> {
    const state = await t.d.screen(t.matchId);
    const point = aScorePoint(t.matchId, state.currentSet!.id, state.setPoints.length + 1, {
      home_score: state.score.home + 1,
      away_score: state.score.away,
    });
    await new CommandHistory().executeCommand(new ScorePointCommand(state, point as unknown as ScorePoint, true, db()), state, record);
  }

  /** This device scored four rallies, all sent; the other one has them too. */
  async function shared(): Promise<OtherDevice> {
    await t.d.scoreMatch(t.matchId);
    await t.d.recordSets(t.matchId, [4]);
    await t.d.settle(t.matchId);
    return new OtherDevice(t.server, t.matchId);
  }
  /** The other device takes scoring; what it does then is closing or resuming the match, when `status` is given. */
  async function otherTakes(other: OtherDevice, status?: string): Promise<void> {
    await other.takeScoring();
    if (status) t.server.editAsWebsite("matches", t.matchId, { status });
  }

  describe("while a choice between two scores waits", () => {
    it.each([
      ["here", "completed"],
      ["server", "live"],
    ] as const)("closing goes on here only, and comes with the score of this device: keeping %s", async (side, expected) => {
      await t.twoScores([5], [3]);
      const both = await t.bothRecords();
      await close();
      expect(await statusHere()).toBe("completed");
      expect(serverStatus()).toBe("live");
      expect(t.writes()).toEqual([]);

      expect(await t.read()).toMatchObject({ here: { status: "interrupted" }, server: { status: "live" } });
      expect(await t.keep(side)).toEqual({ kind: "kept" });
      await waitFor(async () => serverStatus() === expected && (await statusHere()) === expected, { message: expected });
      await t.expectNothingLost(both);
      await sameEverywhere();
    });

    it("closing, then resuming, leaves the choice as it was", async () => {
      await t.twoScores([5], [3]);
      const both = await t.bothRecords();
      await close();
      await resume();
      expect(await statusHere()).toBe("live");
      expect(await t.claimOf()).toBe("two-scores");
      expect(t.writes()).toEqual([]);
      expect(await t.bothRecords()).toEqual(both);
      expect(await t.keep("here")).toEqual({ kind: "kept" });
      await t.finishes([5]);
      expect(serverStatus()).toBe("live");
    });

    it("closing after the person looked at both scores: nothing is kept, they are shown again", async () => {
      await t.twoScores([5], [3]);
      const { seen } = await t.read();
      await close();
      expect(await t.d.manager.keepScore(t.matchId, "here", seen)).toMatchObject({
        kind: "changed",
        scores: { here: { status: "interrupted" } },
      });
    });

    it.each(["here", "server"] as const)("closed there after the person looked at both scores, keeping %s: they are shown again", async (side) => {
      await t.twoScores([5], [3]);
      const { seen } = await t.read();
      t.server.editAsWebsite("matches", t.matchId, { status: "completed" });
      expect(await t.d.manager.keepScore(t.matchId, side, seen)).toMatchObject({
        kind: "changed",
        scores: { here: { status: "live" }, server: { status: "interrupted" } },
      });
      expect(await t.keep(side)).toEqual({ kind: "kept" });
    });

    it("closed there as scoring was taken to keep this score: nothing is replaced, and they are shown again", async () => {
      await t.twoScores([5], [3]);
      const { seen } = await t.read();
      t.server.hang(CLAIM);
      const keeping = t.d.manager.keepScore(t.matchId, "here", seen);
      await waitFor(() => t.server.hungCount > 0, { message: "scoring asked for" });
      t.server.editAsWebsite("matches", t.matchId, { status: "completed" });
      t.server.releaseHung();
      expect(await keeping).toMatchObject({ kind: "changed", scores: { server: { status: "interrupted" } } });
      expect(serverStatus()).toBe("completed");
      expect(await t.keep("here")).toEqual({ kind: "kept" });
      await waitFor(() => serverStatus() === "live", { message: "this score, in progress" });
    });

    it("the match edited there, its score the same: the choice goes through", async () => {
      await t.twoScores([5], [3]);
      const { seen } = await t.read();
      t.server.editAsWebsite("matches", t.matchId, { location: "Another gym" });
      expect(await t.d.manager.keepScore(t.matchId, "server", seen)).toEqual({ kind: "kept" });
    });
  });

  describe("closing without network while the other device scores", () => {
    it.each(["here", "server"] as const)("asks once back online, and keeping %s loses nothing", async (side) => {
      const other = await shared();
      t.d.goOffline();
      await close();
      await otherTakes(other);
      await other.scoreOnline();
      const both = await t.bothRecords();
      t.d.goOnline();
      await t.until("two-scores");
      expect(serverStatus()).toBe("live");

      expect(await t.read()).toMatchObject({ here: { points: 4, status: "interrupted" }, server: { points: 5, status: "live" } });
      expect(await t.keep(side)).toEqual({ kind: "kept" });
      await waitFor(() => serverStatus() === (side === "here" ? "completed" : "live"), { message: "the kept status" });
      t.expectOneWholeRecord([side === "here" ? 4 : 5]);
      await t.expectNothingLost(both);
      await waitFor(async () => (await t.unsent()) === 0, { message: "nothing unsent" });
      await sameEverywhere();
    });

    it("nobody else scored: it is sent, and nobody is asked", async () => {
      await shared();
      t.d.goOffline();
      await close();
      t.d.goOnline();
      await t.finishes([4]);
      expect(serverStatus()).toBe("completed");
      expect(t.asked).toEqual([]);
    });

    it("undone before the network is back: the other device's score is taken, and nobody is asked", async () => {
      const other = await shared();
      t.d.goOffline();
      const { history, closed } = await close();
      await otherTakes(other);
      await other.scoreOnline();
      await history.undo(closed, record);
      t.d.goOnline();
      await t.until("lost");
      await waitFor(async () => (await t.pointsHere()).length === 5, { message: "the other device's points" });
      expect(t.asked).toEqual([]);
      expect(await t.setAside()).toEqual([]);
      expect(serverStatus()).toBe("live");
      await sameEverywhere();
    });

    it("the other device closed it too, with the same score: nobody is asked", async () => {
      const other = await shared();
      t.d.goOffline();
      await close();
      await otherTakes(other, "completed");
      t.d.goOnline();
      await t.until("lost");
      expect(t.asked).toEqual([]);
      expect(await statusHere()).toBe("completed");
      expect(await t.unsent()).toBe(0);
    });
  });

  describe("the other device closed it", () => {
    it.each(["here", "server"] as const)("while this one went on without network: keeping %s", async (side) => {
      const other = await shared();
      t.d.goOffline();
      await score();
      await otherTakes(other, "completed");
      const both = await t.bothRecords();
      t.d.goOnline();
      await t.until("two-scores");
      expect(await t.read()).toMatchObject({ here: { points: 5, status: "live" }, server: { points: 4, status: "interrupted" } });
      expect(await t.keep(side)).toEqual({ kind: "kept" });
      const expected = side === "here" ? "live" : "completed";
      await waitFor(async () => serverStatus() === expected && (await statusHere()) === expected, { message: expected });
      await t.expectNothingLost(both);
    });

    it("with nothing unsent here, this one shows it closed, and nobody is asked", async () => {
      const other = await shared();
      await otherTakes(other, "completed");
      t.d.platform.foreground();
      await t.until("lost");
      await waitFor(async () => (await statusHere()) === "completed", { message: "closed here" });
      expect(t.asked).toEqual([]);
      await expect(resume()).rejects.toMatchObject({ name: "WriteRefusedError", reason: "scoring-moved" });
      expect(await statusHere()).toBe("completed");
      expect(serverStatus()).toBe("completed");
    });
  });

  describe("resuming a match the other device has in hand", () => {
    it("asks who scores first: it is left to that device, and the person isn't asked to choose", async () => {
      const other = await shared();
      await close();
      await t.d.settle(t.matchId);
      await otherTakes(other, "live");
      await other.scoreOnline();

      expect(await t.d.manager.claimMatch(t.matchId)).toMatchObject({ claimed: false });
      await expect(resume()).rejects.toMatchObject({ reason: "scoring-moved" });
      await waitFor(async () => (await t.pointsHere()).length === 5, { message: "the other device's points" });
      expect(t.asked).toEqual([]);
      expect(await statusHere()).toBe("live");
    });

    it.each([
      ["it is still closed: resumed, from that device's score", "completed", "live"],
      ["it was finished there: it stays finished", "won", "completed"],
    ])("scoring taken over, %s", async (_, there, expected) => {
      const other = await shared();
      await close();
      await t.d.settle(t.matchId);
      await otherTakes(other, "live");
      await other.scoreOnline();
      t.server.editAsWebsite("matches", t.matchId, there === "won" ? { status: "completed", home_score: 3 } : { status: there });

      expect(await t.d.manager.takeScoring(t.matchId)).toBe("reload");
      await resume();
      await t.finishes([5]);
      expect(serverStatus()).toBe(expected);
      expect(t.asked).toEqual([]);
    });
  });

  describe("the app closed after closing the match", () => {
    it.each([
      ["with network", false],
      ["without network", true],
    ])("%s: resumed after it opens again, it goes on where it stopped", async (_, offline) => {
      await shared();
      if (offline) t.d.goOffline();
      await close();
      await t.reopenApp();
      await resume();
      await score();
      if (offline) t.d.goOnline();
      await waitFor(() => serverStatus() === "live" && t.onServer().length === 5, { message: "all sent" });
      expect(t.asked).toEqual([]);
      expect(await t.unsent()).toBe(0);
      await sameEverywhere();
    });

    it("between the undo and its upload: the match is in progress everywhere once it opens again", async () => {
      await shared();
      const { history, closed } = await close();
      await t.d.settle(t.matchId);
      t.d.goOffline();
      await history.undo(closed, record);
      await t.reopenApp();
      expect(await statusHere()).toBe("live");
      t.d.goOnline();
      await waitFor(() => serverStatus() === "live", { message: "in progress on the server" });
      expect(t.asked).toEqual([]);
    });
  });
});
