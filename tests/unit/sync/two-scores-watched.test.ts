import { describe, expect, it } from "vitest";
import { pickSchemaFields } from "@/lib/rxdb/sync/helper";
import { aScorePoint } from "../helpers/fixtures";
import type { OtherDevice } from "../helpers/other-device";
import { sleep, waitFor } from "../helpers/wait";
import { setupTwoScores } from "./two-scores-helpers";

const later = (ms: number) => new Date(Date.now() + ms).toISOString();

/** A match an older version of the app left here: every row is marked as unsent, and nobody ever claimed it here. */
describe("a device that only watched the match with an older version of the app", () => {
  const t = setupTwoScores();
  let other: OtherDevice;

  /** The other device scores; what the server had by then is here. `after`: what happens before the app is updated. */
  async function watched(after: () => Promise<unknown>): Promise<void> {
    await t.d.manager.destroy();
    other = await t.otherRecord([4]);
    for (const table of ["matches", "sets", "player_stats", "score_points"] as const) {
      const collection = t.d.db[table] as any;
      for (const row of t.server.rows(table, (candidate) => candidate.match_id === t.matchId || candidate.id === t.matchId)) {
        const { _deleted, ...doc } = pickSchemaFields(row, collection.schema.jsonSchema.properties) as any;
        await collection.insert(doc);
      }
    }
    await t.d.pending.collection.find().remove();
    await after();
    // The upgrade runs at the next start.
    await (await t.d.db.getLocal("sync-upgrade"))?.remove();
    t.server.log.length = 0;
  }
  const fiveMore = async () => {
    for (let n = 0; n < 5; n++) await other.scoreOnline();
  };
  const nobodyIsNamed = () => t.server.editAsWebsite("matches", t.matchId, { scorer_device_id: null });
  const expectShown = async (points: number) => {
    await waitFor(async () => (await t.claimOf()) === null && (await t.pointsHere()).length === points, { message: "the server's score" });
    await sleep(200);
    expect(t.asked).toEqual([]);
    expect(await t.claimOf(), "never claimed, so nothing lost").toBeNull();
    expect(await t.pointsHere()).toEqual(t.onServer());
    expect(await t.pointsHere()).toHaveLength(points);
    expect(await t.unsent()).toBe(0);
    expect(await t.setAside()).toEqual([]);
  };

  it.each(["the other device", "nobody"])("shows the server's score, without a question, %s being named", async (who) => {
    await watched(fiveMore);
    if (who === "nobody") nobodyIsNamed();
    const theirs = t.onServer();
    await t.reopenApp();
    await expectShown(9);
    expect(t.onServer()).toEqual(theirs);
    expect(t.writes().filter((entry) => entry.status === 200 || entry.status === 201)).toEqual([]);
  });

  it("the same when it was opened without network first", async () => {
    await watched(async () => undefined);
    t.d.goOffline();
    await t.reopenApp();
    await t.d.manager.syncMatch(t.matchId, 20);
    await fiveMore();
    t.d.goOnline();
    await expectShown(9);
  });

  it("nobody is asked either when a check of the server ends after another one took its score", async () => {
    await watched(fiveMore);
    const isExitCheck = (request: unknown) => (request as { columns?: string }).columns === "id, set_id, _deleted";
    let isFirst = true;
    t.server.hang("score_points", (request) => isExitCheck(request) && isFirst && !(isFirst = false));
    await t.reopenApp();
    await waitFor(() => t.server.hungCount === 1);
    await other.scoreOnline();
    await t.d.manager.syncMatch(t.matchId, 20);
    await waitFor(async () => (await t.unsent()) === 0);
    const claims: unknown[] = [];
    const watching = t.d.manager.tracked.get$().subscribe((matches) => claims.push(matches[t.matchId]?.claim));
    t.server.releaseHung();
    await sleep(400);
    await expectShown(10);
    watching.unsubscribe();
    expect(claims).not.toContain("two-scores");
  });

  it.each([
    ["the person takes scoring", () => t.d.manager.takeScoring(t.matchId)],
    ["nobody scores it", () => t.d.manager.claimMatch(t.matchId)],
  ])("goes on from the server's score when the page asks before anything else looked at the match: %s", async (why, ask) => {
    await watched(async () => undefined);
    t.d.goOffline();
    await t.reopenApp();
    await t.d.manager.syncMatch(t.matchId, 20);
    await fiveMore();
    if (why === "nobody scores it") nobodyIsNamed();
    t.d.online = true;
    await ask();
    expect(await t.claimOf()).toBe("held");
    expect(await t.pointsHere()).toHaveLength(9);
    expect(t.asked).toEqual([]);
  });

  it.each<[string, () => Promise<unknown>]>([
    ["a row the server doesn't have", async () => {
      const [set] = await t.liveHere("sets");
      await t.d.db.score_points.insert(aScorePoint(t.matchId, set.id, 5) as any);
    }],
    ["a row later than the server's", async () => {
      const [set] = await t.liveHere("sets");
      await t.d.db.sets.findOne(set.id).update({ $set: { home_score: 9, updated_at: later(60_000) } });
    }],
    ["a row removed here and not there", async () => {
      await t.d.db.score_points.findOne((await t.pointsHere())[0]).remove();
    }],
    ["a row removed there and not here", async () => {
      const row = t.server.row("score_points", (await t.pointsHere())[0])!;
      t.server.seed("score_points", { ...row, _deleted: true, updated_at: later(0) });
    }],
  ])("with %s, a person chooses", async (_, change) => {
    await watched(async () => {
      await fiveMore();
      await change();
      await t.d.pending.collection.find().remove();
    });
    const both = await t.bothRecords();
    await t.reopenApp();
    await t.until("two-scores");
    await sleep(100);
    expect(await t.bothRecords()).toEqual(both);
    expect(t.asked).toHaveLength(1);
  });
});
