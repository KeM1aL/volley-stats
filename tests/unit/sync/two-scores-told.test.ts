import { describe, expect, it } from "vitest";
import { OtherDevice } from "../helpers/other-device";
import { sleep, waitFor } from "../helpers/wait";
import { setupTwoScores } from "./two-scores-helpers";

describe("on the device whose score, all of it sent, was replaced", () => {
  const t = setupTwoScores();
  const noted = async () => (await t.d.manager.tracked.entry(t.matchId))?.replaced === true;

  const returns: [string, () => Promise<void>, () => Promise<void>][] = [
    ["left open", async () => undefined, async () => t.d.platform.foreground()],
    ["offline", async () => t.d.goOffline(), async () => t.d.goOnline()],
    ["closed", async () => t.d.manager.destroy(), async () => {
      await t.reopenApp();
      await t.d.openMatch(t.matchId);
      await t.d.manager.claimMatch(t.matchId);
    }],
  ];
  const cases = returns.flatMap((back) => [true, false].map((knows) => [back[0], knows, back] as const));

  it.each(cases)("app %s, knowing that scoring was taken: %s: it is told, and puts nothing aside", async (_how, knows, [, leave, comeBack]) => {
    await t.d.scoreMatch(t.matchId);
    await t.d.recordSets(t.matchId, [3]);
    await t.d.settle(t.matchId);
    const other = new OtherDevice(t.server, t.matchId).fromScratch().recordSets([6]);
    await other.takeScoring();
    if (knows) {
      t.d.platform.foreground();
      await t.until("lost");
    }
    await leave();
    await other.replace();
    await comeBack();
    await t.until("lost");
    await waitFor(() => t.d.manager.wasReplaced(t.matchId), { message: "told" });
    expect(await noted(), "for the page, and when the app is opened again").toBe(true);
    expect(t.asked, "nothing was unsent here").toEqual([]);
    expect(await t.setAside()).toEqual([]);
  });

  it("isn't told so when the other device only undid a point and went on", async () => {
    await t.d.scoreMatch(t.matchId);
    await t.d.recordSets(t.matchId, [3]);
    await t.d.settle(t.matchId);
    t.d.goOffline();
    const other = new OtherDevice(t.server, t.matchId).adopt();
    await other.takeScoring();
    const undone = t.live("score_points").at(-1)!;
    t.server.seed("score_points", { ...undone, _deleted: true, updated_at: new Date(Date.now() + 1000).toISOString() });
    const at = other.rows.score_points.findIndex((point) => point.id === undone.id);
    other.rows.score_points.splice(at, 1);
    for (let n = 0; n < 2; n++) {
      await other.scoreOnline();
      other.adopt();
    }
    t.d.goOnline();
    await t.until("lost");
    await waitFor(async () => (await t.pointsHere()).length === 4, { message: "the points it shows" });
    expect(await t.d.manager.wasReplaced(t.matchId)).toBe(false);
  });
});

describe("a device alone", () => {
  const t = setupTwoScores();

  it("long offline: its rows go one by one, a cut loses nothing, and nothing is asked", async () => {
    await t.d.scoreMatch(t.matchId);
    t.d.goOffline();
    await t.d.recordSets(t.matchId, [20, 15]);
    await t.until("pending-force");
    const mine = await t.pointsHere();
    let sent = 0;
    t.server.onWrite = () => void (++sent % 25 === 0 && t.d.goOffline());
    for (let tries = 0; tries < 10 && (await t.unsent()) > 0; tries++) {
      t.d.goOnline();
      await waitFor(async () => !t.d.online || (await t.unsent()) === 0, { message: "cut or done" });
    }
    t.server.onWrite = null;
    t.d.goOnline();
    await t.finishes([20, 15]);
    await sleep(100);
    expect(t.calls(), "the function").toEqual([]);
    expect(t.writes().every((entry) => entry.ids.length === 1), "row by row").toBe(true);
    expect(t.onServer()).toEqual(mine);
    expect(t.asked).toEqual([]);
    expect(await t.setAside()).toEqual([]);
  });
});
