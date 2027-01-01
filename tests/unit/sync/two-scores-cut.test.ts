import { beforeEach, describe, expect, it } from "vitest";
import { claimMatchScorer } from "@/lib/rxdb/sync/scorer-claim";
import { aPlayerStat, aScorePoint, evenScore, USER_ID } from "../helpers/fixtures";
import { OtherDevice } from "../helpers/other-device";
import { sleep, waitFor } from "../helpers/wait";
import { setupTwoScores } from "./two-scores-helpers";

const isExitCheck = ({ columns }: { columns?: string }) => columns === "id, _deleted" || columns === "id, set_id, _deleted";

/**
 * The exit rule after the server could not be reached, the app never being told that it is offline: the answer it has
 * only holds if the server still names this device since the same moment.
 */
describe("the server could not be reached for a moment", () => {
  const t = setupTwoScores();
  let setId: string;
  const checks = () => t.by("device-a").filter((entry) => entry.table === "score_points" && isExitCheck(entry) && entry.status === 200).length;
  const named = () => t.by("device-a").filter((entry) => entry.table === "rpc:get_match_scorer" && entry.status === 200).length;

  beforeEach(async () => {
    await t.d.scoreMatch(t.matchId);
    [setId] = await t.d.recordSets(t.matchId, [3]);
    await t.d.settle(t.matchId);
    t.server.log.length = 0;
  });

  /** A rally that can't be sent, then what happens on the server, then the network again. */
  async function cut(meanwhile: () => unknown): Promise<void> {
    t.server.offline = true;
    await t.d.recordRally(t.matchId, setId, 4);
    await t.until("pending-force");
    await sleep(60);
    t.server.offline = false;
    // In one go: nothing of this device gets in between.
    await meanwhile();
  }
  const rowsOfAnother = () => {
    const stat = aPlayerStat(t.matchId, setId);
    t.server.seed("player_stats", stat);
    t.server.seed("score_points", aScorePoint(t.matchId, setId, 4, { player_stat_id: stat.id, ...evenScore(4) }));
  };
  const nameHere = (at: string) =>
    t.server.editAsWebsite("matches", t.matchId, { scorer_device_id: "device-a", scorer_name: "Alex", scorer_claimed_at: at });
  const finishes = async (rallies: number) => {
    await t.d.settle(t.matchId);
    expect(t.onServer()).toHaveLength(rallies);
    expect(t.onServer()).toEqual(await t.pointsHere());
    expect(t.asked).toEqual([]);
    expect(await t.claimOf()).toBe("held");
  };

  it("named since the same moment: one small request, not the whole check, and the rows go", async () => {
    await cut(() => undefined);
    await finishes(4);
    expect(checks()).toBe(0);
    expect(named()).toBeGreaterThan(0);
  });

  it("another device took scoring, recorded, and it came back: nothing leaves, and a person chooses", async () => {
    await cut(() => {
      rowsOfAnother();
      nameHere(new Date().toISOString());
    });
    await t.until("two-scores");
    expect(t.writes().filter((entry) => entry.status === 200 || entry.status === 201)).toEqual([]);
    expect(t.live("score_points")).toHaveLength(4);
    expect(checks()).toBe(1);
  });

  it("another device took scoring, recorded nothing, and it came back: checked again, then the rows go", async () => {
    await cut(async () => {
      const other = new OtherDevice(t.server, t.matchId);
      await other.takeScoring();
      nameHere(new Date().toISOString());
    });
    await finishes(4);
    expect(checks()).toBe(1);
  });

  it("this device claimed it again itself: checked again", async () => {
    await cut(() => new OtherDevice(t.server, t.matchId, "device-a", "Alex").takeScoring());
    await finishes(4);
    expect(checks()).toBe(1);
  });

  it("the server doesn't say since when: checked again", async () => {
    t.server.editAsWebsite("matches", t.matchId, { scorer_claimed_at: null });
    t.d.platform.foreground();
    await t.d.recordRally(t.matchId, setId, 4);
    await t.d.settle(t.matchId);
    expect(checks()).toBe(1);
    t.server.offline = true;
    await t.d.recordRally(t.matchId, setId, 5);
    await t.until("pending-force");
    t.server.offline = false;
    await finishes(5);
    expect(checks()).toBe(2);
  });

  it("a claim made while the rows were being read counts as another moment", async () => {
    t.d.platform.foreground();
    let held = false;
    t.server.hang("score_points", (query: any) => isExitCheck(query) && !held && (held = true));
    await t.d.recordRally(t.matchId, setId, 4);
    await waitFor(() => t.server.hungCount > 0, { message: "the check" });
    // In the window of an older version of the app, which hasn't noted it yet: only the server knows.
    await claimMatchScorer(t.server.client({ userId: USER_ID }) as any, { matchId: t.matchId, deviceId: "device-a", label: "old", force: true });
    expect(t.claims()).toBe(1);
    t.server.releaseHung();
    await t.d.settle(t.matchId);
    expect(checks()).toBe(1);
    t.server.offline = true;
    await t.d.recordRally(t.matchId, setId, 5);
    await t.until("pending-force");
    t.server.offline = false;
    await finishes(5);
    expect(checks(), "the answer was from before the claim").toBe(2);
  });

  it("an answer lost in between doesn't drop what was known", async () => {
    t.server.failNextOn("rpc:get_match_scorer", "network", "network", "network", "network", "network", "network", "network");
    await cut(() => undefined);
    await finishes(4);
    expect(checks()).toBe(0);
  });

  it("nor does one lost by the check itself", async () => {
    // Once the server told who scores the match, the next answers are the check's.
    const settled = t.d.manager.settled$.subscribe(() => {
      t.server.failNextOn("rpc:get_match_scorer", "network", "network", "network");
      settled.unsubscribe();
    });
    await cut(() => undefined);
    await finishes(4);
    expect(checks()).toBe(0);
  });

  it("is asked in full again when the app comes back", async () => {
    await cut(() => t.d.platform.foreground());
    await finishes(4);
    expect(checks()).toBe(1);
  });

  it("rows of another device written meanwhile are seen without any claim moment changing, once the app comes back", async () => {
    await cut(() => {
      rowsOfAnother();
      t.d.platform.foreground();
    });
    await t.until("two-scores");
    expect(t.live("score_points")).toHaveLength(4);
  });
});
