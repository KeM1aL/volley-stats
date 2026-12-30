import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearLastLiveMatch,
  isMatchResumable,
  LAST_LIVE_MATCH_KEY,
  readLastLiveMatch,
  saveLastLiveMatch,
} from "@/lib/matches/last-live-match";
import { clearCachedUser } from "@/lib/auth/user-cache";
import { memoryStorage } from "../helpers/storage";

const URL_A = "/matches/live?id=20000000-0000-4000-8000-000000000001&team=30000000-0000-4000-8000-000000000001";
const URL_B = "/matches/live?id=20000000-0000-4000-8000-000000000002&team=30000000-0000-4000-8000-000000000001";

describe("the last live match", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", memoryStorage());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is kept for the person who left it", () => {
    saveLastLiveMatch("user-1", URL_A);
    expect(readLastLiveMatch("user-1")).toBe(URL_A);
    expect(readLastLiveMatch("user-2")).toBeNull();
  });

  it("is kept with the static export's trailing slash", () => {
    const exportUrl = URL_A.replace("/live?", "/live/?");
    saveLastLiveMatch("user-1", exportUrl);
    expect(readLastLiveMatch("user-1")).toBe(exportUrl);
  });

  it("does not survive a sign-out", () => {
    saveLastLiveMatch("user-1", URL_A);
    clearCachedUser();
    expect(readLastLiveMatch("user-1")).toBeNull();
  });

  it.each(["/matches", "/matches/live/other?id=1", "//evil.example/matches/live", "https://evil.example/matches/live"])(
    "ignores a saved address that is not a live match: %s",
    (url) => {
      saveLastLiveMatch("user-1", url);
      expect(readLastLiveMatch("user-1")).toBeNull();
    }
  );

  it.each(["not json", "null", '"/matches/live?id=1"', JSON.stringify({ userId: "user-1" })])(
    "ignores an unreadable record: %s",
    (raw) => {
      localStorage.setItem(LAST_LIVE_MATCH_KEY, raw);
      expect(readLastLiveMatch("user-1")).toBeNull();
    }
  );

  it("is removed for one match without touching another one", () => {
    saveLastLiveMatch("user-1", URL_A);
    clearLastLiveMatch(URL_B);
    expect(readLastLiveMatch("user-1")).toBe(URL_A);
    clearLastLiveMatch(URL_A);
    expect(readLastLiveMatch("user-1")).toBeNull();
  });
});

describe("isMatchResumable", () => {
  it("is true while the match on this device is not finished", () => {
    expect(isMatchResumable({ status: "live" })).toBe(true);
    expect(isMatchResumable({ status: "upcoming" })).toBe(true);
  });

  it("is false for a finished match, or one this device doesn't have", () => {
    expect(isMatchResumable({ status: "completed" })).toBe(false);
    expect(isMatchResumable(null)).toBe(false);
  });
});
