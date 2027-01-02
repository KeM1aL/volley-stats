import type { Match } from "@/lib/types";
import { isSafeRedirectTarget, normalizePath } from "@/lib/routes";

// The live match the signed-in person left on this device, so it can be offered again after the app was
// closed. public/offline.html reads the same record.
export const LAST_LIVE_MATCH_KEY = "volleystats:last-live-match";

type LastLiveMatch = {
  userId: string;
  url: string;
};

const isLiveMatchUrl = (url: unknown): url is string =>
  typeof url === "string" && isSafeRedirectTarget(url) && normalizePath(url.split("?")[0]) === "/matches/live";

/** Whether the page on screen is the live page of this match. */
export function isLivePageOf(matchId: string, { pathname, search }: Pick<Location, "pathname" | "search"> = window.location): boolean {
  return normalizePath(pathname) === "/matches/live" && new URLSearchParams(search).get("id") === matchId;
}

function readRecord(): LastLiveMatch | null {
  try {
    return JSON.parse(localStorage.getItem(LAST_LIVE_MATCH_KEY) ?? "null");
  } catch {
    return null;
  }
}

export function saveLastLiveMatch(userId: string, url: string): void {
  try {
    const record: LastLiveMatch = { userId, url };
    localStorage.setItem(LAST_LIVE_MATCH_KEY, JSON.stringify(record));
  } catch (error) {
    // Storage full or unavailable (private mode): the match just won't be offered.
    console.warn("Could not save the live match URL:", error);
  }
}

/** The address of the live match this person left, null when there is none. */
export function readLastLiveMatch(userId: string): string | null {
  const record = readRecord();
  return record?.userId === userId && isLiveMatchUrl(record.url) ? record.url : null;
}

/** Forgets the match left; with `url`, only if it is that one. */
export function clearLastLiveMatch(url?: string): void {
  if (url && readRecord()?.url !== url) return;
  try {
    localStorage.removeItem(LAST_LIVE_MATCH_KEY);
  } catch {
    // Storage unavailable: nothing was saved.
  }
}

/** Whether the match, as this device has it (null: it doesn't), can still be scored. */
export function isMatchResumable(match: Pick<Match, "status"> | null): boolean {
  return !!match && match.status !== "completed";
}
