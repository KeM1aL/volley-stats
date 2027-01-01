import { describe, expect, it, vi } from "vitest";
import type { Side } from "@/lib/rxdb/sync/match-record";
import { sleep, waitFor } from "../helpers/wait";
import { ids, setupTwoScores, TABLES, type BothRecords } from "./two-scores-helpers";

/** What is left of both scores, and of scoring, when a step fails or can never be done. */
describe("two scores, when something fails", () => {
  const t = setupTwoScores();

  describe("a full phone, or storage that fails", () => {
    const full = () => Object.assign(new Error("QuotaExceededError"), { name: "QuotaExceededError" });
    /** Both scores are where they were, and the next rally is recorded, online or not. */
    async function expectUsable(both: BothRecords): Promise<void> {
      expect(await t.claimOf()).toBe("two-scores");
      expect(await t.bothRecords()).toEqual(both);
      const [set] = await t.liveHere("sets");
      await t.d.recordRally(t.matchId, set.id, 6);
      t.d.goOffline();
      await t.reopenApp();
      await t.until("two-scores");
      await t.d.recordRally(t.matchId, set.id, 7);
      t.d.goOnline();
      expect(await t.read()).toMatchObject({ here: { points: 7 }, server: { points: 3 } });
    }

    it.each<[Side, string, () => unknown]>([
      ["server", "putting the score aside", () => vi.spyOn(t.d.manager.setAside, "add").mockRejectedValue(full())],
      ["here", "putting the score aside", () => vi.spyOn(t.d.manager.setAside, "add").mockRejectedValue(full())],
      ["server", "blocking the writes", () => vi.spyOn(t.d.manager.tracked, "setClaim").mockRejectedValueOnce(full())],
      ["server", "removing the entries", () => vi.spyOn(t.d.pending, "removeUnchanged").mockRejectedValueOnce(full())],
      ["here", "noting the claim", () => vi.spyOn(t.d.manager.tracked, "noteAsking").mockRejectedValueOnce(full())],
    ])("keeping the score of %s, failing at %s: nothing changed, and scoring goes on", async (side, _, fail) => {
      await t.twoScores([5], [3]);
      const both = await t.bothRecords();
      const { seen } = await t.read();
      fail();
      await expect(t.d.manager.keepScore(t.matchId, side, seen)).rejects.toThrow("Quota");
      vi.restoreAllMocks();
      await expectUsable(both);
    });

    it("an interrupted choice with something unsent is scored on at once, without the server", async () => {
      await t.twoScores([5], [3]);
      const both = await t.bothRecords();
      t.d.goOffline();
      await t.d.manager.tracked.setClaim(t.matchId, "settling");
      await t.reopenApp();
      await t.until("two-scores");
      await expectUsable(both);
    });
  });

  /** This device's score is put aside and its changes are not unsent any more; the other score couldn't be stored. */
  describe("the other score was chosen, and there is no room left to store it", () => {
    const full = () => Object.assign(new Error("QuotaExceededError"), { name: "QuotaExceededError" });
    let both: BothRecords;
    let seen: string;
    let room: () => void;
    async function stopped(who: string | null = "device-b"): Promise<void> {
      await t.twoScores([4, 2], [3]);
      if (!who) t.server.editAsWebsite("matches", t.matchId, { scorer_device_id: null });
      both = await t.bothRecords();
      ({ seen } = await t.read());
      const collections = TABLES.map((table) => (t.d.db as any)[table].storageInstance);
      const writes = collections.map((storage) => {
        const real = storage.bulkWrite.bind(storage);
        return vi.spyOn(storage, "bulkWrite").mockImplementation(async (rows: any, context: any) => {
          if (context === "sync-settle") throw full();
          return real(rows, context);
        });
      });
      room = () => writes.forEach((write) => write.mockRestore());
      await expect(t.d.manager.keepScore(t.matchId, "server", seen)).rejects.toThrow("Quota");
      expect(await t.claimOf()).toBe("settling");
      expect(await t.d.manager.isSettling(t.matchId)).toBe(true);
      expect(await t.unsent()).toBe(0);
      await t.expectNothingLost(both);
    }
    async function expectFinished(): Promise<void> {
      expect(await t.pointsHere()).toEqual(t.onServer());
      expect(t.onServer()).toEqual(both.theirs.score_points);
      expect(t.calls(), "never the server's score replaced").toEqual([]);
      await t.expectNothingLost(both);
    }

    it.each<[string, () => Promise<unknown>]>([
      ["the same press", () => t.d.manager.keepScore(t.matchId, "server", seen)],
      ["the other button, still on a screen", () => t.d.manager.keepScore(t.matchId, "here", seen)],
      ["reading again", () => t.d.manager.readBothScores(t.matchId)],
      ["the page's own 'try again'", () => t.d.manager.takeScoring(t.matchId)],
    ])("%s goes on with that choice, and takes nothing from the device that scores", async (_, press) => {
      await stopped();
      await expect(press().then((result) => (result === "refresh-failed" ? Promise.reject(full()) : result))).rejects.toThrow("Quota");
      expect(await t.claimOf(), "still no room").toBe("settling");
      room();
      await press();
      expect(await t.claimOf()).toBe("lost");
      expect(t.holder()).toBe("device-b");
      expect(t.claims()).toBe(0);
      await expectFinished();
    });

    it("a press goes on with that choice before anything else, even one that the server would refuse", async () => {
      await stopped();
      room();
      t.server.dropFunction("replace_match_record");
      await t.d.manager.keepScore(t.matchId, "here", seen).catch(() => null);
      expect(await t.claimOf()).toBe("lost");
      expect(await t.pointsHere()).toEqual(both.theirs.score_points);
      await t.expectNothingLost(both);
    });

    it("nobody scores it: 'try again' asks for it, once the score is stored", async () => {
      await stopped(null);
      room();
      expect(await t.d.manager.takeScoring(t.matchId)).toBe("reload");
      expect(await t.claimOf()).toBe("held");
      await expectFinished();
    });

    it("nobody scores it: the app coming back stores the score, and doesn't ask for scoring", async () => {
      await stopped(null);
      room();
      t.d.platform.foreground();
      await t.until(null);
      await sleep(100);
      expect(t.claims()).toBe(0);
      await expectFinished();
    });

    it("without the server it can't be scored yet, and every try says so", async () => {
      await stopped();
      room();
      t.d.goOffline();
      expect(await t.d.manager.takeScoring(t.matchId)).toBe("refresh-failed");
      await t.d.manager.claimMatchOffline(t.matchId);
      expect(await t.claimOf()).toBe("settling");
      await expect(t.d.startSet(t.matchId, { set_number: 3 })).rejects.toThrow();
      await expect(t.d.manager.readBothScores(t.matchId)).rejects.toThrow();
      t.d.goOnline();
      await t.until("lost");
      await waitFor(async () => (await t.pointsHere()).length === 3, { message: "the other score" });
      await expectFinished();
    });
  });

  describe("a match that is gone from the server", () => {
    const remove = () => {
      for (const table of TABLES) for (const row of t.live(table)) t.server.hardDelete(table, row.id);
      t.server.hardDelete("matches", t.matchId);
    };

    it("its score is put aside after a press, and nothing of it waits any more", async () => {
      await t.twoScores([5], [3]);
      const points = await t.pointsHere();
      expect(await t.d.manager.putGoneAside(t.matchId), "the match is there").toBe(false);
      remove();
      await expect(t.d.manager.readBothScores(t.matchId)).rejects.toMatchObject({ code: "P0002" });
      expect(await t.unsent()).toBeGreaterThan(0);
      vi.spyOn(t.d.manager.setAside, "add").mockRejectedValueOnce(new Error("QuotaExceededError"));
      await expect(t.d.manager.putGoneAside(t.matchId)).rejects.toThrow("Quota");
      expect(await t.unsent(), "first stored, then removed").toBeGreaterThan(0);
      expect(await t.d.manager.putGoneAside(t.matchId)).toBe(true);
      const [aside] = await t.setAside();
      expect(ids(aside.record.score_points as any)).toEqual(points);
      expect(aside.side).toBe("here");
      expect(await t.unsent()).toBe(0);
      expect(await t.d.manager.tracked.entry(t.matchId)).toBeNull();
    });

    it("isn't taken for gone when the server can't be reached", async () => {
      await t.twoScores([5], [3]);
      t.d.goOffline();
      await expect(t.d.manager.putGoneAside(t.matchId)).rejects.toThrow();
      expect(await t.setAside()).toEqual([]);
      expect(await t.claimOf()).toBe("two-scores");
    });
  });

  it("a row counted as sent, which the server lacks, is put aside before the score of a takeover comes in", async () => {
    await t.d.scoreMatch(t.matchId);
    await t.d.recordSets(t.matchId, [4]);
    await t.d.settle(t.matchId);
    const { id } = t.live("score_points").find((point) => point.point_number === 4)!;
    t.server.hardDelete("score_points", id);
    t.server.setScorer(t.matchId, { deviceId: "device-b" });
    t.d.platform.foreground();
    await t.until("lost");
    await waitFor(async () => !(await t.pointsHere()).includes(id), { message: "the other score here" });
    expect((await t.setAside()).flatMap(({ record }) => ids(record.score_points as any))).toContain(id);
    expect(t.asked).toEqual([]);
  });

  it("a lost match whose new score was written in part is finished later, and never shown as it is for good", async () => {
    await t.d.scoreMatch(t.matchId);
    await t.d.recordSets(t.matchId, [4]);
    await t.d.settle(t.matchId);
    await t.otherRecord([6, 2]);
    const write = vi.spyOn(t.d.db.score_points.storageInstance, "bulkWrite").mockRejectedValue(new Error("QuotaExceededError"));
    t.d.platform.foreground();
    await waitFor(() => write.mock.calls.some(([, context]) => context === "sync-settle"), { message: "the points being written" });
    await waitFor(async () => (await t.claimOf()) === "settling", { message: "noted as unfinished" });
    write.mockRestore();
    await t.reopenApp();
    await t.until("lost");
    await waitFor(async () => (await t.pointsHere()).length === 8, { message: "the whole score" });
  });
});
