import type { SupabaseClient } from "@supabase/supabase-js";
import type { RxReplicationState } from "rxdb/plugins/replication";
import { exhaustMap, filter, from, merge, Subject, type Subscription } from "rxjs";
import type { LocalDatabase } from "../collections";
import { createPushGate, createRowFollower, type ClaimCheck } from "./dependencies";
import { matchIdOf, type PendingChanges } from "./pending-changes";
import { replicateSupabase } from "./replication";
import { offerAgain, readNotedStates } from "./replication-meta";
import { MATCH_COLLECTIONS, type MatchCollectionName, type PushReporter, type SupabaseCheckpoint } from "./types";

export interface MatchSyncDeps {
  db: LocalDatabase;
  client: SupabaseClient<any>;
  pending: PendingChanges;
  deviceId: string;
  userId: string;
  claim: ClaimCheck;
  /** Whether what `claim` answered still holds, by what is stored on the device: another tab may have changed it. */
  stillHolds: ClaimCheck;
  /** Called with rows of the server before they enter the match on this device; throws while they must not. */
  pullGate(matchId: string, table: MatchCollectionName, rows: Record<string, any>[]): Promise<void>;
  onOtherScorer(matchId: string): Promise<void>;
  onUnreachable(matchId: string): Promise<void>;
  onSynced(matchId: string): Promise<void>;
  waitForLeadership: boolean;
  retryTime: number;
}

export const matchReplicationIdentifier = (table: MatchCollectionName, matchId: string): string =>
  `sync2_${table}_match_${matchId}`;

const versionOf = (table: MatchCollectionName, doc: { id: string; updated_at?: string }): string => `${table} ${doc.id} ${doc.updated_at}`;

/** The five replications of one match (pull its rows, push this device's changes to them). */
export class MatchSync {
  private readonly states = new Map<MatchCollectionName, RxReplicationState<any, SupabaseCheckpoint>>();
  private subscriptions: Subscription[] = [];
  /** Per table: the settle check scheduled for when a kept pending entry passes its grace. */
  private readonly settleTimers = new Map<MatchCollectionName, ReturnType<typeof setTimeout>>();
  private cancelled = false;
  /** The versions refused, or given up, in a batch still going out: RxDB says of every row of a batch that it was sent. */
  private readonly notSent = new Set<string>();

  constructor(
    readonly matchId: string,
    private readonly deps: MatchSyncDeps
  ) {}

  start(): void {
    for (const table of MATCH_COLLECTIONS) {
      const field = table === "matches" ? "id" : "match_id";
      const replicationIdentifier = matchReplicationIdentifier(table, this.matchId);
      const state = replicateSupabase({
        replicationIdentifier,
        collection: this.deps.db[table] as any,
        client: this.deps.client,
        tableName: table,
        deviceId: this.deps.deviceId,
        userId: this.deps.userId,
        live: true,
        retryTime: this.deps.retryTime,
        waitForLeadership: this.deps.waitForLeadership,
        beforeStart: async () => {
          const unsent = (await this.deps.pending.ofMatch(this.matchId)).filter((entry) => entry.table_name === table && entry.status === "pending");
          await offerAgain(this.deps.db, this.deps.db[table] as any, replicationIdentifier, unsent.map((entry) => entry.doc_id));
        },
        pull: {
          queryBuilder: (query) => query.eq(field, this.matchId),
          gate: (rows) => this.deps.pullGate(this.matchId, table, rows),
          refused: (ids) => this.deps.pending.listedAmong(table, ids, "rejected"),
        },
        push: {
          // Each match's replication only pushes that match's rows.
          modifier: (doc) => (matchIdOf(table, doc) === this.matchId ? doc : null),
          gate: {
            ...createPushGate({ table, matchId: this.matchId, pending: this.deps.pending, claim: this.deps.claim }),
            follow: createRowFollower({
              table,
              matchId: this.matchId,
              collection: this.deps.db[table] as any,
              pending: this.deps.pending,
              claim: this.deps.claim,
              stillHolds: this.deps.stillHolds,
              isStopped: () => this.cancelled,
            }),
          },
          reporter: this.reporter(table),
        },
      });
      this.states.set(table, state);
      const settleAgain = new Subject<void>();
      this.subscriptions.push(
        state.sent$.subscribe((doc) => {
          if (this.notSent.delete(versionOf(table, doc as any))) return;
          this.deps.pending.onSent(table, doc as any).catch((error) => this.warn(table, "could not clear the pending entry", error));
        }),
        // Idle, or a kept entry's grace just ended (no replication activity may follow to trigger a check).
        merge(state.active$.pipe(filter((active) => !active)), settleAgain)
          .pipe(
            // Not switchMap: the promise below cannot be cancelled, so ignore idle signals while a check is running.
            exhaustMap(() => {
              // Keep the error inside the inner stream so the outer subscription survives.
              return from(
                this.checkSettled(table, state, settleAgain).catch((error) =>
                  this.warn(table, "settle check failed", error)
                )
              );
            })
          )
          .subscribe(),
        state.error$.subscribe((error) => console.debug(`[sync] ${table} ${this.matchId}:`, error))
      );
    }
    void Promise.all([...this.states.values()].map((state) => state.awaitInitialReplication())).then(
      () => this.deps.onSynced(this.matchId).catch((error) => this.warn("match", "onSynced failed", error)),
      () => undefined
    );
  }

  /** Clears the entries of the rows a table's replication has uploaded, once it is in sync. */
  private async checkSettled(
    table: MatchCollectionName,
    state: RxReplicationState<any, SupabaseCheckpoint>,
    settleAgain: Subject<void>
  ): Promise<void> {
    if (!(await this.isInSync(state))) return;
    const noted = (ids: string[]) => readNotedStates(state.metaInstance!, ids);
    const graceEndsInMs = await this.deps.pending.clearSettled(this.deps.db, this.matchId, table, noted);
    this.scheduleSettleCheck(table, graceEndsInMs, settleAgain);
  }

  /**
   * False when the replication stopped, or started to: RxDB then ends a push that failed as if it had passed, so being
   * "in sync" says nothing any more about what the server has.
   */
  private async isInSync(state: RxReplicationState<any, SupabaseCheckpoint>): Promise<boolean> {
    await state.awaitInSync();
    return !this.cancelled && !state.internalReplicationState?.events.canceled.getValue();
  }

  reSync(): void {
    for (const state of this.states.values()) state.reSync();
  }

  /** Resolves false when the replications were stopped meanwhile. */
  async awaitInSync(): Promise<boolean> {
    return (await Promise.all([...this.states.values()].map((state) => this.isInSync(state)))).every(Boolean);
  }

  async cancel(): Promise<void> {
    this.cancelled = true;
    this.subscriptions.forEach((subscription) => subscription.unsubscribe());
    this.subscriptions = [];
    this.settleTimers.forEach((timer) => clearTimeout(timer));
    this.settleTimers.clear();
    const states = [...this.states.values()];
    this.states.clear();
    await Promise.all(states.map((state) => state.cancel()));
  }

  /** Checks the table again once a kept pending entry passes its grace (null: nothing kept). */
  private scheduleSettleCheck(table: MatchCollectionName, inMs: number | null, settleAgain: Subject<void>): void {
    clearTimeout(this.settleTimers.get(table));
    this.settleTimers.delete(table);
    if (inMs === null || this.subscriptions.length === 0) return;
    this.settleTimers.set(
      table,
      setTimeout(() => {
        this.settleTimers.delete(table);
        settleAgain.next();
      }, inMs + 1)
    );
  }

  private warn(scope: string, message: string, error: unknown): void {
    console.warn(`[sync] ${scope} ${this.matchId}: ${message}`, error);
  }

  private reporter(table: MatchCollectionName): PushReporter {
    const { pending, onOtherScorer, onUnreachable } = this.deps;
    return {
      rejected: (doc, error, opts) => pending.reject(table, doc, error, opts),
      notSent: (doc) => void this.notSent.add(versionOf(table, doc as any)),
      otherScorer: () => onOtherScorer(this.matchId),
      unreachable: () => onUnreachable(this.matchId),
      temporaryFailure: (doc) => pending.recordAttempt(table, doc),
      neverUploaded: (docId) => pending.isNeverUploaded(table, docId),
      createdHere: async (docId) => {
        const entry = await pending.get(table, docId);
        return !!entry && (entry.is_insert || entry.never_uploaded);
      },
    };
  }
}
