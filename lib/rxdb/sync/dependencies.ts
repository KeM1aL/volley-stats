import type { RxCollection, WithDeleted } from "rxdb";
import { docsEqual } from "./conflict-handler";
import type { ParentRef, PendingChanges } from "./pending-changes";
import { toDocState } from "./replication-meta";
import type { GateDecision, MatchCollectionName, PushGate, RowFollower } from "./types";

/**
 * Foreign keys between match tables (spec, "Verification findings").
 * `score_points.player_stat_id` has no foreign key, so a point never waits for its stat.
 */
export const PARENT_FIELDS: Record<MatchCollectionName, ReadonlyArray<{ field: string; table: MatchCollectionName }>> = {
  matches: [],
  sets: [{ field: "match_id", table: "matches" }],
  player_stats: [
    { field: "match_id", table: "matches" },
    { field: "set_id", table: "sets" },
  ],
  score_points: [
    { field: "match_id", table: "matches" },
    { field: "set_id", table: "sets" },
  ],
  events: [
    { field: "match_id", table: "matches" },
    { field: "set_id", table: "sets" },
  ],
};

/** How long a row waits in the handler for a parent uploading through another replication. */
export const PARENT_WAIT_MS = 5000;

export function parentRefs(table: MatchCollectionName, doc: Record<string, unknown>): ParentRef[] {
  return PARENT_FIELDS[table]
    .map(({ field, table: parentTable }) => ({ table: parentTable, docId: doc[field] }))
    .filter((ref): ref is ParentRef => typeof ref.docId === "string" && ref.docId.length > 0);
}

/**
 * Whether the replication may push this match's rows now. Otherwise they wait, and it is asked again. The one gate every
 * row goes through before it leaves.
 */
export type ClaimCheck = (matchId: string) => Promise<boolean>;

export interface PushGateOptions {
  table: MatchCollectionName;
  matchId: string;
  pending: PendingChanges;
  claim: ClaimCheck;
  waitMs?: number;
}

export function createPushGate({ table, matchId, pending, claim, waitMs = PARENT_WAIT_MS }: PushGateOptions): PushGate {
  return {
    async check(doc: WithDeleted<any>): Promise<GateDecision> {
      if (!(await claim(matchId))) return { kind: "wait", reason: "claim" };

      const refs = parentRefs(table, doc);
      let status = await pending.parentStatus(refs);
      if (status.kind === "pending") {
        await pending.waitUntilSettled(status.refs, waitMs);
        status = await pending.parentStatus(refs);
        // It may have changed while the parents uploaded.
        if (!(await claim(matchId))) return { kind: "wait", reason: "claim" };
      }
      switch (status.kind) {
        case "none":
          return { kind: "send" };
        case "pending":
          return { kind: "wait", reason: "parents" };
        case "rejected":
          return {
            kind: "reject",
            error: { kind: "permanent", code: "parent_rejected", params: { table: status.ref.table } },
          };
      }
    },
  };
}

export interface RowFollowerOptions {
  table: MatchCollectionName;
  matchId: string;
  collection: RxCollection<any>;
  pending: PendingChanges;
  claim: ClaimCheck;
  /** Whether what `claim` answered still holds. */
  stillHolds: ClaimCheck;
  /** The match's replications were stopped: nothing of the batch they were sending goes any more. */
  isStopped: () => boolean;
}

/**
 * A row goes as long as it has an entry. Once a person gave it up, in this tab or another one, its entry is gone and
 * another version is stored. All of it is read from storage: a tab that slept hasn't heard of the other ones yet.
 */
export function createRowFollower({ table, matchId, collection, pending, claim, stillHolds, isStopped }: RowFollowerOptions): NonNullable<PushGate["follow"]> {
  return async (docs) => {
    const unsent = await pending.listedAmong(table, docs.map((doc) => doc.id));
    const look: RowFollower = async (doc) => {
      const holds = await stillHolds(matchId);
      const isUnsent = (await pending.listedAmong(table, [doc.id])).size > 0;
      const isRefused = isUnsent && (await pending.listedAmong(table, [doc.id], "rejected")).size > 0;
      const [stored] = isUnsent ? [] : await collection.storageInstance.findDocumentsById([doc.id], true);
      if (isStopped()) return "wait";
      // RxDB may offer it again (`offerAgain`): only a person's press, or another change, sends it, and marks it first.
      if (isRefused) return "given-up";
      if (isUnsent) return holds ? "send" : "wait";
      if (!stored || !docsEqual(toDocState(stored), doc)) return "given-up";
      // Without an entry from the start, it is a copy of the server's whose download was cut. With one until now, either it
      // was sent, or it is being given up: the entries go first.
      return unsent.has(doc.id) || !holds ? "wait" : "copy";
    };
    return async (doc) => {
      const first = await look(doc);
      // Asked again at once: the next try of the batch is some seconds away.
      return first === "wait" && !isStopped() && (await claim(matchId)) ? look(doc) : first;
    };
  };
}
