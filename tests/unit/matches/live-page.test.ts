import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import LivePage from "@/app/matches/live/page";
import { aScorePoint, aSet, FORMAT_ID, HOME_TEAM_ID, PLAYER_ID } from "../helpers/fixtures";
import { browser, mount, shown } from "../helpers/mount";
import type { TestDevice } from "../helpers/test-device";
import { holdsFor, waitFor } from "../helpers/wait";
import { serverPoints, setupManagerSuite } from "../sync/manager-helpers";

const page = vi.hoisted(() => ({
  params: new URLSearchParams(),
  router: { push: () => {} },
  auth: { user: { id: "user-1" } },
  db: { localDb: null as unknown },
  matchApi: { isMatchArchived: async () => false },
}));
/** A module whose components only record their props, under these names. */
const stubbed = vi.hoisted(() => async (names: Record<string, string>) => {
  const { stub } = await import("../helpers/mount");
  return Object.fromEntries(Object.entries(names).map(([component, name]) => [component, stub(name)]));
});
vi.mock("next/navigation", () => ({
  useSearchParams: () => page.params,
  useRouter: () => page.router,
  notFound: () => {
    throw new Error("not found");
  },
}));
vi.mock("@/contexts/auth-context", () => ({ useAuth: () => page.auth }));
vi.mock("@/components/providers/local-database-provider", () => ({ useLocalDb: () => page.db }));
vi.mock("@/components/providers/leave-guard-provider", () => ({ useLeaveGuard: () => {} }));
vi.mock("@/hooks/use-match-api", () => ({ useMatchApi: () => page.matchApi }));
vi.mock("@/hooks/use-keep-awake", () => ({ useKeepAwake: () => {} }));
vi.mock("@/hooks/use-toast", () => ({ toast: () => {} }));
// The page waits up to 5 seconds for a silent server: less here.
vi.mock("@/lib/utils/settle-within", async (importOriginal) => {
  const { settleWithin } = await importOriginal<typeof import("@/lib/utils/settle-within")>();
  return { settleWithin: <T>(promise: Promise<T>, ms: number) => settleWithin(promise, Math.min(ms, 300)) };
});

vi.mock("@/components/matches/live/live-match-header", () => stubbed({ LiveMatchHeader: "header" }));
vi.mock("@/components/matches/live/score-board", () => stubbed({ ScoreBoard: "scoreBoard" }));
vi.mock("@/components/matches/live/stat-tracker", () => stubbed({ StatTracker: "tracker" }));
vi.mock("@/components/sets/set-setup", () => stubbed({ SetSetup: "setSetup" }));
vi.mock("@/components/matches/live/live-match-sidebar", async () => {
  const { stub } = await import("../helpers/mount");
  const layout = (props: Record<string, any>) => (props.isLandscape ? "sideways" : props.isMobile ? "upright" : "desktop");
  return { LiveMatchSidebar: stub((props) => `sidebar ${layout(props)}`) };
});
vi.mock("@/components/matches/live/landscape-hint", () => stubbed({ LandscapeHint: "hint" }));
vi.mock("@/components/matches/live/late-player-dialog", () => stubbed({ LatePlayerDialog: "latePlayer" }));
vi.mock("@/components/matches/live/close-match-dialog", () => stubbed({ CloseMatchDialog: "closeDialog" }));
vi.mock("@/components/matches/live/interrupted-match-panel", () => stubbed({ InterruptedMatchPanel: "interrupted" }));
vi.mock("@/components/matches/match-score-details", () => stubbed({ MatchScoreDetails: "result" }));
vi.mock("@/components/matches/stats/mvp-analysis", () => stubbed({ MVPAnalysis: "mvp" }));
vi.mock("@/components/sync/sync-badge", () => stubbed({ SyncBadge: "syncBadge" }));
vi.mock("@/components/sync/scorer-claim-dialog", () => stubbed({ ScorerClaimDialog: "claimDialog" }));
vi.mock("@/components/sync/taken-over-banner", () => stubbed({ TakenOverBanner: "banner" }));
vi.mock("@/components/loading-page", () => stubbed({ LoadingPage: "loading" }));
vi.mock("@/components/ui/sheet", () => stubbed({ Sheet: "sheet", SheetContent: "sheetContent" }));
vi.mock("@/components/ui/tooltip", async () => {
  const { passThrough } = await import("../helpers/mount");
  return { Tooltip: passThrough, TooltipContent: passThrough, TooltipProvider: passThrough, TooltipTrigger: passThrough };
});

const LATE_PLAYER_ID = "10000000-0000-4000-8000-000000000008";
const CLAIM = "rpc:claim_match_scorer";

describe("the live page and an interrupted match", () => {
  const suite = setupManagerSuite();
  let device: TestDevice;
  let setId: string;
  let mounted: Awaited<ReturnType<typeof mount>> | undefined;

  beforeEach(async () => {
    Object.assign(browser, { innerWidth: 390, innerHeight: 844 });
    browser.navigator.onLine = true;
    suite.server().seed("match_formats", {
      id: FORMAT_ID,
      format: "6x6",
      sets_to_win: 2,
      point_by_set: 25,
      point_final_set: 15,
      decisive_point: false,
      rotation: true,
    });
    suite.server().seed("team_members", { id: LATE_PLAYER_ID, team_id: HOME_TEAM_ID, name: "Player 8", number: 8, role: "player" });
    device = await suite.device();
    await device.signIn();
    page.params = new URLSearchParams({ id: suite.matchId(), team: HOME_TEAM_ID });
    page.db.localDb = Object.defineProperty(device.db, "syncManager", { value: device.manager, configurable: true });
  });
  afterEach(() => {
    mounted?.unmount();
    shown.clear();
  });

  const serverMatch = () => suite.server().row("matches", suite.matchId())!;
  const localMatch = async () => (await device.db.matches.findOne(suite.matchId()).exec(true)).toMutableJSON();
  const claims = () => suite.server().log.filter((request) => request.table === CLAIM).length;
  const appears = (name: string) => waitFor(() => shown.has(name), { message: `${name} on screen` });
  const asked = () => waitFor(() => !!shown.get("claimDialog")?.prompt, { message: "the claim prompt" });
  const sidebars = () => [...shown].filter(([name]) => name.startsWith("sidebar")).map(([, props]) => props);
  const trackerScore = () => shown.get("tracker")!.score;
  const scoredElsewhere = { deviceId: "device-b", name: "Sam" };

  async function open(screen: "interrupted" | "tracker" | "syncBadge") {
    mounted = await mount(createElement(LivePage));
    await appears(screen);
  }

  /** One more point for the team, numbered like the tracker does: after the points it was given. */
  const scorePoint = () => {
    const { points, score, onPoint } = shown.get("tracker")!;
    return onPoint(aScorePoint(suite.matchId(), setId, points.length + 1, { home_score: score.home + 1, away_score: score.away }));
  };

  /** The person goes to another page. */
  const leave = () => mounted!.unmount();

  /** A first set at 2-0, on the server and here. */
  async function twoNil(status: "live" | "completed") {
    const set = suite.server().seed("sets", aSet(suite.matchId(), { home_score: 2 }));
    setId = set.id;
    [1, 2].forEach((n) => suite.server().seed("score_points", aScorePoint(suite.matchId(), setId, n)));
    suite.server().editAsWebsite("matches", suite.matchId(), { status });
    await device.openMatch(suite.matchId());
    await device.settle(suite.matchId());
  }

  /** The other device resumed the match, scored up to 4-3 and closed it again; this device has it all, but not on screen. */
  async function resumedElsewhere() {
    const add = (n: number, home: number, away: number) =>
      suite.server().seed("score_points", aScorePoint(suite.matchId(), setId, n, { home_score: home, away_score: away }));
    [[2, 1], [3, 1], [3, 2], [4, 2], [4, 3]].forEach(([home, away], index) => add(index + 3, home, away));
    suite.server().editAsWebsite("sets", setId, { home_score: 4, away_score: 3 });
    suite.server().editAsWebsite("matches", suite.matchId(), { home_available_players: [PLAYER_ID, LATE_PLAYER_ID] });
    await device.openMatch(suite.matchId());
    await device.settle(suite.matchId());
    expect(await device.db.score_points.find({ selector: { set_id: setId } }).exec()).toHaveLength(7);
    await waitFor(async () => !!(await device.db.team_members.findOne(LATE_PLAYER_ID).exec()));
  }

  function goOffline() {
    browser.navigator.onLine = false;
    device.goOffline();
  }

  it.each([
    ["an interrupted match asks nobody for scoring", "completed", "interrupted", 0, null],
    ["a match in progress asks for scoring", "live", "tracker", 1, "held"],
  ] as const)("opening %s", async (_what, status, screen, asks, claim) => {
    await twoNil(status);
    await open(screen);
    expect(claims()).toBe(asks);
    expect((await device.manager.tracked.entry(suite.matchId()))?.claim ?? null).toBe(claim);
  });

  it("Resume asks for scoring, then puts it back in progress where it stopped", async () => {
    await twoNil("completed");
    await open("interrupted");
    expect(shown.get("interrupted")!.onUndo).toBeUndefined();
    shown.get("interrupted")!.onResume();
    shown.get("interrupted")!.onResume(); // a second tap
    await appears("tracker");
    expect(claims()).toBe(1);
    expect(trackerScore()).toEqual({ home: 2, away: 0 });
    expect(shown.get("tracker")!.onUndo).toBeUndefined();
    await device.settle(suite.matchId());
    expect(serverMatch().status).toBe("live");
  });

  it.each([
    ["with scoring already here", true],
    ["after choosing to score here offline", false],
  ])("resumes from what this device has, not from an older screen, %s", async (_when, held) => {
    await twoNil("completed");
    if (held) await device.manager.claimMatch(suite.matchId());
    await open("interrupted");
    await resumedElsewhere();
    expect(shown.get("result")!.sets[0]).toMatchObject({ home_score: 2, away_score: 0 });

    goOffline();
    shown.get("interrupted")!.onResume();
    if (!held) {
      await asked();
      shown.get("claimDialog")!.onConfirm();
    }
    await appears("tracker");
    expect(trackerScore()).toEqual({ home: 4, away: 3 });
    expect([...shown.get("tracker")!.playerById.keys()].sort()).toEqual([PLAYER_ID, LATE_PLAYER_ID].sort());

    await scorePoint();
    browser.navigator.onLine = true;
    device.goOnline();
    await device.settle(suite.matchId());
    expect(suite.server().row("sets", setId)).toMatchObject({ home_score: 5, away_score: 3 });
    const numbers = serverPoints(suite.server(), suite.matchId()).map((point) => point.point_number);
    expect(numbers.sort()).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  /** Nothing puts the match back in progress, here or on the server. */
  const staysInterrupted = () =>
    holdsFor(
      async () => serverMatch().status === "completed" && (await localMatch()).status === "completed",
      600,
      "the match to stay interrupted"
    );

  it("leaving while the server doesn't answer leaves it interrupted", async () => {
    await twoNil("completed");
    await device.manager.claimMatch(suite.matchId()); // scoring is here: silence is enough to go on
    await open("interrupted");
    suite.server().hang(CLAIM);
    shown.get("interrupted")!.onResume();
    await waitFor(() => shown.get("interrupted")!.resuming && suite.server().hungCount === 1);
    leave();
    await staysInterrupted();
    suite.server().releaseHung();
    await staysInterrupted();
  });

  it.each([
    ["scoring is being taken over", CLAIM],
    ["the match is being updated after taking scoring over", "sets"],
  ])("leaving while %s leaves it interrupted", async (_when, waitingFor) => {
    await twoNil("completed");
    suite.server().setScorer(suite.matchId(), scoredElsewhere);
    await open("interrupted");
    shown.get("interrupted")!.onResume();
    await asked();
    suite.server().hang(waitingFor);
    shown.get("claimDialog")!.onConfirm();
    await waitFor(() => suite.server().hungCount > 0, { message: "the page waiting for the server" });
    leave();
    suite.server().releaseHung();
    await waitFor(() => serverMatch().scorer_device_id === "device-a", { message: "scoring taken over" });
    await staysInterrupted();
  });

  it.each([
    ["still there, resumes it", false, "live"],
    ["gone, leaves it interrupted", true, "completed"],
  ])("a late yes from the server, with the person %s", async (_what, gone, status) => {
    await twoNil("completed");
    await open("interrupted");
    suite.server().hang(CLAIM);
    shown.get("interrupted")!.onResume();
    await asked();
    if (gone) leave();
    suite.server().releaseHung();
    if (gone) await staysInterrupted();
    else await appears("tracker");
    await device.settle(suite.matchId());
    expect(serverMatch().status).toBe(status);
  });

  it("losing scoring while the server doesn't answer leaves the match to the other device", async () => {
    await twoNil("completed");
    await device.manager.claimMatch(suite.matchId());
    await open("interrupted");
    suite.server().setScorer(suite.matchId(), scoredElsewhere);
    suite.server().editAsWebsite("matches", suite.matchId(), { home_score: 2 });
    suite.server().hang(CLAIM);
    shown.get("interrupted")!.onResume();
    await waitFor(() => suite.server().hungCount === 1);
    await device.manager.checkClaims(); // back to the foreground
    await waitFor(() => shown.get("interrupted")!.blocked && !shown.get("interrupted")!.resuming, { message: "the end of the wait" });
    expect((await localMatch()).status).toBe("completed");

    suite.server().releaseHung();
    await device.manager.takeBackMatch(suite.matchId());
    await device.settle(suite.matchId());
    expect(serverMatch()).toMatchObject({ status: "completed", home_score: 2 });
  });

  it("scoring the server just gave: resumes from what the server has", async () => {
    await twoNil("completed");
    await open("interrupted");
    suite.server().seed("score_points", aScorePoint(suite.matchId(), setId, 3, { home_score: 3 }));
    suite.server().editAsWebsite("sets", setId, { home_score: 3 });
    shown.get("interrupted")!.onResume();
    await appears("tracker");
    expect(trackerScore()).toEqual({ home: 3, away: 0 });
  });

  it.each([
    ["yes", false],
    ["that another device scores it", true],
  ])("cancelling the claim prompt leaves it interrupted, even if the server says %s later", async (_answer, taken) => {
    await twoNil("completed");
    await open("interrupted");
    suite.server().hang(CLAIM);
    shown.get("interrupted")!.onResume();
    await asked();
    if (taken) suite.server().setScorer(suite.matchId(), scoredElsewhere);
    shown.get("claimDialog")!.onCancel();
    suite.server().releaseHung();
    await staysInterrupted();
    expect(shown.get("claimDialog")!.prompt).toBeNull();
  });

  it.each([
    ["upright", 390, 844],
    ["sideways", 844, 390],
  ])("with the phone %s, no way to close a match while scoring is blocked", async (layout, innerWidth, innerHeight) => {
    Object.assign(browser, { innerWidth, innerHeight });
    await twoNil("live");
    suite.server().setScorer(suite.matchId(), scoredElsewhere);
    await open("syncBadge");
    await asked();
    expect([...shown.keys()]).toEqual(expect.arrayContaining(["sidebar desktop", `sidebar ${layout}`]));
    for (const sidebar of sidebars()) expect(sidebar.onCloseMatch).toBeUndefined();

    shown.get("claimDialog")!.onConfirm();
    await waitFor(() => sidebars().every((sidebar) => sidebar.onCloseMatch), { message: "the button, once scoring is here" });
  });

  it("losing scoring closes the confirmation", async () => {
    await twoNil("live");
    await open("tracker");
    sidebars()[0].onCloseMatch();
    await waitFor(() => shown.get("closeDialog")!.open);
    await device.manager.tracked.setClaim(suite.matchId(), "lost", null);
    await waitFor(() => !shown.get("closeDialog")!.open, { message: "the confirmation closed" });
    await shown.get("closeDialog")!.onConfirm();
    expect((await localMatch()).status).toBe("live");
  });
});
