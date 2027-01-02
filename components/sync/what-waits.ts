import type { SyncStatus } from "@/lib/rxdb/sync/status";

/** What signing out leaves waiting on this device; null when nothing of this account waits, so there is nothing to say. */
export function signOutWarning(status: SyncStatus | null): { unsent: number; toChoose: boolean } | null {
  const own = (status?.matches ?? []).filter((match) => !match.otherAccount);
  // A match to choose the score of isn't sent at the next sign-in either: the person chooses first.
  const toChoose = own.some((match) => match.choice);
  const unsent = own.reduce((total, { choice, pending, rejected }) => total + (choice ? 0 : pending + rejected), 0);
  return unsent > 0 || toChoose ? { unsent, toChoose } : null;
}

/**
 * Whether the local data must stay whatever its count of unsent rows says: a match scored on two devices may have rows
 * that count as sent and that the server hasn't, another account's too. Unknown (null) blocks as well.
 */
export const keepsLocalData = (status: SyncStatus | null): boolean =>
  !status || status.matches.some((match) => match.choice || match.otherAccount);
