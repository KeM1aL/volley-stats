import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keepChoice, putGoneAside, readChoice, type ChoiceView } from "@/components/sync/score-choice";
import { ScoreChoicePanel, withoutConnection } from "@/components/sync/score-choice-dialog";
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
const aChoice = (overrides: { here?: Partial<BothScores["here"]>; server?: Partial<BothScores["server"]>; fuller?: Side } = {}): BothScores => ({
  here: { ...summary(17), status: "live", incomplete: false, ...overrides.here },
  server: {
    ...summary(21),
    status: "live",
    holder: { deviceId: "b", userId: "u2", name: "Sam", deviceLabel: "iPad", claimedAt: null, lastActivityAt: "2026-10-07T10:05:00.000Z" },
    ...overrides.server,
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
    onPutAside: vi.fn(),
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
    expect(html).toContain("May still have actions to send.");
    const plain = (tag: string) => tag.replace(/ (data-testid|aria-label)="[^"]*"/g, "");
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

  it("says how the match stands with each score, when one of them was closed before its end", () => {
    const status = (html: string, side: Side) => new RegExp(`"score-choice-status-${side}">([^<]*)<`).exec(html)?.[1];
    expect(render({})).not.toContain("score-choice-status");
    const closedHere = render({ view: view({ scores: aChoice({ here: { status: "interrupted" } }) }) });
    expect([status(closedHere, "here"), status(closedHere, "server")]).toEqual(["Interrupted", "Live"]);
    const closedThere = render({ view: view({ scores: aChoice({ server: { status: "interrupted" } }) }) });
    expect([status(closedThere, "here"), status(closedThere, "server")]).toEqual(["Live", "Interrupted"]);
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

  it("names the score of each button, for a screen reader", () => {
    const html = render({});
    expect(button(html, "keep-here")).toContain('aria-label="Keep this score: This device"');
    expect(button(html, "keep-server")).toContain('aria-label="Keep this score: Sam"');
  });

  it("without the name of who scored it, says another device, never this one", () => {
    const scores = aChoice();
    scores.server.holder = { ...scores.server.holder, deviceId: null, name: null, deviceLabel: null };
    const html = render({ view: view({ scores }) });
    expect(button(html, "keep-server")).toContain("Another device");
    expect(render({ view: view({ scores }), confirming: "here" })).toContain("The other device stops scoring.");
  });

  it("says that the other device may have more to send before its numbers, which a small screen scrolls", () => {
    const html = render({});
    const card = html.slice(html.indexOf('"score-choice-server"'));
    expect(card).toContain("May still have actions");
    expect(card.indexOf("May still have actions")).toBeLessThan(card.indexOf(">Sets<"));
  });

  it("offers to put the score of a match that is gone aside, and nothing else", () => {
    const html = render({ view: view({ scores: null, error: "choice.gone", gone: true }) });
    expect(html).toContain("no longer exists on the server");
    expect(has(html, "put-aside") && has(html, "later")).toBe(true);
    expect(html).not.toContain("Retry");
    expect(has(render({}), "put-aside")).toBe(false);
  });

  it("says that a score changed, above the new numbers", () => {
    const html = render({ view: view({ changed: true }) });
    expect(has(html, "changed") && has(html, "keep-here")).toBe(true);
  });

  it("once the other score was chosen and can't be stored, says so, and only offers to try again", () => {
    const unfinished = view({ scores: null, error: "choice.unfinishedFull", unfinished: true });
    const html = render({ view: unfinished });
    expect(html).toContain("score is put aside");
    expect(html).toContain("Free some space, then try again");
    expect(html).not.toContain("Nothing is sent or removed until you choose");
    expect(html).not.toContain("nothing changed");
    expect(has(html, "retry") && has(html, "later")).toBe(true);
    expect(has(html, "keep-here") || has(html, "keep-server")).toBe(false);
  });

  it("without a connection, both scores stay where they are, unless one was already chosen", () => {
    expect(withoutConnection(view()).error).toBe("choice.needsConnection");
    expect(withoutConnection(null).error).toBe("choice.needsConnection");
    const html = render({ view: withoutConnection(view({ scores: null, error: "choice.unfinishedFull", unfinished: true })), onRetry: null });
    expect(html).toContain("score is put aside");
    expect(html).not.toContain("Both scores stay where they are");
    expect(has(html, "later")).toBe(true);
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
      { view: view({ error: "choice.storageFull" }) },
      { view: view({ scores: null, error: "choice.gone", gone: true }) },
      { view: view({ scores: null, error: "choice.unfinished", unfinished: true }) },
      { view: view({ scores: null, error: "choice.unfinishedFull", unfinished: true }) },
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
    ({ keepScore: vi.fn(keep), readBothScores: vi.fn(read), isSettling: vi.fn(async () => false) }) as any;
  const failure = (code: string, kind: "permanent" | "temporary" = "permanent") =>
    chooser(async () => {
      throw new ReplaceError({ kind, code: code as any });
    });

  it("reads both scores, or says that nothing is left to choose", async () => {
    expect(await readChoice(chooser(vi.fn()), "m1")).toEqual({ kind: "view", view: view({ scores: shown }) });
    expect(await readChoice(chooser(vi.fn(), async () => null), "m1")).toEqual({ kind: "over", chosen: null });
  });

  it("says that choosing needs a connection when the server can't be read", async () => {
    const step = await readChoice(chooser(vi.fn(), async () => Promise.reject(new Error("offline"))), "m1");
    expect(step).toEqual({ kind: "view", view: { scores: null, changed: false, error: "choice.needsConnection" } });
  });

  it("keeps exactly the scores that were shown", async () => {
    const manager = chooser(async () => ({ kind: "kept" }));
    expect(await keepChoice(manager, "m1", "here", shown)).toEqual({ kind: "over", chosen: "here" });
    expect(manager.keepScore).toHaveBeenCalledWith("m1", "here", "seen");
  });

  it("goes back to the new numbers when one of them changed", async () => {
    const newer = aChoice({ fuller: "here" });
    expect(await keepChoice(chooser(async () => ({ kind: "changed", scores: newer })), "m1", "server", shown)).toEqual({
      kind: "view",
      view: { scores: newer, changed: true, error: null },
    });
    expect(await keepChoice(chooser(async () => ({ kind: "changed", scores: null })), "m1", "server", shown)).toEqual({ kind: "over", chosen: null });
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

  it.each([
    ["the browser's own error", Object.assign(new Error("full"), { name: "QuotaExceededError" })],
    ["wrapped by the storage", Object.assign(new Error("bulkPut"), { inner: { name: "QuotaExceededError", message: "" } })],
  ])("names a full storage as such, and leaves both scores to choose from (%s)", async (_, error) => {
    const full = chooser(async () => Promise.reject(error));
    expect(await keepChoice(full, "m1", "server", shown)).toMatchObject({ view: { scores: shown, error: "choice.storageFull" } });
  });

  it.each([
    ["a full storage", new Error("QuotaExceededError"), "choice.unfinishedFull"],
    ["no connection", new Error("offline"), "choice.unfinished"],
    ["a refusal", new ScorerRpcError("P0002", "match not found", 404), "choice.unfinished"],
  ])("once the other score was chosen, a failure never says that nothing changed (%s)", async (_, error, text) => {
    const fail = async () => Promise.reject(error);
    const manager = { ...chooser(fail, fail), isSettling: async () => true };
    const step = { kind: "view", view: { scores: null, changed: false, error: text, unfinished: true } };
    expect(await keepChoice(manager, "m1", "server", shown)).toEqual(step);
    expect(await readChoice(manager, "m1")).toEqual(step);
  });

  it("a match that is gone can only be put aside", async () => {
    const gone = async () => Promise.reject(new ScorerRpcError("P0002", "match not found", 404));
    const manager = { ...chooser(vi.fn(), gone), putGoneAside: vi.fn(async () => true) };
    expect(await readChoice(manager, "m1")).toEqual({ kind: "view", view: { scores: null, changed: false, error: "choice.gone", gone: true } });
    expect(await putGoneAside(manager, "m1")).toEqual({ kind: "over", chosen: "put-aside" });
    // It is there after all: both scores again.
    expect(await putGoneAside({ ...chooser(vi.fn()), putGoneAside: async () => false }, "m1")).toMatchObject({ view: { scores: shown } });
    const full = { ...manager, putGoneAside: async () => Promise.reject(new Error("QuotaExceededError")) };
    expect(await putGoneAside(full, "m1")).toMatchObject({ view: { error: "choice.storageFull", gone: true } });
  });
});
