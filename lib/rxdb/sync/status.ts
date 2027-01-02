import type { PendingChange } from "./pending-changes";
import type { SetAsideEntry } from "./set-aside";
import type { TrackedMatchMap } from "./tracked-matches";

/** `set-aside`: nothing is left to send, but a score that was not kept is on this device only. `choice`: see `two-scores`. */
export type SyncBadgeState = "saved" | "set-aside" | "uploading" | "waiting" | "problem" | "choice" | "other-account";

export interface SyncReasonInfo {
  code: string;
  params: Record<string, string>;
}

/**
 * Translation keys (namespace "sync") that explain a reason. A code or table the messages don't know
 * (an older app showing a newer entry) falls back to `errors.unknown` / `tables.unknown`.
 */
export function reasonKeys(reason: SyncReasonInfo, has: (key: string) => boolean): { message: string; table: string } {
  const message = `errors.${reason.code}`;
  const table = reason.params.table ? `tables.${reason.params.table}` : "";
  return {
    message: has(message) ? message : "errors.unknown",
    table: table && has(table) ? table : "tables.unknown",
  };
}

export interface MatchSyncSummary {
  matchId: string;
  pending: number;
  rejected: number;
  otherAccount: boolean;
  /** Scored on two devices: nothing of it is sent until a person chooses. */
  choice: boolean;
  reasons: SyncReasonInfo[];
}

export interface SyncStatus {
  state: SyncBadgeState;
  pendingCount: number;
  rejectedCount: number;
  /** What deleting the local database would lose: unsent changes of any account, scores to choose or put aside. */
  onlyHereCount: number;
  matches: MatchSyncSummary[];
  /** The scores this user can save as files. */
  setAside: SetAsideEntry[];
}

export interface SyncStatusInput {
  entries: PendingChange[];
  tracked: TrackedMatchMap;
  setAside: SetAsideEntry[];
  /** null when signed out: everything on the device counts as the device's own. */
  userId: string | null;
  online: boolean;
}

/** The badge state (spec section 8). It never says that all is saved while something is on this device only. */
export function deriveSyncStatus({ entries, tracked, setAside, userId, online }: SyncStatusInput): SyncStatus {
  const summaries = new Map<string, MatchSyncSummary>();
  const summaryOf = (matchId: string): MatchSyncSummary => {
    let summary = summaries.get(matchId);
    if (!summary) {
      const owner = tracked[matchId]?.userId;
      const otherAccount = userId !== null && owner !== undefined && owner !== userId;
      const choice = !otherAccount && tracked[matchId]?.claim === "two-scores";
      summary = { matchId, pending: 0, rejected: 0, otherAccount, choice, reasons: [] };
      summaries.set(matchId, summary);
    }
    return summary;
  };

  // Even without an unsent change: only the person's choice ends it.
  for (const [matchId, { claim }] of Object.entries(tracked)) if (claim === "two-scores") summaryOf(matchId);
  for (const entry of entries) {
    const summary = summaryOf(entry.match_id);
    if (summary.otherAccount) continue;
    if (entry.status !== "rejected") {
      summary.pending += 1;
      continue;
    }
    summary.rejected += 1;
    const reason = { code: entry.error_code ?? "unknown", params: entry.error_params ?? {} };
    const known = summary.reasons.some(
      (existing) => existing.code === reason.code && JSON.stringify(existing.params) === JSON.stringify(reason.params)
    );
    if (!known) summary.reasons.push(reason);
  }

  const matches = [...summaries.values()];
  const sum = (count: "pending" | "rejected") => matches.reduce((total, match) => total + match[count], 0);
  const pendingCount = sum("pending");
  const rejectedCount = sum("rejected");
  const state = (): SyncBadgeState => {
    if (matches.some((match) => match.choice)) return "choice";
    if (rejectedCount > 0) return "problem";
    if (matches.some((match) => match.otherAccount)) return "other-account";
    if (pendingCount > 0) return online ? "uploading" : "waiting";
    return setAside.length > 0 ? "set-aside" : "saved";
  };
  const withEntries = new Set(entries.map((entry) => entry.match_id));
  return {
    state: state(),
    pendingCount,
    rejectedCount,
    onlyHereCount: entries.length + setAside.length + matches.filter((match) => !withEntries.has(match.matchId)).length,
    matches,
    setAside: setAside.filter((score) => score.user_id === userId),
  };
}
