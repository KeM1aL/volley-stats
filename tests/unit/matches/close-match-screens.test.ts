import { createElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { CloseMatchDialog } from "@/components/matches/live/close-match-dialog";
import { InterruptedMatchPanel } from "@/components/matches/live/interrupted-match-panel";
import { LiveMatchSidebar } from "@/components/matches/live/live-match-sidebar";
import type { Match, Set } from "@/lib/types";
import { aSet } from "../helpers/fixtures";
import { browser, mount } from "../helpers/mount";
import { renderHtml } from "../helpers/render";
import { sleep } from "../helpers/wait";

// The dialog's content goes through a portal, which has no HTML on the server: plain elements instead.
vi.mock("@/components/ui/alert-dialog", () => {
  const plain = (tag: string) =>
    function Plain({ children, onClick: _onClick, ...props }: { children?: ReactNode; onClick?: unknown }) {
      return createElement(tag, props, children);
    };
  return {
    AlertDialog: ({ open, children }: { open: boolean; children: ReactNode }) => (open ? children : null),
    AlertDialogContent: plain("div"),
    AlertDialogHeader: plain("div"),
    AlertDialogFooter: plain("div"),
    AlertDialogTitle: plain("h2"),
    AlertDialogDescription: plain("p"),
    AlertDialogAction: plain("button"),
    AlertDialogCancel: plain("button"),
  };
});

const LOCALES = ["en", "es", "fr", "it", "pt"];
const messagesOf = async (locale: string) => (await import(`../../../messages/${locale}/index.ts`)).default;

describe("the button that closes a match", () => {
  const sidebar = (props: Partial<Parameters<typeof LiveMatchSidebar>[0]>, intl?: { locale: string; messages: object }) =>
    renderHtml(
      createElement(LiveMatchSidebar, {
        activePanel: null,
        onPanelChange: () => {},
        showPanel: false,
        onTogglePanel: () => {},
        ...props,
      }),
      intl
    );
  const layouts = [
    ["a phone held upright", { isMobile: true }],
    ["a phone held sideways", { isLandscape: true }],
    ["a wide screen", {}],
    ["a wide screen with labels", { navExpanded: true }],
  ] as const;

  it.each(layouts)("comes after the panel buttons on %s, with its label", async (_name, layout) => {
    for (const locale of LOCALES) {
      const messages = await messagesOf(locale);
      const html = sidebar({ ...layout, onCloseMatch: () => {} }, { locale, messages });
      expect(html.lastIndexOf("sidebar-btn-")).toBeGreaterThan(-1);
      expect(html.indexOf("close-match-btn")).toBeGreaterThan(html.lastIndexOf("sidebar-btn-"));
      expect(html).toContain(`>${messages.matches.live.close.button}</span>`);
    }
  });

  it.each(layouts)("is not there while scoring is blocked on %s", (_name, layout) => {
    expect(sidebar(layout)).not.toContain("close-match-btn");
  });
});

describe("the confirmation before closing a match", () => {
  const dialog = (currentSet: Partial<Set> | null, open = true) =>
    renderHtml(
      createElement(CloseMatchDialog, {
        open,
        onOpenChange: () => {},
        state: {
          match: { home_score: 1, away_score: null } as Match,
          currentSet: currentSet && (aSet("match-1", { set_number: 2, ...currentSet }) as unknown as Set),
          score: { home: 12, away: 9 },
        },
        homeName: "Home",
        awayName: "Away",
        onConfirm: () => {},
      })
    );

  it("shows the sets won, the score of the set in progress and what happens to it", () => {
    const html = dialog({ status: "live" });
    expect(html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ")).toContain("Home 1 – 0 Away Set 2 in progress: 12 – 9");
    expect(html).toContain("Nobody wins the set in progress; its points are kept.");
    expect(html).toContain("neither as a win nor as a loss");
    expect(html).toContain("You can resume it later.");
  });

  it.each([
    ["between two sets", { status: "completed" } as const],
    ["before the first set", null],
  ])("does not speak of a set in progress %s", (_when, currentSet) => {
    const html = dialog(currentSet);
    expect(html).toContain("Finished sets stay won.");
    expect(html).not.toContain("in progress");
  });

  it("shows nothing until asked for", () => {
    expect(dialog(null, false)).toBe("");
  });
});

describe("the end screen of an interrupted match", () => {
  const panel = (props: Partial<Parameters<typeof InterruptedMatchPanel>[0]>) =>
    renderHtml(createElement(InterruptedMatchPanel, { blocked: null, onResume: () => {}, resuming: false, ...props }));

  it("offers to undo right after closing, to resume later, never both", () => {
    const undoable = panel({ onUndo: () => {} });
    expect(undoable).toContain(">Interrupted<");
    expect(undoable).toContain("undo-btn");
    expect(undoable).not.toContain("resume-match");
    const later = panel({});
    expect(later).toContain(">Interrupted<");
    expect(later).toContain("resume-match");
    expect(later).not.toContain("undo-btn");
  });

  it("offers neither while scoring is blocked", () => {
    const html = panel({ blocked: "Taken over", onUndo: () => {} });
    expect(html).toContain("Taken over");
    expect(html).not.toMatch(/undo-btn|resume-match/);
  });

  it("shows it is waiting and takes no second tap while resuming", () => {
    expect(panel({})).not.toMatch(/animate-spin|disabled=""/);
    expect(panel({ resuming: true })).toMatch(/<button[^>]*disabled=""/);
    expect(panel({ resuming: true })).toContain("animate-spin");
  });

  it.each([
    ["takes the focus the confirmation leaves, right after closing", () => {}, true],
    ["leaves the focus alone when the match is opened later", undefined, false],
  ])("%s", async (_what, onUndo, focused) => {
    browser.document.activeElement = null;
    const { unmount } = await mount(
      createElement(InterruptedMatchPanel, { blocked: null, onResume: () => {}, resuming: false, onUndo })
    );
    await sleep(20);
    expect(!!browser.document.activeElement).toBe(focused);
    unmount();
  });
});
