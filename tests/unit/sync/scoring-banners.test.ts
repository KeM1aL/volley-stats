import fs from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { TakenOverBanner } from "@/components/sync/taken-over-banner";
import { renderHtml } from "../helpers/render";

const holder = { deviceId: "device-b", userId: "user-2", name: "Sam", deviceLabel: "iPad", claimedAt: null, lastActivityAt: null };
type State = Parameters<typeof TakenOverBanner>[0]["state"];
const banner = (state: State) => createElement(TakenOverBanner, { holder, state, onTakeBack: vi.fn() });
const messages = async (locale: string) => (await import(`@/messages/${locale}/sync.json`)).default;

describe("another device scores the match", () => {
  it.each(["en", "fr", "es", "it", "pt"])("says who and on what, that a choice is needed, and offers to take over (%s)", async (locale) => {
    const sync = await messages(locale);
    const html = renderHtml(banner("scored-twice"), { locale, messages: { sync } });
    expect(html).toContain("Sam");
    expect(html).toContain("iPad");
    expect(html).not.toContain("scoredTwiceBanner");
    expect(html).toContain(sync.claim.takeOver);
  });

  it("says something else for each state", () => {
    const states = ["taken-over", "replaced", "scored-twice"] as const;
    const texts = states.map((state) => renderHtml(banner(state)));
    expect(new Set(texts).size).toBe(3);
  });

  // The page can't be rendered here: this only says it hasn't lost what the tests of the sync count on.
  it("is told on the live page, which reads the claim of the person who opens the match", () => {
    const page = fs.readFileSync(path.resolve(__dirname, "../../../app/matches/live/page.tsx"), "utf8");
    expect(page).toContain('tracked?.claim === "pending-force" ? tracked.lostTo : null');
    expect(page.match(/\{scoredTwiceNotice\}/g), "in the finished match and in the live one").toHaveLength(2);
    expect(page).toContain("db.syncManager.claimOf(matchId");
  });
});
