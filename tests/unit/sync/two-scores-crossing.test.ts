import { describe, expect, it } from "vitest";
import { serverRows, type OtherDevice } from "../helpers/other-device";
import { waitFor } from "../helpers/wait";
import { CLAIM, REPLACE, setupTwoScores, TABLES } from "./two-scores-helpers";

/**
 * Two persons choose at once, each on their device. The requests of this one are stopped before each of its steps, and
 * the other device does its own steps there: every order of the two, whatever each of them chose.
 */
describe("two devices choosing at the same time", () => {
  const t = setupTwoScores();

  /** What this device asks the server for when it keeps its own score, one step each. */
  const STEPS = ["reads", "claims", "reads again", "replaces", "reads the result", "is done"] as const;
  /** What the other device does with the server when it keeps its own. */
  const OTHER = ["looks", "claims", "replaces"] as const;

  /** Runs `act(step)` right before each step of this device. */
  async function stepByStep(run: () => Promise<unknown>, act: (step: number) => Promise<void>): Promise<unknown> {
    const targets = ["rpc:get_match_scorer", CLAIM, "rpc:get_match_scorer", REPLACE, "rpc:get_match_scorer"];
    // The question whether the function exists comes first, and changes nothing.
    const running = run().then((result) => ({ result }), (error: unknown) => ({ error }));
    let isOver = false;
    void running.then(() => (isOver = true));
    let step = 0;
    for (const target of targets) {
      t.server.hang(target, (request) => request.headers["x-device-id"] === "device-a" && (request as any).params?.p_seen !== "");
      await waitFor(() => isOver || t.server.hungCount > 0, { message: STEPS[step], intervalMs: 2 });
      await act(step++);
      // Armed before this one goes on, so that the next one can't pass unseen.
      t.server.releaseHung();
      if (isOver) break;
    }
    const outcome = await running;
    // It gave up before: the other device goes on alone.
    while (step < STEPS.length) await act(step++);
    return outcome;
  }

  const orders: number[][] = [];
  for (let looks = 0; looks < STEPS.length; looks++) {
    for (let claims = looks; claims < STEPS.length; claims++) {
      for (let replaces = claims; replaces < STEPS.length; replaces++) orders.push([looks, claims, replaces]);
    }
  }

  /** The other device's own score, kept as the app does: refused as soon as the server isn't what it looked at. */
  function otherKeepsIts(other: OtherDevice, order: number[]) {
    const version = () => JSON.stringify(TABLES.map((table) => serverRows(t.server, t.matchId)[table]));
    let seen = "";
    let state: "choosing" | "kept" | "changed" = "choosing";
    return {
      state: () => state,
      async act(step: number): Promise<void> {
        for (const [index, at] of order.entries()) {
          if (at !== step || state !== "choosing") continue;
          if (OTHER[index] === "looks") seen = version();
          if (OTHER[index] === "claims") {
            await other.takeScoring();
            if (version() !== seen) state = "changed";
          }
          if (OTHER[index] === "replaces") {
            const isUnchanged = version() === seen;
            state = isUnchanged && (await other.replace().then(() => true, () => false)) ? "kept" : "changed";
          }
        }
      },
    };
  }

  it.each(orders)("both keep their own (the other one looks at step %i, claims at %i, replaces at %i): one whole score, and nothing lost", async (...order) => {
    // Seen by this device: the start of the other one's score. The rest is only on the other device.
    const other = await t.twoScores([5], [3]);
    other.recordSets([4]);
    const both = await t.bothRecords();
    const { seen } = await t.read();
    const theirs = otherKeepsIts(other, order);
    const outcome = (await stepByStep(() => t.d.manager.keepScore(t.matchId, "here", seen), theirs.act)) as any;

    const points = t.onServer().length;
    expect([5, 7], "one of the two, whole").toContain(points);
    t.expectOneWholeRecord(points === 5 ? [5] : [3, 4]);
    const isKeptHere = outcome.result?.kind === "kept";
    if (points === 7) {
      // This device's score was replaced after it was sent, or never was: it isn't gone.
      expect(theirs.state()).toBe("kept");
    } else expect(theirs.state()).toBe("changed");
    await t.expectNothingLost(both);
    if (outcome.result?.scores === null) {
      // It took the place of the other one, and scoring was taken from this device right after.
      expect(await t.claimOf()).toBe("lost");
    } else if (!isKeptHere) {
      // Nothing of this device was applied: it asks again, with the numbers of now.
      expect(await t.claimOf()).toBe("two-scores");
      expect(await t.read()).toMatchObject({ here: { points: 5 }, server: { points } });
    }
    // Whatever happened, the person can still end it, and this device then shows what the server has.
    t.d.platform.foreground();
    await waitFor(async () => ["held", "lost", "two-scores"].includes((await t.claimOf())!), { message: "settled" });
    if ((await t.claimOf()) === "two-scores") expect(await t.keep("server")).toEqual({ kind: "kept" });
    await t.expectNothingLost(both);
  });

  it.each([0, 1, 2, 3, 4, 5].flatMap((claims) => [0, 1, 2, 3, 4, 5].filter((replaces) => replaces >= claims).map((replaces) => [claims, replaces])))(
    "this one keeps the server's while the other one keeps its own (claims at %i, replaces at %i)", async (claims, replaces) => {
      const other = await t.twoScores([5], [3]);
      other.recordSets([4]);
      const both = await t.bothRecords();
      const { seen } = await t.read();
      const theirs = otherKeepsIts(other, [0, claims, replaces]);
      // Its only reading: the question who scores, then the five tables.
      let step = 0;
      const targets = ["rpc:get_match_scorer", "matches", "sets", "player_stats", "score_points"];
      const keeping = t.d.manager.keepScore(t.matchId, "server", seen).then((result) => result, (error) => ({ error }));
      for (const target of targets) {
        t.server.hang(target, (request) => request.headers["x-device-id"] === "device-a");
        await waitFor(() => t.server.hungCount > 0 || step > 1, { message: target, timeoutMs: 150, intervalMs: 2 }).catch(() => undefined);
        await theirs.act(step++);
        t.server.releaseHung();
      }
      await keeping;
      await theirs.act(5);
      expect(theirs.state()).toBe("kept");
      t.expectOneWholeRecord([3, 4]);
      await t.expectNothingLost(both);
      t.d.platform.foreground();
      await waitFor(async () => ["lost", "two-scores"].includes((await t.claimOf())!), { message: "settled" });
      expect(t.holder()).toBe("device-b");
      await t.expectNothingLost(both);
    }
  );

  it("a third device in between: this one is told, and nothing is mixed", async () => {
    await t.twoScores([5], [3]);
    const { seen } = await t.read();
    t.server.hang(CLAIM, (request) => request.headers["x-device-id"] === "device-a");
    const keeping = t.d.manager.keepScore(t.matchId, "here", seen);
    await waitFor(() => t.server.hungCount > 0, { message: "scoring asked for" });
    await t.otherRecord([8], "device-c");
    t.server.releaseHung();
    expect(await keeping).toMatchObject({ kind: "changed", scores: { here: { points: 5 }, server: { points: 8 } } });
    t.expectOneWholeRecord([8]);
  });
});
