import { createElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SyncBadge } from "@/components/sync/sync-badge";
import type { SetAsideScore } from "@/lib/rxdb/sync/set-aside";
import type { SyncStatus } from "@/lib/rxdb/sync/status";
import { renderHtml } from "../helpers/render";

const page = vi.hoisted(() => ({
  status: null as unknown,
  onLivePage: false,
  user: null as unknown,
  saveFile: vi.fn(async (_data: Blob, _name: string) => undefined),
  read: vi.fn(async (_id: string): Promise<unknown> => null),
  toast: vi.fn(),
  /** What a press on each button of the last render does, by test id. */
  press: {} as Record<string, () => void>,
}));
vi.mock("@/hooks/use-sync-status", () => ({ useSyncStatus: () => page.status }));
vi.mock("@/components/providers/local-database-provider", () => ({ useLocalDb: () => ({ localDb: { syncManager: { setAside: { get: page.read }, refusedScore: page.read } } }) }));
vi.mock("@/contexts/auth-context", () => ({ useAuth: () => ({ user: page.user }) }));
vi.mock("@/components/sync/use-match-labels", () => ({
  useMatchLabels: () => new Map([["m1", { text: "Lions – Bears · 07/10/2026", teamIds: ["home", "away"] }]]),
}));
vi.mock("@/lib/matches/last-live-match", () => ({ isLivePageOf: () => page.onLivePage }));
vi.mock("@/lib/platform", () => ({ platform: { saveFile: page.saveFile } }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: page.toast }) }));
vi.mock("@/components/ui/button", () => ({
  Button: ({ onClick, variant: _variant, size: _size, ...props }: Record<string, any>) => {
    if (onClick) page.press[props["data-testid"]] = onClick;
    return createElement("button", props);
  },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
// The real one only shows its content in a browser, once opened.
vi.mock("@/components/ui/popover", () => {
  const Plain = ({ children, "data-testid": id }: { children?: ReactNode; "data-testid"?: string }) =>
    createElement("div", { "data-testid": id }, children);
  return { Popover: Plain, PopoverTrigger: Plain, PopoverContent: Plain };
});

const score: SetAsideScore = {
  id: "0123456789abcdef",
  match_id: "m1",
  user_id: "u1",
  side: "here",
  at: "2026-10-07T12:00:00.000Z",
  summary: { sets: [{ number: 1, home: 25, away: 20 }], points: 45, statistics: 60, events: 1, lastActionAt: null },
  record: { matches: [], sets: [{ id: "s1", _deleted: false }], player_stats: [], score_points: [], events: [] },
};
const { record: _record, ...entry } = score;
const summaryOf = (overrides = {}) => ({ matchId: "m1", pending: 0, rejected: 0, otherAccount: false, choice: false, reasons: [], ...overrides });
function badge(overrides: Partial<SyncStatus>): string {
  page.status = { state: "saved", pendingCount: 0, rejectedCount: 0, onlyHereCount: 0, matches: [], setAside: [], ...overrides };
  return renderHtml(createElement(SyncBadge, { fullLabel: true }));
}

describe("the sync badge", () => {
  beforeEach(() => {
    page.onLivePage = false;
    page.user = { teamMembers: [{ team_id: "away" }] };
    page.press = {};
    vi.clearAllMocks();
  });

  it("says that all is saved only when it is", () => {
    expect(badge({})).toContain("All saved");
    for (const state of ["set-aside", "choice", "uploading", "waiting", "problem", "other-account"] as const) {
      const html = badge({ state });
      expect(html).not.toContain("All saved");
      expect(html).not.toContain("is on the server");
    }
  });

  it("leads to the match whose score is to choose, as this person's team", () => {
    const choice: Partial<SyncStatus> = { state: "choice", matches: [summaryOf({ choice: true, pending: 3 })] };
    const html = badge(choice);
    expect(html).toContain('data-state="choice"');
    expect(html).toContain("Lions – Bears");
    expect(html).toContain('href="/matches/live?id=m1&amp;team=away"');
    page.onLivePage = true;
    expect(badge(choice)).not.toContain("score-choice-link");
  });

  it("lists the scores put aside, each with its file", () => {
    const html = badge({ state: "set-aside", setAside: [entry] });
    expect(html).toContain('data-testid="set-aside"');
    expect(html).toContain('data-testid="set-aside-save"');
    expect(html).toContain("Lions – Bears");
    expect(html).toContain("25-20");
  });

  const refused: Partial<SyncStatus> = { state: "problem", rejectedCount: 2, matches: [summaryOf({ rejected: 2 })] };

  it("offers the file of a match only when something of it is refused, to who is signed in", () => {
    expect(badge(refused)).toContain('data-testid="refused-save"');
    expect(badge({ state: "waiting", pendingCount: 2, matches: [summaryOf({ pending: 2 })] })).not.toContain("refused-save");
    expect(badge({ state: "other-account", matches: [summaryOf({ otherAccount: true })] })).not.toContain("refused-save");
    page.user = null;
    expect(badge(refused)).not.toContain("refused-save");
  });

  describe.each<[string, string, Partial<SyncStatus>, string]>([
    ["a score put aside", "set-aside-save", { state: "set-aside", setAside: [entry] }, score.id],
    ["a score with refused changes", "refused-save", refused, "m1"],
  ])("the file of %s", (_, button, status, id) => {
    it("holds the whole score as it is stored", async () => {
      page.read.mockResolvedValueOnce(score);
      badge(status);
      page.press[button]();
      await vi.waitFor(() => expect(page.saveFile).toHaveBeenCalledTimes(1));
      expect(page.read).toHaveBeenCalledWith(id);
      const [data, name] = page.saveFile.mock.calls[0];
      expect(name).toBe("volleystats-score-2026-10-07-01234567.json");
      expect(JSON.parse(await data.text())).toEqual(score);
      expect(page.toast).not.toHaveBeenCalled();
    });

    it.each<[string, () => unknown]>([
      ["the score isn't there any more", () => page.read.mockResolvedValueOnce(null)],
      ["the device refuses the file", () => (page.read.mockResolvedValueOnce(score), page.saveFile.mockRejectedValueOnce(new Error("no room")))],
    ])("says so when it fails: %s", async (_why, fail) => {
      vi.spyOn(console, "error").mockImplementationOnce(() => undefined);
      fail();
      badge(status);
      page.press[button]();
      await vi.waitFor(() => expect(page.toast).toHaveBeenCalledWith({ variant: "destructive", title: "The file couldn't be saved" }));
    });
  });
});
