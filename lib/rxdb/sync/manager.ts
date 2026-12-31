import type { SupabaseClient } from "@supabase/supabase-js";
import { BehaviorSubject, combineLatest, distinctUntilChanged, filter, firstValueFrom, map, merge, of, Subject, timeout, type Observable, type Subscription } from "rxjs";
import type { RxCollection } from "rxdb";
import type { MatchState } from "@/lib/commands/command";
import { readScoreState, showsStoredScore } from "@/lib/matches/live-score-state";
import type { User } from "@/lib/types";
import type { LocalDatabase } from "../collections";
import type { ClaimFollowUp } from "./claim-flow";
import type { ClaimCheck } from "./dependencies";
import { sendLooseEvents } from "./loose-events";
import { goesFurther, type Completeness } from "./match-record";
import { MatchSync, type MatchSyncDeps } from "./match-sync";
import type { PendingChanges, PendingStatus } from "./pending-changes";
import type { SyncPlatform } from "./platform/types";
import { ReferenceSync } from "./reference-sync";
import { claimMatchScorer, getMatchScorer, isClaimForbidden, type ClaimResult, type ScorerInfo } from "./scorer-claim";
import { hasMoreThan, replaceMatchRecord, ReplaceError } from "./replace-record";
import {
  changesToServerRecord,
  compareRecords,
  mergeMatchRow,
  mergesServerMatch,
  readLocalRecord,
  readServerRecord,
  recordUploaded,
  replacesPoints,
  takeServerRecord,
  type LocalRecord,
  type ServerRecord,
} from "./settlement";
import { SyncStates } from "./sync-state";
import { isoToMicros } from "./timestamps";
import { applyDiscardPlan, discardSupersededChanges, planRejectedDiscard, type DiscardPlan } from "./discard-changes";
import {
  countsTowardsAttemptLimit,
  DiscardBlockedError,
  MAX_RECORD_ATTEMPTS,
  WriteRefusedError,
  type ClassifiedError,
} from "./errors";
import {
  mayTakeOverByItself,
  mayWriteMatch,
  TRACKED_MATCH_TTL_MS,
  TrackedMatches,
  type ClaimState,
  type TrackedMatch,
  type TrackedMatchMap,
} from "./tracked-matches";
import type { ReferenceCollectionName, SyncUser } from "./types";
import { runSyncUpgrade } from "./upgrade";

/** How long the live page waits for a match's first pull. */
export const SYNC_TIMEOUT_MS = 30_000;
const DEFAULT_RETRY_MS = 5_000;
/** How long aligning a lost match with the server may take before pruning it is left for the next start. */
export const PRUNE_ALIGN_TIMEOUT_MS = 10_000;
/** How long discarding refused changes waits for this tab to lead (another tab replicates meanwhile). */
export const DISCARD_LEADERSHIP_TIMEOUT_MS = 5_000;
/**
 * How many times in a row the match is read before leaving it for later: twice when this device's record replaces the
 * other one, more when the match changes between the reading and the replacement, or a late row comes in.
 */
const SETTLE_READS = 5;
/** A record the server refused goes again once something was recorded since, this long after the refusal at the soonest. */
export const REFUSED_RECORD_RETRY_MS = 5 * 60_000;
/** How long discarding refused changes may wait for the server's version of the rows. */
export const DISCARD_TIMEOUT_MS = 15_000;

export interface SyncManagerOptions {
  db: LocalDatabase;
  client: SupabaseClient<any>;
  platform: SyncPlatform;
  pending: PendingChanges;
  /** Only the leader tab replicates (default true; tests use false). */
  waitForLeadership?: boolean;
  retryTime?: number;
  /** Bound of the server work that prunes a lost match (default PRUNE_ALIGN_TIMEOUT_MS). */
  pruneAlignTimeoutMs?: number;
  /** Bound of the server reads of discardRejected (default DISCARD_TIMEOUT_MS). */
  discardTimeoutMs?: number;
  /** How long discardRejected waits for this tab to lead (default DISCARD_LEADERSHIP_TIMEOUT_MS). */
  discardLeadershipTimeoutMs?: number;
}

/** A match was settled on this device: one of two records was chosen, or the only one was brought up to date. */
export interface Settlement {
  matchId: string;
  /** Which of two records was kept; null when there was nothing to choose. */
  kept: "here" | "server" | null;
  /** The match stored here changed: a screen showing it must be built again before scoring. */
  rewritten: boolean;
}

export function toSyncUser(user: User): SyncUser {
  return {
    id: user.id,
    teamIds: (user.teamMembers ?? []).map((member) => member.team_id),
    clubIds: (user.clubMembers ?? []).map((member) => member.club_id),
  };
}

/**
 * This device's record goes further than the server's, but it took scoring over that one often enough: the person
 * decides. Nothing changed on this device, which can go on recording.
 */
class PersonDecidesError extends Error {
  constructor(readonly holder: ScorerInfo) {
    super("taking scoring is left to the person");
    this.name = "PersonDecidesError";
  }
}

function sameIds(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const sorted = [...b].sort();
  return [...a].sort().every((value, index) => value === sorted[index]);
}

/** The work running for a match, started unless it already runs: several callers share one. */
function shared<T>(running: Map<string, Promise<T>>, matchId: string, start: () => Promise<T>): Promise<T> {
  let work = running.get(matchId);
  if (!work) {
    work = start().finally(() => running.delete(matchId));
    running.set(matchId, work);
  }
  return work;
}

export function sameSyncUser(a: SyncUser | null, b: SyncUser | null): boolean {
  if (!a || !b) return a === b;
  return a.id === b.id && sameIds(a.teamIds, b.teamIds) && sameIds(a.clubIds, b.clubIds);
}

/**
 * Decides what this device replicates (spec section 2): reference tables for
 * the signed-in user, and every tracked match from app start, on any screen.
 */
export class SyncManager {
  readonly tracked: TrackedMatches;
  readonly syncStates: SyncStates;
  readonly pendingChanges: PendingChanges;
  private user: SyncUser | null = null;
  /** Mirrors `user`, so a screen that asks for a match before sign-in completes can wait for it. */
  private readonly user$ = new BehaviorSubject<SyncUser | null>(null);
  private readonly reference: ReferenceSync;
  private readonly matches = new Map<string, MatchSync>();
  private trackedSubscription: Subscription | null = null;
  private readonly platformSubscriptions: Subscription[];
  private queue: Promise<unknown> = Promise.resolve();
  private recording: Promise<unknown> = Promise.resolve();
  /** Emits after a match was settled, whatever asked for it (a screen, or the sync by itself). */
  readonly settled$ = new Subject<Settlement>();
  private readonly settling = new Map<string, Promise<ClaimResult>>();
  private readonly askingHolder = new Map<string, Promise<ScorerInfo>>();
  private readonly settlingClaimed = new Map<string, Promise<void>>();
  /** Emits when this device's record is about to replace another one: from then on it can be written again. */
  private readonly replacing$ = new Subject<string>();
  /** Per match left to the person: the server's state it was decided on, not to read the whole of it at each retry. */
  private readonly leftToPerson = new Map<string, string>();
  /** Per match, how many times its whole record was refused or failed in a way no lost connection explains, and when last. */
  private readonly refusals = new Map<string, { times: number; at: number }>();
  /** Lost matches being aligned with the server for pruning (outside the lifecycle queue). */
  private readonly pruning = new Map<string, { cancel: () => void }>();
  private readonly deviceId: Promise<string>;
  /** Set by destroy(): nothing starts afterwards, and a pending syncMatch resolves false. */
  private readonly destroyed$ = new BehaviorSubject(false);

  constructor(private readonly options: SyncManagerOptions) {
    this.tracked = new TrackedMatches(options.db);
    this.syncStates = new SyncStates(options.db);
    this.pendingChanges = options.pending;
    options.pending.mayWrite = async (matchId) => mayWriteMatch(await this.tracked.entry(matchId));
    this.reference = new ReferenceSync({
      db: options.db,
      client: options.client,
      waitForLeadership: options.waitForLeadership ?? true,
      retryTime: options.retryTime ?? DEFAULT_RETRY_MS,
    });
    this.deviceId = options.platform.getDeviceId();
    // Never paused: RxDB's own retry waits for the connection. Coming back only re-syncs.
    this.platformSubscriptions = [
      options.platform.connectivity$
        .pipe(
          distinctUntilChanged(),
          filter((online) => online)
        )
        .subscribe(() => this.resume()),
      options.platform.foreground$.subscribe(() => this.resume()),
    ];
  }

  get userId(): string | null {
    return this.user?.id ?? null;
  }

  /** Whether the match's replications run (true until their cancellation has finished). */
  isTracking(matchId: string): boolean {
    return this.matches.has(matchId);
  }

  private get destroyed(): boolean {
    return this.destroyed$.value;
  }

  private get whenDestroyed$(): Observable<boolean> {
    return this.destroyed$.pipe(filter(Boolean));
  }

  /** A refreshed profile for the same user (same memberships) changes nothing. */
  setUser(user: SyncUser | null): Promise<void> {
    if (this.destroyed) return Promise.resolve();
    return this.enqueue(async () => {
      if (this.destroyed) return;
      if (sameSyncUser(user, this.user)) {
        this.assignUser(user);
        return;
      }
      if (user && this.user && user.id === this.user.id) {
        this.assignUser(user);
        await this.reference.start(user);
        return;
      }
      await this.stopAll();
      this.assignUser(user);
      if (user) await this.startAll(user);
    });
  }

  /**
   * Tracks the match on this device and waits for its first pull. Resolves
   * true at once if the match was already synced here, false after `timeoutMs`
   * or once the manager is destroyed.
   */
  async syncMatch(matchId: string, timeoutMs: number = SYNC_TIMEOUT_MS): Promise<boolean> {
    if (this.destroyed) return false;
    const user = await this.whenSignedIn(timeoutMs);
    if (!user || this.destroyed) return false;
    const alreadySynced = (await this.syncStates.get(matchId))?.status === "synced";
    if (this.destroyed) return false;
    // Another account's unsent changes to it: that account keeps it (the badge shows them).
    if (!(await this.trackFor(matchId, user.id))) return alreadySynced;
    // Re-checked atomically: a first pull that completed meanwhile is not turned back into "syncing".
    const synced = await this.syncStates.markSyncing(matchId);
    await this.enqueue(async () => this.reconcile(await this.tracked.get()));
    if (this.destroyed) return false;
    if (synced) {
      this.matches.get(matchId)?.reSync();
      return true;
    }
    return this.syncStates.waitForSynced(matchId, timeoutMs, this.whenDestroyed$);
  }

  /** The signed-in person, waited for `timeoutMs` at most (the profile may still be loading); null without one. */
  private async whenSignedIn(timeoutMs: number): Promise<SyncUser | null> {
    if (this.user) return this.user;
    return firstValueFrom(
      this.user$.pipe(
        filter((candidate): candidate is SyncUser => candidate !== null),
        timeout({ first: timeoutMs, with: () => of(null) })
      ),
      // user$ completes on destroy.
      { defaultValue: null }
    );
  }

  /**
   * This device's right to score the match for the person who opens it. Tracks the match for them first: otherwise the
   * claim read may be another account's, or one about to be dropped for not having been opened for long.
   */
  async claimOf(matchId: string, timeoutMs: number = SYNC_TIMEOUT_MS): Promise<ClaimState | null> {
    const user = await this.whenSignedIn(timeoutMs);
    if (!user) return null;
    await this.trackFor(matchId, user.id);
    return (await this.tracked.entry(matchId))?.claim ?? null;
  }

  /**
   * Records an action computed from the match as `displayed`. The one way for a screen to write match data: throws
   * WriteRefusedError, having written nothing, when this device may not score the match or when the screen is behind
   * the match stored here. Losing scoring, or replacing the match by another record, waits for the action to be
   * written, so it is always whole.
   */
  record<T>(matchId: string, displayed: MatchState, write: () => Promise<T>): Promise<T> {
    return this.exclusively(async () => {
      if (!mayWriteMatch(await this.tracked.entry(matchId))) throw new WriteRefusedError("scoring-moved");
      const stored = await readScoreState(this.options.db, matchId);
      if (!stored || !showsStoredScore(displayed, stored)) throw new WriteRefusedError("screen-behind");
      return write();
    });
  }

  retryRejected(matchId?: string): Promise<number> {
    return this.pendingChanges.retryRejected(this.options.db, matchId);
  }

  /**
   * Discards this device's rejected changes (the server refused them, so they never upload), all
   * matches or one: each row becomes the server's version, or a local tombstone that is never pushed
   * (discard-changes.ts). Pending changes are untouched, and so is a refused row edited
   * while this runs (its entry is pending again).
   *
   * The affected matches' replications are stopped, the server's version of every refused row is read
   * (bounded by `discardTimeoutMs`), then the rows are written, and the replications restart, whatever
   * happened. Runs in the leader tab only, where the replications run: another tab would push the rows
   * while they are being aligned.
   *
   * Returns how many changes were discarded. Throws DiscardBlockedError ("other-tab": this tab doesn't
   * lead within `discardLeadershipTimeoutMs`; "timeout": the server read took too long) or the server's
   * error; in those cases nothing was changed.
   */
  async discardRejected(matchId?: string): Promise<number> {
    await this.waitToLead(this.options.discardLeadershipTimeoutMs ?? DISCARD_LEADERSHIP_TIMEOUT_MS);
    const deviceId = await this.deviceId;
    const { db, client } = this.options;
    return this.enqueue(async () => {
      const entries = await this.pendingChanges.list({ matchId, statuses: ["rejected"] });
      const matchIds = [...new Set(entries.map((entry) => entry.match_id))];
      // The queue must not wait for the server for long: syncMatch, setUser and destroy queue behind it.
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.options.discardTimeoutMs ?? DISCARD_TIMEOUT_MS);
      try {
        for (const id of matchIds) await this.stopMatch(id);
        const plans: DiscardPlan[] = [];
        try {
          for (const id of matchIds) {
            plans.push(
              await planRejectedDiscard({ db, client, pending: this.pendingChanges, deviceId, matchId: id }, controller.signal)
            );
          }
        } catch (error) {
          if (controller.signal.aborted) throw new DiscardBlockedError("timeout");
          throw error;
        }
        if (controller.signal.aborted) throw new DiscardBlockedError("timeout");
        clearTimeout(timer);
        // Local only from here: every server read succeeded.
        let discarded = 0;
        for (const plan of plans) discarded += await applyDiscardPlan(db, this.pendingChanges, plan);
        return discarded;
      } finally {
        clearTimeout(timer);
        await this.reconcile(await this.tracked.get());
      }
    });
  }

  /** Resolves once this tab leads (at once when leadership isn't used); throws DiscardBlockedError("other-tab") after `timeoutMs`. */
  private async waitToLead(timeoutMs: number): Promise<void> {
    const { db } = this.options;
    if (this.options.waitForLeadership === false || db.isLeader()) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new DiscardBlockedError("other-tab")), timeoutMs);
    });
    try {
      await Promise.race([db.waitForLeadership(), timedOut]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Asks for scoring, never taking it from another device (spec section 7). Once claimed, the match on this device was
   * read from the server and settled, unless scoring was already held. Throws ScorerRpcError when the server can't be
   * reached or refuses, and the read's error; the claim here then stays as it was.
   */
  async claimMatch(matchId: string): Promise<ClaimResult> {
    const user = this.user;
    const trackedBefore = (await this.tracked.entry(matchId)) !== null;
    // False: the claim state belongs to the account the match is tracked for.
    const tracked = user ? await this.trackFor(matchId, user.id) : true;
    const claim = tracked ? (await this.tracked.entry(matchId))?.claim : null;
    if (claim === "pending-force" || claim === "settling") {
      try {
        return await this.settle(matchId);
      } catch (error) {
        if (error instanceof PersonDecidesError) return { claimed: false, holder: error.holder, personDecides: true };
        throw error;
      }
    }
    let result: ClaimResult;
    try {
      result = await this.requestClaim(matchId, false);
    } catch (error) {
      // Refused (no right to score it, or no such match): a match tracked only for this claim isn't replicated.
      if (!trackedBefore && isClaimForbidden(error)) await this.tracked.remove(matchId);
      throw error;
    }
    if (!tracked) return result;
    if (!result.claimed) {
      if (claim === "held") await this.markLost(matchId, result.holder, claim);
    } else if (claim !== "held") {
      await this.settleClaimed(matchId, claim === "lost", result.holder);
    }
    return result;
  }

  /**
   * The person takes scoring over, or back: forces the claim, then settles the match. "reload": this device may score,
   * the match here is the one to show; its record may still be uploading over the other one. "refresh-failed": scoring
   * is this device's but the server's record couldn't be read, so nothing can be scored yet; calling this again, or
   * the next resume, finishes it. Throws ScorerRpcError when the claim itself fails.
   */
  async takeScoring(matchId: string): Promise<ClaimFollowUp> {
    if (this.user && !(await this.trackFor(matchId, this.user.id))) return "not-claimed";
    // Unsent without a claim: left by an older version of the app. Held back from here on, as after a takeover.
    if ((await this.pendingChanges.count({ matchId })) > 0) await this.markLost(matchId, null, null);
    await this.sendLooseEvents(matchId);
    // A new claim would hide that nobody recorded anything since this device started an upload.
    const holder = await this.askHolder(matchId);
    if (holder.deviceId !== (await this.deviceId) && !(await this.requestClaim(matchId, true)).claimed) return "not-claimed";
    const settled = this.settleClaimed(matchId, true);
    let watching: Subscription | undefined;
    const uploading = new Promise<void>((resolve) => {
      watching = this.replacing$.pipe(filter((id) => id === matchId)).subscribe(() => resolve());
    });
    settled.catch((error) => console.warn(`[sync] match ${matchId}: settling it after taking scoring failed`, error));
    try {
      await Promise.race([settled, uploading]);
      return "reload";
    } catch {
      return mayWriteMatch(await this.tracked.entry(matchId)) ? "reload" : "refresh-failed";
    } finally {
      watching?.unsubscribe();
    }
  }

  private async requestClaim(matchId: string, force: boolean): Promise<ClaimResult> {
    return claimMatchScorer(this.options.client, {
      matchId,
      deviceId: await this.deviceId,
      label: this.options.platform.getDeviceLabel(),
      force,
    });
  }

  /**
   * A match recorded without the server, or whose settlement was interrupted: compares it with the server's record,
   * then gets scoring if this device's is kept. Throws when that can't be decided or finished yet, or when the server
   * refuses.
   */
  private settle(matchId: string): Promise<ClaimResult> {
    return shared(this.settling, matchId, async () => {
      if (await this.waitsForRetry(matchId)) throw new Error("the server refused this device's record: it waits for a retry");
      const holder = await this.askHolder(matchId);
      await this.sendLooseEvents(matchId);
      const deviceId = await this.deviceId;
      if (holder.deviceId === deviceId) {
        await this.settleClaimed(matchId, false, holder);
        return { claimed: true, holder };
      }
      // Compared before asking for scoring: a device that gives way must not disturb the one scoring.
      const over = holder.deviceId === null ? null : await this.recordToTakeOver(matchId, holder);
      if (over === "none") return { claimed: false, holder };
      let result: ClaimResult;
      // Before it is sent: the server may name this device without its answer ever coming.
      if (over) await this.tracked.takingOver(matchId, over, holder.claimedAt);
      try {
        result = await this.requestClaim(matchId, over !== null);
      } catch (error) {
        // This person may no longer score the match: it stays with the other device.
        if (over && isClaimForbidden(error)) await this.markLost(matchId, holder, "pending-force");
        throw error;
      }
      if (!result.claimed) throw new Error("another device got scoring first");
      await this.settleClaimed(matchId, over !== null, result.holder);
      return result;
    });
  }

  /**
   * Settles a match its replications are held back for. "later": they ask again at each of their retries. "refused":
   * the server has no match this person may score, so nothing can be replaced there. The rows go on, and each one is
   * refused with its reason.
   */
  private async trySettling(matchId: string): Promise<"settled" | "later" | "refused"> {
    try {
      await this.settle(matchId);
      return "settled";
    } catch (error) {
      if (isClaimForbidden(error) && (await this.tracked.entry(matchId))?.claim !== "lost") return "refused";
      console.debug(`[sync] match ${matchId}: not settled yet`, error);
      return "later";
    }
  }

  /**
   * How far the record of the device now scoring goes, when this device's goes further and may replace it. "none": this
   * device gave way, and the match here is the server's. Throws when the person has to decide.
   */
  private async recordToTakeOver(matchId: string, holder: ScorerInfo): Promise<Completeness | "none"> {
    const state = [holder.deviceId, holder.claimedAt, holder.lastActivityAt].join(" ");
    if (this.leftToPerson.get(matchId) === state) throw new PersonDecidesError(holder);
    this.leftToPerson.delete(matchId);
    const server = await this.readServerRecord(matchId, holder);
    if (server.holder.deviceId !== holder.deviceId) throw new Error("scoring moved while the match was read");
    if ((await this.applySettlement(matchId, server, { lostTo: server.holder })) !== "here") return "none";
    const { server: over } = await this.compare(matchId, server);
    const entry = await this.tracked.entry(matchId);
    if (entry && mayTakeOverByItself(entry, over, holder.claimedAt)) return over;
    this.leftToPerson.set(matchId, state);
    await this.tracked.leftToPerson(matchId, server.holder);
    throw new PersonDecidesError(server.holder);
  }

  /**
   * The server names this device: keeps one of the two records, whole on the server and here, and only then holds
   * scoring. `takenFrom`: scoring was another device's. `asked`: the server's last word on who scores.
   *
   * This device's record replaces another one in one request that passes whole or not at all (replace-record.ts), then
   * the server is read again. Whatever stops this, the match here is untouched and can be scored, and the next attempt
   * compares again.
   */
  private settleClaimed(matchId: string, takenFrom: boolean, asked?: ScorerInfo): Promise<void> {
    return shared(this.settlingClaimed, matchId, async () => {
      if ((await this.tracked.entry(matchId))?.claim === "held") return;
      // A pruning of the same match stops before its next table.
      this.pruning.get(matchId)?.cancel();
      const deviceId = await this.deviceId;
      let contested = takenFrom;
      /** What the server took, and the claim it took it under. */
      let sent: { local: LocalRecord; claimedAt: string | null } | null = null;
      for (let read = 0; read < SETTLE_READS; read++) {
        const server = await this.readServerRecord(matchId, read === 0 ? asked : undefined);
        if (server.holder.deviceId !== deviceId) throw new Error("another device took scoring");
        const entry = await this.tracked.entry(matchId);
        if (this.destroyed || !entry || entry.claim === "held") return;
        // Scored by this device all along since: a row it didn't send is the end of what the other one had sent, and goes.
        // Otherwise it is the work of a device that scored in between, and the two records are compared again.
        const stillOurs = sent !== null && sent.claimedAt === server.holder.claimedAt;
        if (!sent || !stillOurs) {
          sent = null;
          const local = await this.readLocalRecord(matchId);
          const { changedElsewhere, here, ...compared } = await compareRecords(this.options.db, matchId, server, local);
          const { replacing } = entry;
          const stillChosen = replacing?.claimedAt === server.holder.claimedAt && goesFurther(here, replacing.over);
          const keepsHere = stillChosen || compared.keepsHere;
          const whole =
            stillChosen || changedElsewhere || local.entries.some((change) => change.status === "superseded");
          contested ||= changedElsewhere || !!replacing;
          if (!keepsHere || !whole) {
            const kept = await this.applySettlement(matchId, server, { contested });
            if (kept && kept !== (keepsHere ? "here" : "server")) throw new Error("the match changed here meanwhile");
            return;
          }
          await this.exclusively(async () => {
            await this.pendingChanges.reviveMatch(matchId);
            if (!stillChosen) await this.tracked.replaceRecord(matchId, { claimedAt: server.holder.claimedAt, over: compared.server });
          });
          this.replacing$.next(matchId);
          sent = await this.sendRecord(matchId, server, local);
        } else if (hasMoreThan(server.rows, sent.local.rows)) {
          sent = await this.sendRecord(matchId, server, sent.local);
        } else {
          return this.holdUploaded(matchId, server, sent.local, contested);
        }
      }
      // Not a connection's fault, so it is counted: it must end with a message.
      await this.recordRefusal(matchId, { kind: "temporary", code: "unknown" });
      throw new Error("the match keeps changing on the server");
    });
  }

  /** Whether the replications run in this tab. */
  private get leads(): boolean {
    return this.options.waitForLeadership === false || this.options.db.isLeader();
  }

  /** Null when the match changed since it was read. A refusal for good leaves the record here, with the reason. */
  private async sendRecord(
    matchId: string,
    server: ServerRecord,
    local: LocalRecord
  ): Promise<{ local: LocalRecord; claimedAt: string | null } | null> {
    // One tab: only the one that replicates can then bring the match here in line with the server.
    if (!this.leads) throw new Error("the tab that replicates sends it");
    if (this.destroyed || !this.userId) throw new Error("signed out");
    try {
      const holder = await replaceMatchRecord(this.options.client, await this.deviceId, matchId, server, local);
      return holder && { local, claimedAt: holder.claimedAt };
    } catch (error) {
      if (error instanceof ReplaceError) await this.recordRefusal(matchId, error.reason);
      throw error;
    }
  }

  /** Counts it, unless a connection explains it. For good, or once too often: the record waits here, with the reason. */
  private async recordRefusal(matchId: string, reason: ClassifiedError): Promise<void> {
    const permanent = reason.kind === "permanent";
    if (!permanent && !countsTowardsAttemptLimit(reason.code)) return;
    const times = permanent ? MAX_RECORD_ATTEMPTS : (this.refusals.get(matchId)?.times ?? 0) + 1;
    this.refusals.set(matchId, { times, at: Date.now() });
    if (times < MAX_RECORD_ATTEMPTS) return;
    const gaveUp = { kind: "permanent", code: "too_many_attempts", params: { last: reason.code } } as const;
    await this.pendingChanges.rejectMatch(matchId, permanent || reason.code === "too_slow" ? reason : gaveUp);
  }

  /**
   * A refused record goes again, once, when the person asks (Retry leaves nothing refused), or when more was recorded
   * since, a while after. At the next start too: this is only known here.
   */
  private async waitsForRetry(matchId: string): Promise<boolean> {
    const refusal = this.refusals.get(matchId);
    if (!refusal || refusal.times < MAX_RECORD_ATTEMPTS) return false;
    const retried = (await this.pendingChanges.count({ matchId, statuses: ["rejected"] })) === 0;
    const recorded = (await this.pendingChanges.count({ matchId, statuses: ["pending"] })) > 0;
    if (!retried && !(recorded && Date.now() - refusal.at >= REFUSED_RECORD_RETRY_MS)) return true;
    this.refusals.set(matchId, { ...refusal, times: MAX_RECORD_ATTEMPTS - 1 });
    return false;
  }

  /** Between two actions of the person: what is recorded from here on uploads after it. */
  private readLocalRecord(matchId: string): Promise<LocalRecord> {
    return this.exclusively(() => readLocalRecord(this.options.db, this.pendingChanges, matchId));
  }

  private async readServerRecord(matchId: string, asked?: ScorerInfo): Promise<ServerRecord> {
    return readServerRecord(this.options.db, this.options.client, await this.deviceId, matchId, asked);
  }

  private async compare(matchId: string, server: ServerRecord) {
    const { db } = this.options;
    return compareRecords(db, matchId, server, await readLocalRecord(db, this.pendingChanges, matchId));
  }

  /** The server has taken `sent`, this device's record: scoring is held, and what was recorded since uploads as usual. */
  private holdUploaded(matchId: string, server: ServerRecord, sent: LocalRecord, contested: boolean): Promise<void> {
    return this.whileSettling(matchId, async () => {
      await this.stopMatch(matchId);
      const rewritten = await recordUploaded(this.options.db, this.pendingChanges, matchId, server.rows, sent);
      const unsent = await this.pendingChanges.count({ matchId, statuses: ["pending"] });
      await this.tracked.setClaim(matchId, "held", null, { unsentRecord: unsent > 0 });
      this.refusals.delete(matchId);
      this.settled$.next({ matchId, kept: contested ? "here" : null, rewritten });
    }).then(() => undefined);
  }

  /**
   * The part of a settlement done on this device, in one go, when no record has to be replaced on the server:
   * either the match here becomes the server's, or this device is the only one that recorded something, and its rows
   * upload as usual. Then scoring is held, or lost to `lostTo`. The claim is `settling` while the match is rewritten
   * and is written last, so an interrupted settlement is done again before anything can be recorded or uploaded.
   * Returns which record is kept. "here" changes nothing when it must replace another record, or take scoring first.
   */
  private applySettlement(
    matchId: string,
    server: ServerRecord,
    scoring: { lostTo: ScorerInfo } | { contested: boolean }
  ): Promise<"here" | "server" | null> {
    const { db } = this.options;
    const lostTo = "lostTo" in scoring ? scoring.lostTo : null;
    return this.whileSettling(matchId, async (entry) => {
      if (lostTo && entry.claim === "lost") return null;
      const local = await readLocalRecord(db, this.pendingChanges, matchId);
      const { changedElsewhere, keepsHere, goesFurther } = await compareRecords(db, matchId, server, local);
      if (keepsHere && lostTo && !goesFurther) {
        // Nobody recorded anything else, but what is unsent here (an undo, an event) doesn't go further than what the
        // other device goes on from: put aside, as when scoring is taken from a device online.
        await this.tracked.setClaim(matchId, "lost", lostTo);
        await this.pendingChanges.supersedeMatch(matchId);
        return "server";
      }
      if (keepsHere && (lostTo || changedElsewhere)) return "here";
      const kept = keepsHere ? "here" : "server";
      let rewritten = false;
      if (keepsHere) {
        if (mergesServerMatch(server.rows, local)) {
          await this.stopMatch(matchId);
          rewritten = await mergeMatchRow(db, this.pendingChanges, matchId, server.rows);
        }
      } else {
        // Stopped first: a pull may still be writing.
        if (local.entries.length > 0 || changesToServerRecord(server.rows, local).size > 0) {
          await this.stopMatch(matchId);
          const { rows } = await readLocalRecord(db, this.pendingChanges, matchId);
          const changes = changesToServerRecord(server.rows, { rows, entries: local.entries });
          await this.tracked.setClaim(matchId, "settling", entry.lostTo);
          // Before the points go: afterwards nothing here tells it any more.
          if (lostTo && replacesPoints(server.rows, rows)) await this.tracked.recordReplaced(matchId);
          await takeServerRecord(db, this.pendingChanges, matchId, changes, local.entries);
          rewritten = true;
        }
      }
      await this.tracked.setClaim(matchId, lostTo ? "lost" : "held", lostTo, { unsentRecord: keepsHere });
      this.refusals.delete(matchId);
      const contested = !keepsHere || changedElsewhere || ("contested" in scoring && scoring.contested);
      this.settled$.next({ matchId, kept: local.entries.length > 0 && contested ? kept : null, rewritten });
      return kept;
    });
  }

  /**
   * Runs a change of the match and its claim on the lifecycle queue, between two actions of the person, and restarts
   * what it stopped. Null when the match was settled, lost or signed out of meanwhile.
   */
  private whileSettling<T>(matchId: string, change: (entry: TrackedMatch) => Promise<T>): Promise<T | null> {
    return this.enqueue(async () => {
      try {
        return await this.exclusively(async () => {
          const entry = await this.tracked.entry(matchId);
          return this.destroyed || !entry || entry.claim === "held" ? null : change(entry);
        });
      } finally {
        await this.reconcile(await this.tracked.get());
      }
    });
  }

  private sendLooseEvents(matchId: string): Promise<void> {
    return sendLooseEvents(this.options.db, this.options.client, this.pendingChanges, matchId);
  }

  /**
   * Whether the record of a match lost by this device was replaced by the other one's: before the loss was known, while
   * it was settled (both noted it), or since. Once true it is noted on the tracked match, where the live page reads it.
   */
  async wasReplaced(matchId: string): Promise<boolean> {
    if ((await this.tracked.entry(matchId))?.replaced) return true;
    const { data, error } = await this.options.client
      .from("score_points")
      .select("id, updated_at")
      .eq("match_id", matchId)
      .eq("_deleted", true)
      .setHeader("x-device-id", await this.deviceId);
    if (error) throw error;
    const replaced = await this.showsPointsDeletedAsTheyWere(data ?? []);
    if (replaced) await this.tracked.recordReplaced(matchId, (entry) => entry.claim === "lost");
    return replaced;
  }

  /** What replacing a record does to its points; one undone by the scoring device gets a new time instead. */
  private async showsPointsDeletedAsTheyWere(deleted: Record<string, any>[]): Promise<boolean> {
    if (deleted.length === 0) return false;
    const deletedAt = new Map(deleted.map((row) => [row.id as string, isoToMicros(row.updated_at)]));
    const here = await this.options.db.score_points.storageInstance.findDocumentsById([...deletedAt.keys()], false);
    return here.some((point) => deletedAt.get(point.id) === isoToMicros(point.updated_at));
  }

  /**
   * Stops tracking a match deleted on the server, unless it still has pending, rejected or superseded
   * changes on this device (they stay until they are uploaded, discarded or taken back). Runs on the
   * lifecycle queue, like the other tracked-match writes; the replications stop through the tracked subscription.
   */
  forgetMatch(matchId: string): Promise<void> {
    return this.enqueue(async () => {
      if (!(await this.tracked.entry(matchId))) return;
      if ((await this.pendingChanges.count({ matchId, statuses: ["pending", "rejected", "superseded"] })) > 0) return;
      await this.tracked.remove(matchId);
    });
  }

  /** Stops the match's replications; it stays in `matches` (isTracking) until they are cancelled. */
  private async stopMatch(matchId: string): Promise<void> {
    const running = this.matches.get(matchId);
    if (!running) return;
    try {
      await running.cancel();
    } finally {
      if (this.matches.get(matchId) === running) this.matches.delete(matchId);
    }
  }

  /** Scoring offline without being able to check who scores the match: settled once the server answers. */
  async claimMatchOffline(matchId: string): Promise<void> {
    if (this.user && !(await this.trackFor(matchId, this.user.id))) return;
    // Not a lost match, which is only taken back online, nor one being settled.
    await this.tracked.recordedWithoutServer(matchId, [null, "held"]);
  }

  /**
   * On every resume: has another device taken over a match this device holds? Can a match recorded without the server be
   * settled? And does the server name this device for a match it lost (scoring was taken back, then the server couldn't
   * be read)? Then the take-back is finished here. Otherwise, was the record of that lost match replaced since?
   */
  async checkClaims(): Promise<void> {
    const user = this.user;
    if (!user) return;
    const deviceId = await this.deviceId;
    for (const [matchId, { userId, claim, ...entry }] of Object.entries(await this.tracked.get())) {
      if (userId !== user.id || claim === null) continue;
      if (claim === "pending-force" || claim === "settling") {
        void this.trySettling(matchId);
        continue;
      }
      // A lost match nobody opened for the TTL is about to be pruned: no more calls for it.
      if (claim === "lost" && this.unopenedForTtl(entry)) continue;
      let holder: ScorerInfo;
      try {
        if (claim === "lost") await this.sendLooseEvents(matchId);
        holder = await this.askHolder(matchId);
      } catch {
        continue; // Offline: checked again on the next resume.
      }
      try {
        if (claim === "held" && holder.deviceId && holder.deviceId !== deviceId) await this.markLost(matchId, holder, claim);
        if (claim === "lost" && holder.deviceId === deviceId) await this.settleClaimed(matchId, true);
        else if (claim === "lost") await this.wasReplaced(matchId);
      } catch (error) {
        console.warn(`[sync] match ${matchId}: updating the claim failed`, error);
      }
    }
  }

  /** Who scores the match; asked once at a time (the five replications of a match ask together). */
  private askHolder(matchId: string): Promise<ScorerInfo> {
    return shared(this.askingHolder, matchId, async () => getMatchScorer(this.options.client, matchId, await this.deviceId));
  }

  /**
   * Waits for reference rows (e.g. a match's format and teams) to be on this device. Resolves true at once
   * when they are; otherwise pulls the reference tables again (rows created on the server since the last
   * pull) and resolves true once every row is here, false after `timeoutMs` or once the manager is destroyed.
   */
  async awaitReferenceRows(
    rows: Partial<Record<ReferenceCollectionName, string[]>>,
    timeoutMs: number
  ): Promise<boolean> {
    const tables = Object.entries(rows) as [ReferenceCollectionName, string[]][];
    const allHere$ = combineLatest(
      tables.map(([table, ids]) =>
        (this.options.db[table] as RxCollection).findByIds(ids).$.pipe(map((found) => ids.every((id) => found.has(id))))
      )
    ).pipe(map((here) => here.every(Boolean)));
    if (await firstValueFrom(allHere$)) return true;
    if (timeoutMs <= 0 || this.destroyed) return false;
    this.reference.reSync();
    return firstValueFrom(
      merge(allHere$.pipe(filter(Boolean)), this.whenDestroyed$.pipe(map(() => false))).pipe(
        timeout({ first: timeoutMs, with: () => of(false) })
      )
    );
  }

  /** Waits until the match's replications are in sync; false if the match isn't replicated here. */
  async awaitMatchInSync(matchId: string): Promise<boolean> {
    const sync = this.matches.get(matchId);
    return sync ? sync.awaitInSync() : false;
  }

  async destroy(): Promise<void> {
    if (!this.destroyed) {
      this.destroyed$.next(true);
      this.platformSubscriptions.forEach((subscription) => subscription.unsubscribe());
      // Synchronously, so a reconcile already queued starts nothing.
      this.assignUser(null);
      this.user$.complete();
    }
    await this.enqueue(() => this.stopAll());
  }

  private assignUser(user: SyncUser | null): void {
    this.user = user;
    this.user$.next(user);
  }

  private async startAll(user: SyncUser): Promise<void> {
    await this.reference.start(user);
    // Subscribed first: the upgrade and the pruning are best effort and must not keep matches from replicating.
    this.trackedSubscription = this.tracked.get$().subscribe((matches) => {
      void this.enqueue(() => this.reconcile(matches));
    });
    try {
      await runSyncUpgrade(this.options.db, this.tracked, this.pendingChanges, user.id, this.options.client);
    } catch (error) {
      console.warn("[sync] upgrade seeding failed:", error);
    }
    try {
      // Local work only; a lost match's alignment with the server runs detached from this queue.
      await this.pruneTracked(user.id);
    } catch (error) {
      console.warn("[sync] pruning tracked matches failed:", error);
    }
    void this.options.platform.requestPersistentStorage();
  }

  private async stopAll(): Promise<void> {
    this.trackedSubscription?.unsubscribe();
    this.trackedSubscription = null;
    // Removed from the map once cancelled, so isTracking stays true while they stop.
    const syncs = [...this.matches];
    const results = await Promise.allSettled(syncs.map(([, sync]) => sync.cancel()));
    for (const [matchId, sync] of syncs) {
      if (this.matches.get(matchId) === sync) this.matches.delete(matchId);
    }
    for (const result of results) {
      if (result.status === "rejected") console.warn("[sync] stopping a match replication failed:", result.reason);
    }
    await this.reference.stop();
  }

  /**
   * Starts replications for the user's tracked matches and stops the others. A match being settled is replicated too:
   * its gates let nothing through, and their retries finish a settlement that was interrupted.
   */
  private async reconcile(matches: TrackedMatchMap): Promise<void> {
    const user = this.user;
    if (!user) return;
    const wanted = new Set(
      Object.entries(matches)
        .filter(([, entry]) => entry.userId === user.id && entry.claim !== "lost")
        .map(([matchId]) => matchId)
    );
    for (const matchId of [...this.matches.keys()]) {
      if (!wanted.has(matchId)) await this.stopMatch(matchId);
    }
    const deviceId = await this.deviceId;
    for (const matchId of wanted) {
      if (this.matches.has(matchId)) continue;
      const sync = new MatchSync(matchId, {
        db: this.options.db,
        client: this.options.client,
        pending: this.pendingChanges,
        deviceId,
        claim: this.claimCheck,
        pullGate: this.pullGate,
        onSuperseded: (id) => this.onSuperseded(id),
        onUnreachable: (id) => this.tracked.recordedWithoutServer(id),
        onIdle: (id) => this.onIdle(id),
        onSynced: (id) => this.syncStates.set(id, "synced"),
        waitForLeadership: this.options.waitForLeadership ?? true,
        retryTime: this.options.retryTime ?? DEFAULT_RETRY_MS,
      });
      this.matches.set(matchId, sync);
      sync.start();
    }
  }

  /**
   * Tracks the match for this user, unless the tracked entry belongs to another account and that
   * account's changes to the match are still unsent on this device: it keeps the match then (they
   * must not upload under this account). Returns whether the match is tracked for this user.
   */
  private async trackFor(matchId: string, userId: string): Promise<boolean> {
    const entry = await this.tracked.entry(matchId);
    if (entry && entry.userId !== userId) {
      const unsent = await this.pendingChanges.count({ matchId, statuses: ["pending", "rejected"] });
      if (unsent > 0) return false;
    }
    await this.tracked.track(matchId, userId);
    return true;
  }

  private unopenedForTtl(entry: Pick<TrackedMatch, "lastOpenedAt">): boolean {
    // An unreadable date counts as old, so a corrupt entry is pruned rather than kept forever.
    return !(Date.parse(entry.lastOpenedAt) >= Date.now() - TRACKED_MATCH_TTL_MS);
  }

  /**
   * Drops matches unopened for TRACKED_MATCH_TTL_MS once nothing of theirs is unsent. Superseded
   * changes of a lost match only matter while the take-back is offered, which is while the match is
   * tracked and was opened recently: past the TTL a lost match goes too, but only after its superseded
   * rows were aligned with the server (see pruneLostMatch). That needs the network, so it is started
   * here and not awaited: the lifecycle queue never waits for the server.
   */
  private async pruneTracked(userId: string): Promise<void> {
    for (const [matchId, entry] of Object.entries(await this.tracked.get())) {
      if (entry.userId !== userId || !this.unopenedForTtl(entry)) continue;
      const unsent: PendingStatus[] = entry.claim === "lost" ? ["pending", "rejected"] : ["pending", "rejected", "superseded"];
      if ((await this.pendingChanges.count({ matchId, statuses: unsent })) > 0) continue;
      if (entry.claim === "lost") this.pruneLostMatch(matchId, userId);
      // Opened meanwhile, in this tab or another one: kept.
      else await this.tracked.remove(matchId, (current) => this.unopenedForTtl(current));
    }
  }

  /**
   * Sends the lost match's comments outside the sets, then aligns it with the server (each superseded row becomes
   * the server's version, or a local tombstone that is never pushed; the entries are deleted), then
   * stops tracking it. Best effort and outside the lifecycle queue: one run per match at a time,
   * bounded by `pruneAlignTimeoutMs`. Offline, on a server error or on a timeout the match stays
   * tracked and this is retried at the next start. Only the leader tab aligns (two tabs writing the
   * same rows would conflict), so a follower tab waits for leadership, within the same bound. A timeout,
   * a take-back of the match, a sign-out, another account or destroy() stops it before its next write.
   */
  private pruneLostMatch(matchId: string, userId: string): void {
    if (this.pruning.has(matchId)) return;
    const { db } = this.options;
    const limit = this.options.pruneAlignTimeoutMs ?? PRUNE_ALIGN_TIMEOUT_MS;
    let cancelled = false;
    // Given up (timeout, take-back), destroyed or signed out / another account: stop before the next write.
    const stopped = () => cancelled || this.destroyed || this.user?.id !== userId;
    const work = (async () => {
      if (this.options.waitForLeadership !== false) await db.waitForLeadership();
      if (stopped()) return;
      await this.sendLooseEvents(matchId);
      if (stopped()) return;
      await discardSupersededChanges({
        db,
        client: this.options.client,
        pending: this.pendingChanges,
        deviceId: await this.deviceId,
        matchId,
        shouldStop: stopped,
      });
      if (stopped()) return;
      await this.enqueue(async () => {
        // Opened, taken back or written to while the server was asked: then it is no longer a candidate.
        if (stopped()) return;
        const entry = await this.tracked.entry(matchId);
        if (!entry || entry.userId !== userId || entry.claim !== "lost" || !this.unopenedForTtl(entry)) return;
        if ((await this.pendingChanges.count({ matchId, statuses: ["pending", "rejected"] })) > 0) return;
        await this.tracked.remove(matchId);
      });
    })();
    // Registered until the run itself ends, even after a timeout: a later start doesn't run a second one beside it.
    this.pruning.set(matchId, { cancel: () => (cancelled = true) });
    void work.catch(() => undefined).finally(() => this.pruning.delete(matchId));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        cancelled = true;
        reject(new Error(`timed out after ${limit} ms`));
      }, limit);
    });
    void Promise.race([work, timedOut])
      .catch((error) => console.warn(`[sync] match ${matchId}: aligning it before pruning failed, kept for the next start`, error))
      .finally(() => clearTimeout(timer));
  }

  private resume(): void {
    this.reference.reSync();
    for (const sync of this.matches.values()) sync.reSync();
    void this.checkClaims().catch((error) => console.warn("[sync] checking the claims failed:", error));
  }

  /** The push gate. Uploading before a match is settled would write this device's rows over the other record. */
  private readonly claimCheck: ClaimCheck = async (matchId) => {
    const claim = (await this.tracked.entry(matchId))?.claim ?? null;
    if (claim === "lost") return "lost";
    if (claim === "held" || claim === null) return "ok";
    const replication = this.matches.get(matchId);
    const outcome = await this.trySettling(matchId);
    if (outcome !== "settled") return outcome === "refused" ? "ok" : "unavailable";
    // Nothing to replace: the row goes on. Otherwise the replication it waits in was stopped, and the row is out of date.
    const goesOn = this.matches.get(matchId) === replication && (await this.tracked.entry(matchId))?.claim === "held";
    return goesOn ? "ok" : "unavailable";
  };

  /**
   * Keeps the server's rows out of a match that has unsent rows until it is known that no other device recorded it: RxDB
   * would keep the local version of each row and add the other device's rows beside them, a mix of both records.
   */
  private readonly pullGate: MatchSyncDeps["pullGate"] = async (matchId, table, rows) => {
    const claim = (await this.tracked.entry(matchId))?.claim ?? null;
    if (claim === null || claim === "held") {
      // Without a claim, only a row still to be pushed can end the wait.
      if ((await this.pendingChanges.count({ matchId, statuses: claim === null ? ["pending"] : undefined })) === 0) {
        // Once stored, these rows hide that another device's record replaced this one's.
        const deletedPoints = table === "score_points" && claim === "held" ? rows.filter((row) => row._deleted) : [];
        if (await this.showsPointsDeletedAsTheyWere(deletedPoints)) await this.tracked.recordReplaced(matchId);
        return;
      }
      const holder = await this.askHolder(matchId).catch((error) => {
        if (isClaimForbidden(error)) return null; // Deleted on the server: nothing of another device can come in.
        throw error;
      });
      if (!holder?.deviceId || holder.deviceId === (await this.deviceId)) return;
      // Rows left by an older version of the app (no claim) may be on the server already: their push tells.
      if (claim === "held") await this.markLost(matchId, holder, claim);
    } else if (claim !== "lost" && (await this.trySettling(matchId)) === "refused") {
      return;
    }
    throw new Error(`match ${matchId}: the server's rows wait until it is settled`);
  };

  private async onIdle(matchId: string): Promise<void> {
    const entry = await this.tracked.entry(matchId);
    // A finished match is opened without asking who scores it. The whole of the other record is stored first.
    if (entry?.replaced && entry.claim === "held" && (await this.awaitMatchInSync(matchId))) {
      const holder = await this.askHolder(matchId);
      if (holder.deviceId && holder.deviceId !== (await this.deviceId)) await this.markLost(matchId, holder, "held");
    }
    if (!entry?.unsentRecord) return;
    if ((await this.pendingChanges.count({ matchId, statuses: ["pending"] })) > 0) return;
    await this.tracked.recordUploaded(matchId);
  }

  private readonly superseding = new Map<string, Promise<void>>();

  /** A row was refused because another device scores the match: one check at a time per match. */
  private onSuperseded(matchId: string): Promise<void> {
    return shared(this.superseding, matchId, () => this.checkSuperseded(matchId));
  }

  private async checkSuperseded(matchId: string): Promise<void> {
    const claim = (await this.tracked.entry(matchId))?.claim ?? null;
    // Already lost: the rest of a burst of superseded rows has nothing new to ask the server. To be settled: that decides.
    if (claim !== null && claim !== "held") return;
    const deviceId = await this.deviceId;
    let holder: ScorerInfo | null = null;
    try {
      // Not askHolder: a question already on its way may have been answered before the refusal.
      holder = await getMatchScorer(this.options.client, matchId, deviceId);
    } catch {
      // A held claim isn't given up on a guess: the next resume's checkClaims decides.
      if (claim === "held") return;
      // Otherwise the banner shows "another scorer" without a name.
    }
    // This device holds the match (e.g. a row behind a parent superseded before a take-back): not lost.
    if (holder?.deviceId === deviceId) return;
    await this.markLost(matchId, holder, claim);
  }

  /**
   * Another device scores the match: nothing recorded here uploads until the person takes scoring back. Unless the
   * server only has a part of a record made without it or kept over another one: then the match is settled again.
   * `claimThen`: this device's claim when the server was asked. Its answer is out of date once that changed.
   */
  private async markLost(matchId: string, holder: ScorerInfo | null, claimThen: ClaimState | null): Promise<void> {
    const claim = await this.exclusively(async () => {
      const entry = await this.tracked.entry(matchId);
      if (!entry || entry.claim !== claimThen) return null;
      if (entry.unsentRecord) {
        await this.tracked.recordedWithoutServer(matchId);
        return "pending-force";
      }
      // The claim first: from then on nothing can be written, so no unsent row is missed.
      await this.tracked.setClaim(matchId, "lost", holder);
      await this.pendingChanges.supersedeMatch(matchId);
      return "lost";
    });
    if (claim === "pending-force") void this.trySettling(matchId);
    // Best effort: tried again on every resume.
    if (claim === "lost") this.sendLooseEvents(matchId).catch((error) => console.debug(`[sync] match ${matchId}:`, error));
  }

  /**
   * One at a time within this tab: an action being recorded, or a change of who may record. Never held during a
   * request (an action would wait for the server), and taken inside the lifecycle queue, never the other way round.
   */
  private exclusively<T>(task: () => Promise<T>): Promise<T> {
    const run = this.recording.then(task, task);
    this.recording = run.catch(() => undefined);
    return run;
  }

  /** Serializes lifecycle changes within this tab. */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch((error) => console.warn("[sync] lifecycle task failed:", error));
    return run;
  }
}
