import fs from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TakenOverBanner } from "@/components/sync/taken-over-banner";
import { OtherAccountNotice } from "@/components/sync/other-account-notice";
import { TwoScoresBanner } from "@/components/sync/two-scores-banner";
import { UnfinishedNotice } from "@/components/sync/unfinished-notice";
import { askUntilReplaced } from "@/hooks/use-ask-if-replaced";
import { renderHtml } from "../helpers/render";

vi.mock("@/lib/supabase/client", () => ({ supabase: {} }));

const LOCALES = ["en", "fr", "es", "it", "pt"];
const holder = { deviceId: "device-b", userId: "user-2", name: "Sam", deviceLabel: "iPad", claimedAt: null, lastActivityAt: null };
type State = Parameters<typeof TakenOverBanner>[0]["state"];
const banner = (state: State) => createElement(TakenOverBanner, { holder, state, onTakeBack: vi.fn() });
const messages = async (locale: string) => (await import(`@/messages/${locale}/sync.json`)).default;

describe("another device scores the match", () => {
  it.each(LOCALES)("says who and on what, and offers to take over (%s)", async (locale) => {
    const sync = await messages(locale);
    for (const state of ["taken-over", "replaced"] as const) {
      const html = renderHtml(banner(state), { locale, messages: { sync } });
      expect(html).toContain("Sam");
      expect(html).toContain("iPad");
      expect(html).toContain(sync.claim.takeOver);
    }
  });

  it("says something else when the score made here was replaced", () => {
    expect(renderHtml(banner("replaced"))).not.toBe(renderHtml(banner("taken-over")));
  });
});

describe("the match is scored on two devices", () => {
  it.each(LOCALES)("says that a choice is needed, and leads to it (%s)", async (locale) => {
    const sync = await messages(locale);
    const html = renderHtml(createElement(TwoScoresBanner, { onOpen: vi.fn() }), { locale, messages: { sync } });
    expect(html).toContain('data-testid="two-scores-banner"');
    expect(html).toContain('data-testid="two-scores-open"');
    expect(html).toContain(sync.choice.open);
  });

  // The page can't be rendered here: this only says it hasn't lost what the tests of the sync count on.
  it("is told on the live page, which reads the claim of the person who opens the match", () => {
    const page = fs.readFileSync(path.resolve(__dirname, "../../../app/matches/live/page.tsx"), "utf8");
    expect(page).toContain('tracked?.claim === "two-scores" && tracked.userId === userId');
    expect(page.match(/\{twoScoresNotice\}/g), "in the finished match and in the live one").toHaveLength(2);
    expect(page.match(/\{claimDialog\}/g), "in the finished match and in the live one").toHaveLength(2);
    expect(page).toContain("db.syncManager.claimOf(matchId");
    expect(page).toContain("const replaced = !!tracked?.replaced;");
    expect(page).toContain("useAskIfReplaced(matchId, lost && !replaced);");
  });

  it("the live page is read-only, without a question, while another account's score waits", () => {
    const page = fs.readFileSync(path.resolve(__dirname, "../../../app/matches/live/page.tsx"), "utf8");
    expect(page).toContain("match.matchId === matchId && match.otherAccount");
    expect(page).toContain("const scoringBlocked = otherAccount ||");
    expect(page).toContain("if (otherAccount) return <OtherAccountNotice />;");
    expect(page).toContain("prompt={otherAccount ? null : claimPrompt}");
  });

  it.each(LOCALES)("while the match becomes the server's, says so, always with a way to go on (%s)", async (locale) => {
    const sync = await messages(locale);
    for (const failed of [false, true]) {
      const html = renderHtml(createElement(UnfinishedNotice, { failed, onRetry: vi.fn() }), { locale, messages: { sync } });
      expect(html).toContain(`data-testid="${failed ? "refresh-failed" : "refreshing"}"`);
      expect(html).toContain('data-testid="retry-refresh"');
      expect(html).toContain(sync.badge.retry);
      expect(html).not.toContain("claim.");
    }
  });

  // No state of the page without a button: a spinner alone is only for what this page is doing itself.
  it("which the live page shows whatever led there", () => {
    const page = fs.readFileSync(path.resolve(__dirname, "../../../app/matches/live/page.tsx"), "utf8");
    expect(page).toContain("if (settling) return <UnfinishedNotice failed={refreshFailed} onRetry={() => void takeScoring()} />;");
    const spinner = page.slice(page.indexOf("const renderClaimNotice"), page.indexOf("if (settling) return <UnfinishedNotice"));
    expect(spinner.match(/if \(.*\) \{/g)).toEqual(["if (claimBusy) {"]);
  });

  it.each(LOCALES)("which the notice says (%s)", async (locale) => {
    const html = renderHtml(createElement(OtherAccountNotice), { locale, messages: { sync: await messages(locale) } });
    expect(html).toContain('data-testid="other-account-notice"');
    expect(html).not.toContain("claim.");
  });
});

describe("while a lost match is open", () => {
  afterEach(() => vi.useRealTimers());

  it("asks until the other record is there, however late it comes, then stops", async () => {
    vi.useFakeTimers();
    let replaced = false;
    const ask = vi.fn(async () => {
      if (ask.mock.calls.length === 1) throw new Error("no network");
      return replaced;
    });
    const told = vi.fn();
    askUntilReplaced(ask).subscribe(told);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(ask.mock.calls.length).toBeLessThan(35);
    expect(told).not.toHaveBeenCalled();
    replaced = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(told).toHaveBeenCalledWith(true);
    const asked = ask.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ask).toHaveBeenCalledTimes(asked);
  });
});
