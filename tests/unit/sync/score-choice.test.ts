import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keepChoice, readChoice, type ChoiceView } from "@/components/sync/score-choice";
import { ScoreChoicePanel } from "@/components/sync/score-choice-dialog";
import type { BothScores } from "@/lib/rxdb/sync/manager";
import type { ScoreSummary, Side } from "@/lib/rxdb/sync/match-record";
import { ReplaceError } from "@/lib/rxdb/sync/replace-record";
import { ScorerRpcError } from "@/lib/rxdb/sync/scorer-claim";
import { renderHtml } from "../helpers/render";

vi.mock("@/lib/supabase/client", () => ({ supabase: {} }));
// The real ones only render in a browser, inside a dialog.
vi.mock("@/components/ui/alert-dialog", () => {
  const Plain = ({ children, "data-testid": id }: { children?: ReactNode; "data-testid"?: string }) =>
    createElement("div", { "data-testid": id }, children);
  return Object.fromEntries(
    ["", "Content", "Description", "Header", "Title"].map((part) => [`AlertDialog${part}`, Plain])
  );
});

const LOCALES = ["en", "fr", "es", "it", "pt"];
const summary = (points: number): ScoreSummary => ({
  sets: [
    { number: 1, home: 25, away: points },
    { number: 2, home: 3, away: 4 },
  ],
  points,
  statistics: points + 1,
  events: 2,
  lastActionAt: "2026-10-07T10:00:00.000Z",
});
const aChoice = (overrides: { here?: Partial<BothScores["here"]>; fuller?: Side } = {}): BothScores => ({
  here: { ...summary(17), incomplete: false, ...overrides.here },
  server: {
    ...summary(21),
    holder: { deviceId: "b", userId: "u2", name: "Sam", deviceLabel: "iPad", claimedAt: null, lastActivityAt: "2026-10-07T10:05:00.000Z" },
  },
  fuller: overrides.fuller ?? "server",
  seen: "seen",
});
const view = (overrides: Partial<ChoiceView> = {}): ChoiceView => ({ scores: aChoice(), changed: false, error: null, ...overrides });

type Panel = Partial<Parameters<typeof ScoreChoicePanel>[0]>;
const panel = (props: Panel) =>
  createElement(ScoreChoicePanel, {
    view: view(),
    confirming: null,
    keeping: false,
    onKeep: vi.fn(),
    onBack: vi.fn(),
    onConfirm: vi.fn(),
    onRetry: vi.fn(),
    onLater: vi.fn(),
    ...props,
  });
const render = (props: Panel) => renderHtml(panel(props));
const has = (html: string, id: string) => html.includes(`data-testid="score-choice-${id}"`);
const button = (html: string, id: string) => new RegExp(`<button[^>]*data-testid="score-choice-${id}"[^>]*>`).exec(html)?.[0] ?? "";

describe("the two scores on screen", () => {
  it("shows both with their numbers, who and on what, and neither preselected", () => {
    const html = render({});
    for (const text of ["This device", "Sam", "iPad", "25-17, 3-4", "25-21, 3-4", ">17<", ">18<", ">21<", ">22<"]) expect(html).toContain(text);
    expect(html).toContain("This device may still have actions to send.");
    const plain = (tag: string) => tag.replace(/ data-testid="[^"]*"/, "");
    expect(plain(button(html, "keep-here"))).toBe(plain(button(html, "keep-server")));
    expect(html).not.toContain("autofocus");
    expect(has(html, "later")).toBe(true);
    expect(has(html, "confirm")).toBe(false);
  });

  it("puts the fuller one first, with a mark", () => {
    const first = (html: string) => (html.indexOf('"score-choice-here"') < html.indexOf('"score-choice-server"') ? "here" : "server");
    expect(first(render({}))).toBe("server");
    const html = render({ view: view({ scores: aChoice({ fuller: "here" }) }) });
    expect(first(html)).toBe("here");
    expect(html.match(/Most complete/g)).toHaveLength(1);
  });

  it("says when the start of the match was not downloaded here", () => {
    expect(render({})).not.toContain("was not downloaded here");
    expect(render({ view: view({ scores: aChoice({ here: { incomplete: true } }) }) })).toContain("was not downloaded here");
  });

  it("can't keep this device's score without any set", () => {
    const html = render({ view: view({ scores: aChoice({ here: { sets: [] } }) }) });
    expect(button(html, "keep-here")).toContain("disabled=");
    expect(button(html, "keep-server")).not.toContain("disabled=");
  });

  it("says before it is done what is kept, what is put aside, and that the other device stops", () => {
    const here = render({ confirming: "here" });
    expect(here).toContain("Kept: 2 sets, 17 points, 18 statistics, 2 events.");
    expect(here).toContain("Put aside, on this device only: 2 sets, 21 points");
    expect(here).toContain("Sam stops scoring");
    const server = render({ confirming: "server" });
    expect(server).toContain("Kept: 2 sets, 21 points");
    expect(server).toContain("Put aside, on this device only: 2 sets, 17 points");
    expect(server).not.toContain("stops scoring");
    for (const html of [here, server]) {
      expect(has(html, "back") && has(html, "confirm")).toBe(true);
      expect(has(html, "keep-here") || has(html, "keep-server")).toBe(false);
    }
  });

  it("says that a score changed, above the new numbers", () => {
    const html = render({ view: view({ changed: true }) });
    expect(has(html, "changed") && has(html, "keep-here")).toBe(true);
  });

  it("shows no number and nothing to keep when the server can't be read, but can always be left", () => {
    const html = render({ view: view({ scores: null, error: "choice.needsConnection" }), onRetry: null });
    expect(html).toContain("Choosing needs a connection");
    expect(has(html, "here") || has(html, "server") || has(html, "keep-here") || has(html, "keep-server")).toBe(false);
    expect(has(html, "later")).toBe(true);
    expect(html).not.toContain("Retry");
  });

  it.each(LOCALES)("has all its texts (%s)", async (locale) => {
    const sync = (await import(`@/messages/${locale}/sync.json`)).default;
    const views: Panel[] = [
      { view: view({ changed: true, scores: aChoice({ here: { incomplete: true } }) }) },
      { confirming: "here" },
      { confirming: "server" },
      { view: view({ error: "errors.server_outdated" }) },
      { view: view({ scores: null, error: "choice.needsConnection" }) },
      { view: null },
    ];
    for (const props of views) {
      // A missing text shows its key.
      expect(renderHtml(panel(props), { locale, messages: { sync } })).not.toMatch(/sync\.|choice\.|errors\./);
    }
  });
});

describe("what a try leads to", () => {
  const shown = aChoice();
  beforeEach(() => void vi.spyOn(console, "warn").mockImplementation(() => undefined));
  afterEach(() => vi.restoreAllMocks());
  const chooser = (keep: () => Promise<unknown>, read: () => Promise<unknown> = async () => shown) =>
    ({ keepScore: vi.fn(keep), readBothScores: vi.fn(read) }) as any;
  const failure = (code: string, kind: "permanent" | "temporary" = "permanent") =>
    chooser(async () => {
      throw new ReplaceError({ kind, code: code as any });
    });

  it("reads both scores, or says that nothing is left to choose", async () => {
    expect(await readChoice(chooser(vi.fn()), "m1")).toEqual({ kind: "view", view: view({ scores: shown }) });
    expect(await readChoice(chooser(vi.fn(), async () => null), "m1")).toEqual({ kind: "over", kept: null });
  });

  it("says that choosing needs a connection when the server can't be read", async () => {
    const step = await readChoice(chooser(vi.fn(), async () => Promise.reject(new Error("offline"))), "m1");
    expect(step).toEqual({ kind: "view", view: { scores: null, changed: false, error: "choice.needsConnection" } });
  });

  it("keeps exactly the scores that were shown", async () => {
    const manager = chooser(async () => ({ kind: "kept" }));
    expect(await keepChoice(manager, "m1", "here", shown)).toEqual({ kind: "over", kept: "here" });
    expect(manager.keepScore).toHaveBeenCalledWith("m1", "here", "seen");
  });

  it("goes back to the new numbers when one of them changed", async () => {
    const newer = aChoice({ fuller: "here" });
    expect(await keepChoice(chooser(async () => ({ kind: "changed", scores: newer })), "m1", "server", shown)).toEqual({
      kind: "view",
      view: { scores: newer, changed: true, error: null },
    });
    expect(await keepChoice(chooser(async () => ({ kind: "changed", scores: null })), "m1", "server", shown)).toEqual({ kind: "over", kept: null });
  });

  it("explains a refusal, and leaves the other score to keep", async () => {
    expect(await keepChoice(failure("server_outdated"), "m1", "here", shown)).toEqual({
      kind: "view",
      view: { scores: shown, changed: false, error: "errors.server_outdated" },
    });
    const forbidden = chooser(async () => {
      throw new ScorerRpcError("42501", "refused", 403);
    });
    expect(await keepChoice(forbidden, "m1", "here", shown)).toMatchObject({ view: { scores: shown, error: "claim.forbiddenBody" } });
  });

  it("reads both again after a failure that may pass", async () => {
    expect(await keepChoice(failure("too_slow", "temporary"), "m1", "here", shown)).toMatchObject({ view: { scores: null, error: "errors.too_slow" } });
    expect(await keepChoice(failure("network", "temporary"), "m1", "here", shown)).toMatchObject({
      view: { scores: null, error: "choice.needsConnection" },
    });
  });
});
