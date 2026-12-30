import { isAuthRetryableFetchError, type AuthError, type Session } from "@supabase/supabase-js";
import type { User } from "@/lib/types";
import { clearLastLiveMatch } from "@/lib/matches/last-live-match";

// The signed-in user (profile + memberships) saved on this device so the app
// can start offline. Written after every successful profile load, read only
// when the server can't be reached or stays silent, removed on sign-out and
// when the server refuses the session.
const CACHE_KEY = "volleystats:cached-user";

type CachedUser = {
  userId: string;
  savedAt: string;
  user: User;
};

export function saveCachedUser(user: User): void {
  try {
    const entry: CachedUser = { userId: user.id, savedAt: new Date().toISOString(), user };
    localStorage.setItem(CACHE_KEY, JSON.stringify(entry));
  } catch (error) {
    // Storage full or unavailable (private mode): offline start just won't be possible.
    console.warn("Could not save the user for offline use:", error);
  }
}

/** The saved user; with `userId` (the current session's user), only if it belongs to them. */
export function loadCachedUser(userId?: string): User | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const entry = JSON.parse(raw) as CachedUser;
    return entry.userId === (userId ?? entry.userId) && entry.user?.id === entry.userId ? entry.user : null;
  } catch {
    return null;
  }
}

/** Nobody is signed in on this device any more: no profile to start with, no match to offer again. */
export function clearCachedUser(): void {
  clearLastLiveMatch();
  try {
    localStorage.removeItem(CACHE_KEY);
  } catch {
    // Storage unavailable: nothing was saved.
  }
}

/** True when a failed request looks like "no network" rather than a server error. */
export function isNetworkFailure(error: unknown): boolean {
  if (typeof navigator !== "undefined" && !navigator.onLine) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /failed to fetch|networkerror|network request failed|load failed/i.test(message);
}

/**
 * What `auth.getSession()` says about this device. `unreachable`: a session is stored here but its token expired
 * and the server couldn't be asked for a new one, so the person is still signed in. auth-js reports it with the
 * same null session as `signed-out` (nothing stored, or the server refused it).
 */
export function whyNoSession({
  session,
  error,
}: {
  session: Session | null;
  error: AuthError | null;
}): "session" | "unreachable" | "signed-out" {
  if (session) return "session";
  return isAuthRetryableFetchError(error) ? "unreachable" : "signed-out";
}
