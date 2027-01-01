import { beforeEach, describe, expect, it, vi } from "vitest";
import { SyncManager } from "@/lib/rxdb/sync/manager";
import { TrackedMatches } from "@/lib/rxdb/sync/tracked-matches";
import { anEvent, aPlayerStat, aScorePoint, aSet, evenScore } from "../helpers/fixtures";
import type { OtherDevice } from "../helpers/other-device";
import { expectServerEqualsDevice } from "../helpers/test-device";
import { holdsFor, sleep, waitFor } from "../helpers/wait";
import { CLAIM, setupTwoScores, type BothRecords } from "./two-scores-helpers";

/** The exit rule: what the server has is looked at before the first row leaves. Its requests read these columns only. */
const isExitCheck = ({ columns }: { columns?: string }) => columns === "id, _deleted" || columns === "id, set_id, _deleted";

describe("another device's work is on the server, and this one never took it in", () => {
  const t = setupTwoScores();
  const withoutTheNote = () => void vi.spyOn(TrackedMatches.prototype, "noteAsking").mockResolvedValue();
  const withoutTheExitRule = () => void vi.spyOn(SyncManager.prototype as any, "checkExit").mockResolvedValue(true);
  const nobodyIsNamed = () => t.server.editAsWebsite("matches", t.matchId, { scorer_device_id: null });

  /** This device shows the first points of the other one's score. */
  async function shows(rallies: number): Promise<OtherDevice> {
    const other = await t.otherRecord([rallies]);
    await t.d.openMatch(t.matchId);
    await waitFor(async () => (await t.pointsHere()).length === rallies, { message: "the other device's first points" });
    return other;
  }
  async function takeOverWithoutAnAnswer(): Promise<void> {
    t.server.loseNextResponse(CLAIM);
    await expect(t.d.manager.takeScoring(t.matchId)).rejects.toThrow();
    expect(t.holder(), "the server did it").toBe("device-a");
  }
  const rallyHere = async (n: number) => t.d.recordRally(t.matchId, (await t.liveHere("sets"))[0].id, n);
  const scoreOffline = async (n: number) => {
    await t.d.manager.claimMatchOffline(t.matchId);
    await rallyHere(n);
  };

  const stories: Record<string, () => Promise<void>> = {
    "a takeover whose answer was lost, then offline": async () => {
      const other = await shows(5);
      for (let n = 0; n < 5; n++) await other.scoreOnline();
      await takeOverWithoutAnAnswer();
      t.d.goOffline();
      await scoreOffline(6);
      t.server.log.length = 0;
      t.d.goOnline();
    },
    "the same, the app closed right after": async () => {
      const other = await shows(5);
      for (let n = 0; n < 5; n++) await other.scoreOnline();
      await takeOverWithoutAnAnswer();
      t.d.goOffline();
      await t.reopenApp();
      await scoreOffline(6);
      t.server.log.length = 0;
      t.d.goOnline();
    },
    "the same, without ever going offline": async () => {
      const other = await shows(5);
      for (let n = 0; n < 4; n++) await other.scoreOnline();
      await takeOverWithoutAnAnswer();
      t.server.log.length = 0;
      await scoreOffline(6);
    },
    "the other device only undid points before it": async () => {
      await shows(6);
      const updated_at = new Date().toISOString();
      for (const { id } of t.live("score_points").filter((point) => point.point_number > 3)) {
        t.server.seed("score_points", { ...t.server.row("score_points", id)!, _deleted: true, updated_at });
      }
      t.server.seed("sets", { ...t.live("sets")[0], ...evenScore(3), updated_at });
      await takeOverWithoutAnAnswer();
      t.d.goOffline();
      await scoreOffline(7);
      t.server.log.length = 0;
      t.d.goOnline();
    },
    "a claim that took nothing from anyone, its answer lost": async () => {
      await shows(3);
      await t.otherRecord([6]);
      nobodyIsNamed();
      t.server.loseNextResponse(CLAIM);
      await expect(t.d.manager.claimMatch(t.matchId)).rejects.toThrow();
      t.d.goOffline();
      await t.d.manager.claimMatchOffline(t.matchId);
      const set = await t.d.startSet(t.matchId, { set_number: 2 });
      await t.d.recordRally(t.matchId, set.id, 1);
      t.server.log.length = 0;
      t.d.goOnline();
    },
  };
  const names = Object.keys(stories);
  // Nobody was named, so there is no name to note: only the exit rule tells.
  const noted = names.slice(0, 4);

  it.each([
    ...names.map((name) => [name, "both protections", () => undefined] as const),
    ...names.map((name) => [name, "only the exit rule", withoutTheNote] as const),
    ...noted.map((name) => [name, "only the note of the claim", withoutTheExitRule] as const),
  ])("%s, with %s: nothing leaves, and a person chooses", async (name, _, weaken) => {
    weaken();
    await stories[name]();
    await t.until("two-scores");
    const both = await t.bothRecords();
    await holdsFor(() => t.writes().length === 0, 200, "nothing sent");
    await waitFor(() => t.asked.length === 1, { message: "asked once" });
    expect(await t.bothRecords(), "both scores stay where they are").toEqual(both);
    expect((await t.read()).server.holder.deviceId, "never this device's name on the other score").not.toBe("device-a");
  });

  it.each(["two-scores", "without the note"])("the other score keeps the name of who recorded it (%s)", async (how) => {
    if (how === "without the note") withoutTheNote();
    await stories[names[0]]();
    await t.until("two-scores");
    const { holder } = (await t.read()).server;
    expect(holder.name).toBe(how === "without the note" ? null : "Sam");
  });

  describe("a mix built in the storage, with no story behind it", () => {
    let both: BothRecords;
    const sentTo = (table: string) => t.writes().filter((entry) => entry.table === table).length;

    /** This device holds scoring, here and on the server, which has rows that came from nowhere. */
    async function mix(theirs: (setId: string) => void): Promise<void> {
      await t.d.scoreMatch(t.matchId);
      const [setId] = await t.d.recordSets(t.matchId, [4]);
      await t.d.settle(t.matchId);
      await t.d.manager.destroy();
      await t.d.recordRally(t.matchId, setId, 5);
      theirs(setId);
      both = await t.bothRecords();
      t.server.log.length = 0;
      await t.reopenApp();
    }

    it.each<[string, (setId: string) => void]>([
      ["a point", (setId) => t.server.seed("score_points", aScorePoint(t.matchId, setId, 5))],
      ["a statistic", (setId) => t.server.seed("player_stats", aPlayerStat(t.matchId, setId))],
      ["an event", (setId) => t.server.seed("events", anEvent(t.matchId, setId))],
      ["a set", () => t.server.seed("sets", aSet(t.matchId, { set_number: 2 }))],
      ["a point removed", () => {
        const { id } = t.live("score_points")[0];
        t.server.seed("score_points", { ...t.server.row("score_points", id)!, _deleted: true, updated_at: new Date().toISOString() });
      }],
    ])("%s: nothing leaves", async (_, theirs) => {
      await mix(theirs);
      await t.until("two-scores");
      await sleep(150);
      expect(t.writes()).toEqual([]);
      expect(await t.bothRecords()).toEqual(both);
      await t.keep("here");
      await t.expectNothingLost(both);
    });

    it.each<[string, (setId: string) => void]>([
      ["a comment outside the sets", () => t.server.seed("events", anEvent(t.matchId, null as any))],
      ["a point of a set that is removed there", () => {
        const set = aSet(t.matchId, { set_number: 2 });
        t.server.seed("sets", { ...set, _deleted: true });
        t.server.seed("score_points", aScorePoint(t.matchId, set.id, 1));
      }],
    ])("%s isn't another score: the rows go", async (_, theirs) => {
      await mix(theirs);
      await t.d.settle(t.matchId);
      expect(await t.claimOf()).toBe("held");
      expect(sentTo("score_points")).toBe(1);
      expect(t.asked).toEqual([]);
    });
  });

  it("rows left without a claim are held back too", async () => {
    await t.d.openMatch(t.matchId);
    await t.d.manager.destroy();
    await t.d.manager.tracked.setClaim(t.matchId, "held");
    await t.d.db.sets.insert(aSet(t.matchId) as any);
    await t.d.manager.tracked.setClaim(t.matchId, null);
    t.server.seed("sets", aSet(t.matchId));
    t.server.log.length = 0;
    await t.reopenApp();
    await t.until("two-scores");
    expect(t.writes()).toEqual([]);
  });

  it("rows that come in later, while something is unsent, lead to the same question, whoever is named", async () => {
    await t.d.scoreMatch(t.matchId);
    const [setId] = await t.d.recordSets(t.matchId, [3]);
    await t.d.settle(t.matchId);
    // Refused, past the exit rule: unsent here.
    t.server.denyWrites("score_points", (row) => row.point_number === 4);
    await t.d.recordRally(t.matchId, setId, 4);
    await waitFor(async () => (await t.unsent()) === 1, { message: "one point unsent" });
    t.server.seed("score_points", aScorePoint(t.matchId, setId, 4));
    for (const sync of (t.d.manager as any).matches.values()) sync.reSync();
    await t.until("two-scores");
    expect(await t.pointsHere()).toHaveLength(4);
  });
});

describe("when the exit rule asks", () => {
  const t = setupTwoScores();
  const checks = () => t.by("device-a").filter((entry) => entry.table === "score_points" && isExitCheck(entry)).length;
  beforeEach(() => void (t.server.log.length = 0));

  it("once for all the rows, with the ids and the removed marks only, and again when the app comes back", async () => {
    await t.d.scoreMatch(t.matchId);
    const [setId] = await t.d.recordSets(t.matchId, [4]);
    await t.d.settle(t.matchId);
    const first = t.server.log.findIndex((entry) => entry.op === "insert");
    expect(t.server.log.slice(0, first).some(isExitCheck), "before the first row").toBe(true);
    expect(checks()).toBe(1);
    t.d.platform.foreground();
    await t.d.recordRally(t.matchId, setId, 5);
    await t.d.settle(t.matchId);
    expect(checks()).toBe(2);
    await t.reopenApp();
    await t.d.recordRally(t.matchId, setId, 6);
    await t.d.settle(t.matchId);
    expect(checks()).toBe(3);
    expect(t.asked).toEqual([]);
  });

  it("without an answer nothing leaves, and it is asked again", async () => {
    await t.d.scoreMatch(t.matchId);
    await waitFor(() => t.d.manager.awaitMatchInSync(t.matchId), { message: "the first download" });
    const events = () => t.server.log.filter((entry) => entry.table === "events" && isExitCheck(entry));
    t.server.log.length = 0;
    // The only requests for the events here are the exit rule's.
    t.server.failNextOn("events", "network", "network");
    await t.d.recordSets(t.matchId, [2]);
    await t.d.settle(t.matchId);
    expect(events().length, "asked until it is answered").toBeGreaterThanOrEqual(3);
    const answered = t.server.log.indexOf(events().find((entry) => entry.status === 200)!);
    expect(t.server.log.slice(0, answered).filter((entry) => ["insert", "update"].includes(entry.op))).toEqual([]);
    expect(t.onServer()).toHaveLength(2);
    expect(t.asked).toEqual([]);
  });
});

describe("a device alone is never asked", () => {
  const t = setupTwoScores();
  let claims: Set<unknown>;
  beforeEach(() => {
    claims = new Set();
    t.d.manager.tracked.get$().subscribe((matches) => claims.add(matches[t.matchId]?.claim));
  });
  const expectNeverAsked = async () => {
    expect(claims, "not even for a moment").not.toContain("two-scores");
    expect(t.asked).toEqual([]);
    expect(await t.setAside()).toEqual([]);
  };

  it("undone online with the answer lost, then scored again under the same id", async () => {
    await t.d.scoreMatch(t.matchId);
    const [setId] = await t.d.recordSets(t.matchId, [3]);
    const { point } = await t.d.recordRally(t.matchId, setId, 4);
    await t.d.settle(t.matchId);
    t.server.loseNextResponse("score_points");
    // Nothing asks again before the app closes.
    t.server.onWrite = () => void (t.d.online = false);
    await t.d.db.score_points.findOne(point.id).remove();
    await waitFor(() => t.server.row("score_points", point.id)!._deleted === true, { message: "the undo on the server" });
    await t.d.manager.destroy();
    t.server.onWrite = null;
    t.d.online = true;
    await t.d.db.score_points.insert({ ...point, updated_at: new Date().toISOString() } as any);
    await t.reopenApp();
    await t.d.settle(t.matchId);
    expect(t.onServer()).toHaveLength(4);
    await expectServerEqualsDevice(t.d, t.matchId);
    await expectNeverAsked();
  });

  it("a claim whose answer was lost, in both ways of asking, then offline", async () => {
    await t.d.openMatch(t.matchId);
    t.server.loseNextResponse(CLAIM);
    await expect(t.d.manager.claimMatch(t.matchId)).rejects.toThrow();
    t.server.loseNextResponse(CLAIM);
    await expect(t.d.manager.takeScoring(t.matchId)).rejects.toThrow();
    t.d.goOffline();
    await t.reopenApp();
    await t.d.manager.claimMatchOffline(t.matchId);
    await t.d.recordSets(t.matchId, [3, 1]);
    t.d.goOnline();
    await t.finishes([3, 1]);
    await expectNeverAsked();
    expect(t.calls()).toEqual([]);
  });
});

describe("the note of a claim", () => {
  const t = setupTwoScores();
  const asking = async () => (await t.d.manager.tracked.entry(t.matchId))?.asking;

  it("is there before the request leaves, and stays until an answer was acted on", async () => {
    await t.otherRecord([3]);
    await t.d.openMatch(t.matchId);
    const noted: unknown[] = [];
    t.server.onRpc = (name) => {
      if (name === "claim_match_scorer") noted.push(asking());
    };
    t.server.loseNextResponse(CLAIM);
    await expect(t.d.manager.takeScoring(t.matchId)).rejects.toThrow();
    expect(await noted[0]).toMatchObject({ over: { deviceId: "device-b", name: "Sam" } });
    expect(await asking(), "an error isn't an answer").toMatchObject({ over: { name: "Sam" } });
    t.server.loseNextResponse(CLAIM);
    await expect(t.d.manager.takeScoring(t.matchId)).rejects.toThrow();
    expect(await asking(), "the server names this device now: the name noted stays").toMatchObject({ over: { name: "Sam" } });
    expect(await t.d.manager.claimMatch(t.matchId)).toMatchObject({ claimed: true });
    await t.until("held");
    expect(await asking()).toBeUndefined();
    expect(await t.pointsHere()).toHaveLength(3);
  });
});
