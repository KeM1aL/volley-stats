import type { SupabaseClient } from "@supabase/supabase-js";
import { BehaviorSubject, combineLatest, distinctUntilChanged, filter, firstValueFrom, map, merge, of, Subject, timeout, type Observable, type Subscription } from "rxjs";
import { nativeSha256, type RxCollection, type RxDocumentData } from "rxdb";
import type { MatchState } from "@/lib/commands/command";
import { shownMatchStatus } from "@/lib/matches/interrupted";
import { readScoreState, showsStoredScore } from "@/lib/matches/live-score-state";
import type { User } from "@/lib/types";
import type { LocalDatabase } from "../collections";
import type { ClaimFollowUp } from "./claim-flow";
import type { ClaimCheck } from "./dependencies";
import { hasUnknownWork } from "./exit-check";
import { sendLooseEvents } from "./loose-events";
import {
  completeness,
  eachTable,
  goesFurther,
  isLooseEvent,
  recordRows,
  summarize,
  type MatchRecord,
  type ScoreSummary,
  type Side,
} from "./match-record";
import { MatchSync, type MatchSyncDeps } from "./match-sync";
import type { PendingChanges } from "./pending-changes";
import type { SyncPlatform } from "./platform/types";
import { ReferenceSync } from "./reference-sync";
import { claimMatchScorer, getMatchScorer, isClaimForbidden, isMatchGone, type ClaimResult, type ScorerInfo } from "./scorer-claim";
import { checkCanReplace, hasMoreThan, replaceMatchRecord } from "./replace-record";
import { SetAsideScores, type SetAsideScore } from "./set-aside";
import {
  changesToServerRecord,
  hasOthersWork,
  hasUnsent,
  isAnswerLost,
  isOlderCopy,
  markSent,
  readLocalRecord,
  readServerRecord,
  replacesPoints,
  shownScores,
  takeServerRecord,
  unsentWork,
  type LocalRecord,
  type ServerRecord,
} from "./settlement";
import { SyncStates } from "./sync-state";
import { docsEqual } from "./conflict-handler";
import { applyDiscardPlan, planRejectedDiscard, type DiscardPlan } from "./discard-changes";
import { DiscardBlockedError, WriteRefusedError } from "./errors";
import { hasSession, insist, toLocalRow } from "./helper";
import { toDocState } from "./replication-meta";
import { isoToMicros } from "./timestamps";
import {
  isOwnedBy,
  isReplicated,
  mayWriteMatch,
  TRACKED_MATCH_TTL_MS,
  TrackedMatches,
  type ClaimState,
  type TrackedMatch,
  type TrackedMatchMap,
} from "./tracked-matches";
import type { MatchCollectionName, ReferenceCollectionName, SyncUser } from "./types";
import { markOlderRows, runSyncUpgrade } from "./upgrade";

/** How long the live page waits for a match's first pull. */
export const SYNC_TIMEOUT_MS = 30_000;
const DEFAULT_RETRY_MS = 5_000;
/** How long discarding refused changes waits for this tab to lead (another tab replicates meanwhile). */
export const DISCARD_LEADERSHIP_TIMEOUT_MS = 5_000;
/** How many times one press sends this device's score: again when a row of the other device lands after it. */
const CALLS_PER_PRESS = 3;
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
  /** Bound of the server reads of discardRejected (default DISCARD_TIMEOUT_MS). */
  discardTimeoutMs?: number;
  /** How long discardRejected waits for this tab to lead (default DISCARD_LEADERSHIP_TIMEOUT_MS). */
  discardLeadershipTimeoutMs?: number;
}

/** The match stored here is the one to score, or to show, from now on. */
export interface Settlement {
  matchId: string;
  /** It changed: a screen showing it must be built again before scoring. */
  rewritten: boolean;
}

/** The two scores of a match scored on two devices, for the person who chooses. */
export interface BothScores {
  /**
   * `status`: how the match is shown with this score, which comes with it (enums.matchStatus). `incomplete`: the first
   * download of the match never finished here.
   */
  here: ScoreSummary & { status: string; incomplete: boolean };
  server: ScoreSummary & { status: string; holder: ScorerInfo };
  /** An advice, never a decision. */
  fuller: Side;
  /** Names both scores exactly as shown. */
  seen: string;
}

export type KeptScore = { kind: "kept" } | { kind: "changed"; scores: BothScores | null };

/** Both scores with all their rows. */
interface Choice {
  server: ServerRecord;
  local: LocalRecord;
  seen: string;
}

export function toSyncUser(user: User): SyncUser {
  return {
    id: user.id,
    teamIds: (user.teamMembers ?? []).map((member) => member.team_id),
    clubIds: (user.clubMembers ?? []).map((member) => member.club_id),
  };
}

/** The other device's score with the rows it has in a later reading, which neither score had. */
function withLateRows(theirs: MatchRecord, later: MatchRecord, here: MatchRecord): MatchRecord {
  return eachTable((table) => {
    const known = new Set([...theirs[table], ...here[table]].map((row) => row.id));
    return [...theirs[table], ...later[table].filter((row) => !known.has(row.id))];
  });
}

/** Whether one of these live rows is unknown to the server, not even as removed. */
function hasRowsMissingFrom(server: MatchRecord, here: MatchRecord): boolean {
  const record = recordRows(here);
  return (["sets", "player_stats", "score_points", "events"] as const).some((table) => {
    const known = new Set(server[table].map((row) => row.id));
    return record[table].some((row) => !known.has(row.id));
  });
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

/** What the server answered to the exit rule (SyncManager.mayLeave). */
interface Exit {
  /** `since`: when it named this device, read before the match's rows; null when it named another one, or nobody. */
  answer: Promise<{ passes: boolean; since: string | null }>;
  /** The server could not be reached since: the answer only holds if it still names this device since the same moment. */
  inDoubt?: boolean;
}

/** Who recorded the other score, as far as this device knows. */
const otherScorer = (entry: TrackedMatch | null): ScorerInfo | null => entry?.asking?.over ?? entry?.lostTo ?? null;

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
  /** The scores that were not kept, on this device only. */
  readonly setAside: SetAsideScores;
  private user: SyncUser | null = null;
  /** Mirrors `user`, so a screen that asks for a match before sign-in completes can wait for it. */
  private readonly user$ = new BehaviorSubject<SyncUser | null>(null);
  private readonly reference: ReferenceSync;
  private readonly matches = new Map<string, MatchSync>();
  private trackedSubscription: Subscription | null = null;
  private readonly platformSubscriptions: Subscription[];
  private queue: Promise<unknown> = Promise.resolve();
  private recording: Promise<unknown> = Promise.resolve();
  /** Emits after the match here was brought in line with the server, whatever asked for it. */
  readonly settled$ = new Subject<Settlement>();
  /** Emits the match that just got a second score, which a person has to choose from. */
  readonly twoScores$ = new Subject<string>();
  private readonly settling = new Map<string, Promise<ClaimResult>>();
  private readonly keeping = new Map<string, Promise<KeptScore>>();
  private readonly askingHolder = new Map<string, Promise<ScorerInfo>>();
  /** Whether the rows of a match may leave (mayLeave): what the server answered, until another device may have scored. */
  private readonly exits = new Map<string, Exit>();
  /** The tracked matches as this tab last heard of them: what `exits` takes into account. */
  private heard: TrackedMatchMap = {};
  private readonly deviceId: Promise<string>;
  /** Set by destroy(): nothing starts afterwards, and a pending syncMatch resolves false. */
  private readonly destroyed$ = new BehaviorSubject(false);

  constructor(private readonly options: SyncManagerOptions) {
    this.tracked = new TrackedMatches(options.db);
    this.syncStates = new SyncStates(options.db);
    this.pendingChanges = options.pending;
    this.setAside = new SetAsideScores(options.db);
    options.pending.mayWrite = async (matchId) => mayWriteMatch(await this.tracked.entry(matchId), this.userId);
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
    if (!(await this.trackFor(matchId, user.id))) return null;
    return (await this.tracked.entry(matchId))?.claim ?? null;
  }

  /** Whether the match is the signed-in account's here: while a score recorded with another one waits, only that one may act on it. */
  private async isOwn(matchId: string): Promise<boolean> {
    return isOwnedBy(await this.tracked.entry(matchId), this.userId);
  }

  /**
   * Records an action computed from the match as `displayed`. The one way for a screen to write match data: throws
   * WriteRefusedError, having written nothing, when this device may not score the match or when the screen is behind
   * the match stored here. Losing scoring, or taking the server's score, waits for the action to be written, so it is
   * always whole.
   */
  record<T>(matchId: string, displayed: MatchState, write: () => Promise<T>): Promise<T> {
    return this.exclusively(async () => {
      if (!mayWriteMatch(await this.tracked.entry(matchId), this.userId)) throw new WriteRefusedError("scoring-moved");
      const stored = await readScoreState(this.options.db, matchId);
      if (!stored || !showsStoredScore(displayed, stored)) throw new WriteRefusedError("screen-behind");
      return write();
    });
  }

  async retryRejected(matchId?: string): Promise<number> {
    let retried = 0;
    for (const id of await this.ownRejected(matchId)) retried += await this.pendingChanges.retryRejected(this.options.db, id);
    return retried;
  }

  /** The matches with refused changes that the signed-in account may act on. */
  private async ownRejected(matchId?: string): Promise<string[]> {
    const entries = await this.pendingChanges.list({ matchId, statuses: ["rejected"] });
    const tracked = await this.tracked.get();
    return [...new Set(entries.map((entry) => entry.match_id))].filter((id) => isOwnedBy(tracked[id] ?? null, this.userId));
  }

  /**
   * This device's score of a match with refused changes, in the form of a score put aside, to save as a file: every row
   * of the match, those of a set that is gone here included. Only reads, and asks the server nothing. Null when nothing
   * of the match is refused, or when it isn't the signed-in account's.
   */
  async refusedScore(matchId: string): Promise<SetAsideScore | null> {
    const userId = this.userId;
    if (!userId || (await this.ownRejected(matchId)).length === 0) return null;
    const { rows } = await this.exclusively(() => readLocalRecord(this.options.db, this.pendingChanges, matchId));
    const record = eachTable((table) => rows[table].map((row) => toDocState(row as RxDocumentData<any>)));
    const id = await nativeSha256(`${matchId}/here/${JSON.stringify(record)}`);
    return { id, match_id: matchId, user_id: userId, side: "here", at: new Date().toISOString(), summary: summarize(record), record };
  }

  /**
   * Discards this account's rejected changes (the server refused them, so they never upload), all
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
      const matchIds = await this.ownRejected(matchId);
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
   * Asks for scoring, never taking it from another device. Once claimed, the match on this device was read from the
   * server, unless it was already scored here. Throws ScorerRpcError when the server can't be reached or refuses, and
   * the read's error; the claim here then stays as it was. Another account's score that waits here isn't asked for.
   */
  async claimMatch(matchId: string): Promise<ClaimResult> {
    const user = this.user;
    const before = await this.tracked.entry(matchId);
    if (user && !(await this.trackFor(matchId, user.id))) return { claimed: false, holder: await this.askHolder(matchId) };
    if ((await this.tracked.entry(matchId))?.claim !== "held") {
      try {
        return await this.settle(matchId, true);
      } catch (error) {
        // Refused (no right to score it, or no such match): a match tracked only for this claim isn't replicated.
        if (!before && isClaimForbidden(error)) await this.tracked.remove(matchId);
        throw error;
      }
    }
    const result = await this.requestClaim(matchId, null);
    if (!result.claimed) await this.leave(matchId, result.holder, "held");
    return result;
  }

  /**
   * The person takes scoring over, or back, to go on from the server's score. "two-scores": something is unsent here, so
   * nothing was taken: the person chooses a score first. "refresh-failed": the server's score couldn't be read, or
   * stored, so nothing can be scored yet; calling this again, or the next resume, finishes it. Called for a choice or a
   * takeover that stopped half way, it only finishes that: scoring isn't taken from another device. Throws
   * ScorerRpcError when the claim itself fails.
   */
  async takeScoring(matchId: string): Promise<ClaimFollowUp> {
    if (this.user && !(await this.trackFor(matchId, this.user.id))) return "not-claimed";
    const { db } = this.options;
    const claimNow = async () => (await this.tracked.entry(matchId))?.claim ?? null;
    const claim = await claimNow();
    if (claim === "settling") {
      await this.settle(matchId, true).catch((error) => console.warn(`[sync] match ${matchId}: finishing it failed`, error));
      const now = await claimNow();
      return now === "settling" ? "refresh-failed" : now === "two-scores" ? now : "reload";
    }
    if (claim === null) await this.takeOlderCopy(matchId);
    if (await hasUnsent(db, this.pendingChanges, matchId)) {
      const known = await this.tracked.entry(matchId);
      const other = await this.otherThanHere(await this.askHolder(matchId).catch(() => null));
      await this.exclusively(() => this.tracked.setClaim(matchId, "two-scores", other ?? otherScorer(known)));
      if (await this.readChoice(matchId).catch(() => true)) return "two-scores";
      // The server had it all: nothing is unsent, after all.
      if ((await claimNow()) === "held") return "reload";
    }
    await this.sendLooseEvents(matchId);
    const { claimed, holder } = await this.requestClaim(matchId, await this.otherThanHere(await this.askHolder(matchId)));
    if (!claimed) return "not-claimed";
    try {
      await this.exclusively(async () => this.tracked.setClaim(matchId, "settling", (await this.tracked.entry(matchId))?.lostTo));
      const taken = await this.takeServers(matchId, await this.readServerRecord(matchId, holder), "settling");
      return taken || mayWriteMatch(await this.tracked.entry(matchId), this.userId) ? "reload" : "refresh-failed";
    } catch (error) {
      console.warn(`[sync] match ${matchId}: reading it after taking scoring failed`, error);
      return "refresh-failed";
    }
  }

  /** `over`: the device to take scoring from, only when a person asked to. Noted first: the answer may never come. */
  private async requestClaim(matchId: string, over: ScorerInfo | null): Promise<ClaimResult> {
    await this.checkSession();
    await this.tracked.noteAsking(matchId, over);
    return claimMatchScorer(this.options.client, {
      matchId,
      deviceId: await this.deviceId,
      label: this.options.platform.getDeviceLabel(),
      force: over !== null,
    });
  }

  private async otherThanHere(holder: ScorerInfo | null): Promise<ScorerInfo | null> {
    return holder?.deviceId && holder.deviceId !== (await this.deviceId) ? holder : null;
  }

  /**
   * Asks who scores the match and brings its state here up to date: the transitions of .claude/docs/04-offline-sync.md.
   * Never forces a claim. `claiming` false: nor asks for scoring. Throws when the server can't be read, or refuses.
   */
  private settle(matchId: string, claiming: boolean): Promise<ClaimResult> {
    return shared(this.settling, `${matchId} ${claiming}`, async () => {
      const isUnsent = () => hasUnsent(this.options.db, this.pendingChanges, matchId);
      await this.finishSettling(matchId);
      const entry = await this.tracked.entry(matchId);
      const claim = entry?.claim ?? null;
      const holder = await this.askHolder(matchId);
      const other = await this.otherThanHere(holder);
      const answer = { claimed: !!holder.deviceId && !other, holder };
      if (claim === "held") return answer;
      await this.sendLooseEvents(matchId);
      if (claim === "two-scores") {
        await this.readChoice(matchId);
        return answer;
      }
      if (other && claim !== null) {
        await this.leave(matchId, other, claim);
        return answer;
      }
      if (other || (!answer.claimed && !claiming)) return answer;
      const takenFrom = entry?.asking?.over;
      const result = answer.claimed ? answer : await this.requestClaim(matchId, null);
      const isLeft = await isUnsent();
      if (!result.claimed) await this.leave(matchId, result.holder, claim);
      // Taken from another device without knowing it: what was recorded here since doesn't go on from that one's score.
      else if (takenFrom && isLeft) await this.enterTwoScores(matchId, takenFrom, claim);
      else if (isLeft && claim === null && (await this.takeOlderCopy(matchId))) return result;
      else if (isLeft || (!takenFrom && answer.claimed && claim === "pending-force")) await this.hold(matchId, claim);
      else await this.takeServers(matchId, await this.readServerRecord(matchId, result.holder), claim);
      return result;
    });
  }

  /**
   * A choice or a takeover that stopped half way, nothing unsent being left here: the match becomes the server's, whoever
   * scores it. With something unsent, scoring goes on at once, before the server answers, and a person chooses.
   */
  private async finishSettling(matchId: string): Promise<void> {
    if (!(await this.isSettling(matchId))) return;
    if (await hasUnsent(this.options.db, this.pendingChanges, matchId)) await this.enterTwoScores(matchId, null, "settling");
    else await this.takeServers(matchId, await this.readServerRecord(matchId), "settling");
  }

  /** Whether a choice or a takeover stopped half way: this device's score is put aside, or sent, and the other one isn't all here. */
  async isSettling(matchId: string): Promise<boolean> {
    return (await this.tracked.entry(matchId))?.claim === "settling";
  }

  /** The server names this device: its rows upload one by one, once they may leave (claimCheck). */
  private hold(matchId: string, claimThen: ClaimState | null): Promise<void> {
    return this.exclusively(async () => {
      if ((await this.tracked.entry(matchId))?.claim !== claimThen) return;
      await this.tracked.setClaim(matchId, "held");
      this.settled$.next({ matchId, rewritten: false });
    });
  }

  /** Whether the match's rows may go on. "later": asked again at each retry. "refused": each row then gets its reason. */
  private async trySettling(matchId: string, claiming = true): Promise<"settled" | "later" | "refused"> {
    try {
      await this.settle(matchId, claiming);
      return "settled";
    } catch (error) {
      const claim = (await this.tracked.entry(matchId))?.claim ?? null;
      if (isClaimForbidden(error) && (claim === null || claim === "pending-force")) return "refused";
      console.debug(`[sync] match ${matchId}: not settled yet`, error);
      return "later";
    }
  }

  /**
   * Another device scores the match. Nothing unsent here: it is lost, and shows the server's score from now on. Otherwise
   * a person chooses. `claimThen`: this device's claim when the server was asked. Its answer is out of date once that
   * changed.
   */
  private async leave(matchId: string, holder: ScorerInfo | null, claimThen: ClaimState | null): Promise<void> {
    const { db } = this.options;
    const isUnsent = () => hasUnsent(db, this.pendingChanges, matchId);
    const claim = await this.exclusively(async () => {
      if ((await this.tracked.entry(matchId))?.claim !== claimThen || claimThen === null) return null;
      if (!(await isUnsent())) {
        // The claim first: from then on no tab can write, so no unsent row is missed.
        await this.tracked.setClaim(matchId, "lost", holder);
        if (!(await isUnsent())) return "lost";
      }
      await this.tracked.setClaim(matchId, "two-scores", holder);
      return "two-scores";
    });
    if (claim === "two-scores") this.askPerson(matchId);
    if (claim !== "lost" || claimThen === "lost") return;
    // Best effort: what it shows, and its comments outside the sets.
    this.sendLooseEvents(matchId)
      .then(() => this.readServerRecord(matchId))
      .then((server) => this.takeServers(matchId, server, "lost"))
      .catch((error) => console.debug(`[sync] match ${matchId}:`, error));
  }

  /** Nothing when the claim changed since, or when nothing is unsent any more: another check took the server's score. */
  private async enterTwoScores(matchId: string, other: ScorerInfo | null, claimThen: ClaimState | null): Promise<void> {
    const changed = await this.exclusively(async () => {
      const entry = await this.tracked.entry(matchId);
      if (entry?.claim !== claimThen || !(await hasUnsent(this.options.db, this.pendingChanges, matchId))) return false;
      await this.tracked.setClaim(matchId, "two-scores", other ?? otherScorer(entry));
      return true;
    });
    if (changed) this.askPerson(matchId);
  }

  /** Says that a person has to choose, unless there turns out to be nothing to choose. */
  private askPerson(matchId: string): void {
    this.readChoice(matchId).then(
      (choice) => choice && this.twoScores$.next(matchId),
      () => this.twoScores$.next(matchId)
    );
  }

  private async readServerRecord(matchId: string, asked?: ScorerInfo): Promise<ServerRecord> {
    return readServerRecord(this.options.db, this.options.client, await this.deviceId, matchId, asked);
  }

  /**
   * The match here becomes the server's, between two actions of the person and with its replications stopped; then
   * scoring is this device's, another one's, or nobody's, as the server says. The claim is `settling` meanwhile, so an
   * interrupted one is finished before anything can be recorded. False, having changed nothing, when the claim changed
   * since or when `may` refuses what is stored here now; by default, anything unsent. A failure while something is still
   * unsent leaves the match as it was.
   */
  private takeServers(
    matchId: string,
    server: ServerRecord,
    claimThen: ClaimState | null,
    may: (local: LocalRecord) => Promise<boolean> | boolean = ({ entries }) => entries.length === 0
  ): Promise<boolean> {
    const { db } = this.options;
    const read = () => readLocalRecord(db, this.pendingChanges, matchId);
    return this.enqueue(async () => {
      try {
        return await this.exclusively(async () => {
          const entry = await this.tracked.entry(matchId);
          if (this.destroyed || entry?.claim !== claimThen || !(await this.isOwn(matchId))) return false;
          await this.stopMatch(matchId);
          const local = await read();
          if (!(await may(local))) return false;
          // Counted as sent, though the server never had them: not lost either.
          if (hasRowsMissingFrom(server.rows, local.rows)) await this.putAside(matchId, "here", local.rows);
          const settling = () => this.tracked.setClaim(matchId, "settling", entry.lostTo);
          try {
            if (mayWriteMatch(entry, this.userId)) {
              // From here on no tab can write it.
              await settling();
              if ((await shownScores(server, await read())) !== (await shownScores(server, local))) {
                await this.tracked.restoreClaim(matchId, entry);
                return false;
              }
            }
            const other = await this.otherThanHere(server.holder);
            // Before the points go: afterwards nothing here tells it any more.
            if (other && claimThen === "lost" && replacesPoints(server.rows, local.rows)) await this.tracked.recordReplaced(matchId);
            const changes = changesToServerRecord(server.rows, local);
            if (changes.size > 0) await settling();
            await takeServerRecord(db, this.pendingChanges, matchId, changes, local.entries);
            // Never claimed here: this device only watched, and didn't lose anything.
            const ours = server.holder.deviceId && !other ? "held" : null;
            await this.tracked.setClaim(matchId, other && claimThen !== null ? "lost" : ours, other);
            this.settled$.next({ matchId, rewritten: changes.size > 0 });
            return true;
          } catch (error) {
            // With nothing unsent left, what is here is put aside or on the server: it is finished later.
            if (await hasUnsent(db, this.pendingChanges, matchId)) await this.tracked.restoreClaim(matchId, entry);
            throw error;
          }
        });
      } finally {
        await this.reconcile(await this.tracked.get());
      }
    });
  }

  /**
   * The two scores of the match as they are now. Null when there is nothing to choose any more: the state here is then up
   * to date. Throws when the server can't be read, or when a choice made before still can't be finished (isSettling).
   */
  async readBothScores(matchId: string): Promise<BothScores | null> {
    await this.finishSettling(matchId);
    const choice = await this.readChoice(matchId);
    if (!choice) return null;
    const { server, local, seen } = choice;
    const incomplete = (await this.syncStates.get(matchId))?.status !== "synced";
    const isFuller = goesFurther(
      completeness(local.rows, server.rows, server.rules),
      completeness(server.rows, local.rows, server.rules)
    );
    // This device may hold scoring already, for a choice interrupted before the end: the score is still the other one's.
    const isOurs = server.holder.deviceId === (await this.deviceId);
    const nobody = { ...server.holder, deviceId: null, userId: null, name: null, deviceLabel: null, claimedAt: null };
    const other = isOurs ? (otherScorer(await this.tracked.entry(matchId)) ?? nobody) : server.holder;
    const [theirs] = server.rows.matches;
    const statusOf = (match = theirs) => (match ? shownMatchStatus({ ...match, match_formats: server.rules }) : "");
    return {
      here: { ...summarize(local.rows), status: statusOf(local.rows.matches[0]), incomplete },
      server: { ...summarize(server.rows), status: statusOf(), holder: other },
      fuller: isFuller && !incomplete ? "here" : "server",
      seen,
    };
  }

  private async isToChoose(matchId: string): Promise<boolean> {
    const entry = await this.tracked.entry(matchId);
    return !this.destroyed && entry?.claim === "two-scores" && entry.userId === this.userId;
  }

  private async readChoice(matchId: string): Promise<Choice | null> {
    for (;;) {
      if (!(await this.isToChoose(matchId))) return null;
      // Already asked to, by the state; from here on it is certain.
      await this.enqueue(() => this.stopMatch(matchId));
      const server = await this.readServerRecord(matchId);
      const isOurs = server.holder.deviceId === (await this.deviceId);
      const choice = await this.exclusively(async () => {
        if (!(await this.isToChoose(matchId))) return null;
        const local = await readLocalRecord(this.options.db, this.pendingChanges, matchId);
        if (!isOurs || !isAnswerLost(server.rows, local)) return { server, local, seen: await shownScores(server, local) };
        await this.haveSent(matchId, server);
        return null;
      });
      if (!choice || unsentWork(server.rows, choice.local).length > 0) return choice;
      // This device already took scoring to keep its score, and the server still has rows of the other one.
      if (isOurs && hasOthersWork(server.rows, choice.local)) return choice;
      // False when something was recorded meanwhile: read again.
      const nothingUnsent = (local: LocalRecord) => unsentWork(server.rows, local).length === 0;
      if (await this.takeServers(matchId, server, "two-scores", nothingUnsent)) return null;
    }
  }

  /** The server has this device's score: what it lacks of it uploads one by one. */
  private async haveSent(matchId: string, server: ServerRecord): Promise<void> {
    await markSent(this.options.db, this.pendingChanges, matchId, server.rows);
    await this.tracked.setClaim(matchId, "held");
    this.settled$.next({ matchId, rewritten: false });
  }

  /**
   * The person keeps one of the two scores, named by `seen` as they saw them; the other one is put aside on this device
   * first. "changed": one of them is not what they saw any more, and none was kept. Throws when the server can't be read
   * or refuses: nothing changed then, on either side, unless this device's score was already put aside (isSettling): any
   * press then goes on with that choice. Stopped at any other point, the match asks again.
   */
  keepScore(matchId: string, side: Side, seen: string): Promise<KeptScore> {
    return shared(this.keeping, matchId, async () => {
      await this.finishSettling(matchId);
      const isKept = side === "server" ? await this.keepServers(matchId, seen) : await this.keepHere(matchId, seen);
      return isKept ? { kind: "kept" } : { kind: "changed", scores: await this.readBothScores(matchId) };
    });
  }

  private async keepServers(matchId: string, seen: string): Promise<boolean> {
    const choice = await this.readChoice(matchId);
    if (choice?.seen !== seen) return false;
    return this.takeServers(matchId, choice.server, "two-scores", async (local) => {
      if ((await shownScores(choice.server, local)) !== seen) return false;
      await this.putAside(matchId, "here", local.rows);
      return true;
    });
  }

  private async keepHere(matchId: string, seen: string): Promise<boolean> {
    const { client } = this.options;
    const deviceId = await this.deviceId;
    // Before the claim: without the function, the other device goes on scoring.
    await checkCanReplace(client, deviceId, matchId);
    const choice = await this.readChoice(matchId);
    if (choice?.seen !== seen) return false;
    const { local } = choice;
    await this.putAside(matchId, "server", choice.server.rows);
    if (!(await this.isToChoose(matchId))) return false;
    if (choice.server.holder.deviceId !== deviceId) {
      const { claimed } = await this.requestClaim(matchId, await this.otherThanHere(choice.server.holder));
      if (!claimed) throw new Error("another device kept scoring");
    }
    let server = await this.readServerRecord(matchId);
    if (server.version !== choice.server.version) return false;
    const { claimedAt } = server.holder;
    const isStillOurs = () => server.holder.deviceId === deviceId && server.holder.claimedAt === claimedAt;
    for (let calls = 0; calls < CALLS_PER_PRESS && isStillOurs(); calls++) {
      await this.checkSession();
      if (!(await this.isToChoose(matchId)) || !(await replaceMatchRecord(client, deviceId, matchId, server, local))) return false;
      server = await this.readServerRecord(matchId);
      if (!isStillOurs()) break;
      if (!hasMoreThan(server.rows, local.rows)) {
        await this.exclusively(() => this.haveSent(matchId, server));
        return true;
      }
      // Written by the other device before the server knew that it doesn't score any more.
      await this.putAside(matchId, "server", withLateRows(choice.server.rows, server.rows, local.rows));
    }
    if (isStillOurs()) throw new Error("the match keeps changing on the server");
    return false;
  }

  /** Resolves once it is stored: only then may anything be removed. */
  private async putAside(matchId: string, side: Side, rows: MatchRecord): Promise<void> {
    if (!this.userId) throw new Error("signed out");
    const record = eachTable((table) => rows[table].map((row) => toDocState(row as RxDocumentData<any>)));
    await this.setAside.add({ match_id: matchId, user_id: this.userId, side, summary: summarize(record), record });
  }

  /** Another tab may have signed out, or in with another account: nothing of this account goes, or is asked, with that session. */
  private async checkSession(): Promise<void> {
    if (!(await hasSession(this.options.client, this.userId))) throw new Error("no session");
  }

  private async sendLooseEvents(matchId: string): Promise<void> {
    const { db, client } = this.options;
    if (!(await this.isOwn(matchId))) return;
    await sendLooseEvents(db, client, this.pendingChanges, matchId, () => this.checkSession());
  }

  /**
   * The match doesn't exist on the server any more, so its score can't go anywhere: after a press, it is put aside and
   * nothing of it waits any more. False when there is nothing to choose here, or when the server has the match after all.
   */
  async putGoneAside(matchId: string): Promise<boolean> {
    const isGone = await this.readServerRecord(matchId).then(() => false, isMatchGone);
    return this.enqueue(() =>
      this.exclusively(async () => {
        if (!isGone || !(await this.isToChoose(matchId))) return false;
        await this.stopMatch(matchId);
        const entries = await this.pendingChanges.ofMatch(matchId);
        await this.putAside(matchId, "here", (await readLocalRecord(this.options.db, this.pendingChanges, matchId)).rows);
        const removed = await this.pendingChanges.removeUnchanged(entries);
        // Something recorded meanwhile, in another tab: it waits, and can be put aside too.
        if (removed.size === entries.length) await this.tracked.remove(matchId);
        return true;
      })
    );
  }

  /**
   * Whether the score of a match lost by this device was replaced by the other one's: before the loss was known (it is
   * noted then), or since. Once true it is noted on the tracked match, where the live page reads it.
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
    // Replacing a score deletes its points as they were; one undone by the scoring device gets a new time instead.
    const deletedAt = new Map((data ?? []).map((row) => [row.id as string, isoToMicros(row.updated_at)]));
    const here = await this.options.db.score_points.storageInstance.findDocumentsById([...deletedAt.keys()], false);
    const replaced = here.some((point) => deletedAt.get(point.id) === isoToMicros(point.updated_at));
    if (replaced) await this.tracked.recordReplaced(matchId, (entry) => entry.claim === "lost");
    return replaced;
  }

  /**
   * Stops tracking a match deleted on the server, unless something of it is still unsent on this device (it stays until
   * it is uploaded, discarded or put aside by a person). Runs on the lifecycle queue, like the other tracked-match
   * writes; the replications stop through the tracked subscription.
   */
  forgetMatch(matchId: string): Promise<void> {
    return this.enqueue(async () => {
      const entry = await this.tracked.entry(matchId);
      if (entry && !(await this.isWaiting(matchId, entry))) await this.tracked.remove(matchId);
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
   * At the start and on every resume: has another device taken over a match this device holds? Can the others be settled?
   * Was the score of a lost match replaced since?
   */
  async checkClaims(): Promise<void> {
    const user = this.user;
    if (!user) return;
    for (const [matchId, { userId, claim }] of Object.entries(await this.tracked.get())) {
      if (userId !== user.id || claim === null) continue;
      if (claim !== "held") {
        // Only what was scored here is asked for: a lost match is taken back by the person, and a choice made for another
        // score isn't a claim. Offline: tried again on the next resume.
        const outcome = await this.trySettling(matchId, claim === "pending-force");
        if (claim === "lost" && outcome === "settled") await this.wasReplaced(matchId).catch(() => false);
        continue;
      }
      try {
        const other = await this.otherThanHere(await this.askHolder(matchId));
        if (other) await this.leave(matchId, other, claim);
      } catch (error) {
        console.debug(`[sync] match ${matchId}: checking the claim failed`, error);
      }
    }
  }

  /** Who scores the match; asked once at a time (the five replications of a match ask together). */
  private askHolder(matchId: string): Promise<ScorerInfo> {
    return shared(this.askingHolder, matchId, () => this.readHolder(matchId));
  }

  /** The same, for a caller that an answer to a question already on its way would mislead. */
  private async readHolder(matchId: string): Promise<ScorerInfo> {
    const deviceId = await this.deviceId;
    return insist(() => getMatchScorer(this.options.client, matchId, deviceId), isClaimForbidden);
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
      this.heard = matches;
      // Another tab may have asked for scoring, one with an older version of the app too, which notes it in no other way.
      for (const exit of this.exits.values()) exit.inDoubt = true;
      void this.enqueue(() => this.reconcile(matches));
    });
    try {
      await runSyncUpgrade(this.options.db, this.tracked, this.pendingChanges, user.id, this.options.client);
    } catch (error) {
      console.warn("[sync] upgrade seeding failed:", error);
    }
    try {
      await this.reviveOldChanges(user.id);
      await this.pruneTracked(user.id);
    } catch (error) {
      console.warn("[sync] going over the tracked matches failed:", error);
    }
    void this.checkClaims().catch((error) => console.warn("[sync] checking the claims failed:", error));
    void this.options.platform.requestPersistentStorage();
  }

  /**
   * Older versions of the app put a score aside as `superseded` changes when another device took scoring. They are unsent
   * work, and so is anything left unsent in a lost match: a person chooses.
   */
  private async reviveOldChanges(userId: string): Promise<void> {
    for (const [matchId, entry] of Object.entries(await this.tracked.get())) {
      if (entry.userId !== userId) continue;
      const isRevived = await this.pendingChanges.reviveSuperseded(matchId);
      if (!isRevived && entry.claim !== "lost") continue;
      if (await hasUnsent(this.options.db, this.pendingChanges, matchId)) {
        await this.tracked.setClaim(matchId, "two-scores", otherScorer(entry));
      }
    }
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
   * Starts replications for the user's tracked matches and stops the others. A match scored without the server is
   * replicated too: its gates let nothing through, and their retries ask who scores it.
   */
  private async reconcile(matches: TrackedMatchMap): Promise<void> {
    const user = this.user;
    if (!user) return;
    const wanted = new Set(
      Object.entries(matches)
        .filter(([, entry]) => entry.userId === user.id && isReplicated(entry))
        .map(([matchId]) => matchId)
    );
    for (const matchId of [...this.matches.keys()]) {
      if (!wanted.has(matchId)) await this.stopMatch(matchId);
    }
    const deviceId = await this.deviceId;
    for (const matchId of wanted) {
      if (this.matches.has(matchId)) continue;
      this.exits.delete(matchId);
      const sync = new MatchSync(matchId, {
        db: this.options.db,
        client: this.options.client,
        pending: this.pendingChanges,
        deviceId,
        userId: user.id,
        claim: this.claimCheck,
        stillHolds: this.stillHolds,
        pullGate: this.pullGate,
        onOtherScorer: (id) => this.onOtherScorer(id),
        onUnreachable: (id) => {
          const exit = this.exits.get(id);
          if (exit) exit.inDoubt = true;
          return this.tracked.recordedWithoutServer(id);
        },
        onSynced: (id) => this.syncStates.set(id, "synced"),
        waitForLeadership: this.options.waitForLeadership ?? true,
        retryTime: this.options.retryTime ?? DEFAULT_RETRY_MS,
      });
      this.matches.set(matchId, sync);
      sync.start();
    }
  }

  /**
   * Tracks the match for this user, unless the tracked entry belongs to another account and
   * something of it is still unsent, or to choose, on this device: that account keeps the match then.
   * Returns whether the match is tracked for this user.
   */
  private async trackFor(matchId: string, userId: string): Promise<boolean> {
    const entry = await this.tracked.entry(matchId);
    if (entry && entry.userId !== userId && (await this.isWaiting(matchId, entry))) return false;
    if (!entry) await markOlderRows(this.options.db, this.pendingChanges, matchId);
    await this.tracked.track(matchId, userId);
    return true;
  }

  /** Whether something of the match is unsent, or a person has to choose. */
  private async isWaiting(matchId: string, { claim }: TrackedMatch): Promise<boolean> {
    return claim === "two-scores" || (await this.pendingChanges.count({ matchId })) > 0;
  }

  private unopenedForTtl(entry: Pick<TrackedMatch, "lastOpenedAt">): boolean {
    // An unreadable date counts as old, so a corrupt entry is pruned rather than kept forever.
    return !(Date.parse(entry.lastOpenedAt) >= Date.now() - TRACKED_MATCH_TTL_MS);
  }

  /** Drops matches unopened for TRACKED_MATCH_TTL_MS once nothing of theirs is unsent. */
  private async pruneTracked(userId: string): Promise<void> {
    for (const [matchId, entry] of Object.entries(await this.tracked.get())) {
      if (entry.userId !== userId || !this.unopenedForTtl(entry)) continue;
      if (await this.isWaiting(matchId, entry)) continue;
      // Opened meanwhile, in this tab or another one: kept.
      await this.tracked.remove(matchId, (current) => this.unopenedForTtl(current));
    }
  }

  private resume(): void {
    this.exits.clear();
    this.reference.reSync();
    for (const sync of this.matches.values()) sync.reSync();
    void this.checkClaims().catch((error) => console.warn("[sync] checking the claims failed:", error));
  }

  /** The push gate: this device's rows don't go beside the ones of another device before a person chose. */
  private readonly claimCheck: ClaimCheck = async (matchId) => {
    if (!(await this.isOwn(matchId))) return false;
    const claimNow = async () => (await this.tracked.entry(matchId))?.claim ?? null;
    const outcome = (await claimNow()) === "pending-force" ? await this.trySettling(matchId) : "settled";
    // Refused: the server has no match this person may score. Each row is then refused with its reason.
    const mayGo = outcome === "refused" || (outcome === "settled" && [null, "held"].includes(await claimNow()));
    return mayGo && this.mayLeave(matchId);
  };

  /**
   * Whether the gate's answer still holds, just before a row leaves. Not with an answer in doubt, nor when another tab
   * changed something of the match that this one, asleep until now, hasn't heard of.
   */
  private readonly stillHolds: ClaimCheck = async (matchId) => {
    const entry = await this.tracked.storedEntry(matchId);
    if (!entry || !isOwnedBy(entry, this.userId) || !isReplicated(entry)) return false;
    const exit = this.exits.get(matchId);
    // Forgotten since (the app came back), unless nothing was asked, nothing being unsent.
    if (exit ? exit.inDoubt : await hasUnsent(this.options.db, this.pendingChanges, matchId)) return false;
    return JSON.stringify(entry) === JSON.stringify(this.heard[matchId]);
  };

  /**
   * The exit rule, whatever the claim and its history say: a row kept on this device only leaves without a press once
   * the server was asked what it has of the match. With the work of another device that this one never took in, nothing
   * leaves and a person chooses. Asked before the first row, then again when the replications start and when the app
   * comes back: in between, the server refuses the other devices. Once it could not be reached, the answer holds only if
   * the server still names this device since the moment it did then. With nothing unsent there is nothing to ask about: a
   * row offered is a copy of the server's, whose download was cut. That says nothing of the next ones, so it isn't kept.
   */
  private async mayLeave(matchId: string): Promise<boolean> {
    if (!this.exits.has(matchId) && !(await hasUnsent(this.options.db, this.pendingChanges, matchId))) return true;
    const kept = this.exits.get(matchId);
    const exit: Exit = kept && !kept.inDoubt ? kept : { answer: this.checkExit(matchId, kept) };
    this.exits.set(matchId, exit);
    const passes = await exit.answer.then(
      (answer) => answer.passes,
      async (error) => {
        console.debug(`[sync] match ${matchId}: what the server has of it isn't known`, error);
        // Still to be confirmed.
        if (kept && this.exits.get(matchId) === exit) this.exits.set(matchId, kept);
        await this.tracked.recordedWithoutServer(matchId);
        return false;
      }
    );
    // Forgotten, or in doubt, meanwhile: that answer is too old.
    if (this.exits.get(matchId) !== exit || exit.inDoubt) return passes && this.mayLeave(matchId);
    if (!passes) this.exits.delete(matchId);
    return passes;
  }

  /** `kept`: the answer from before the server could not be reached. */
  private async checkExit(matchId: string, kept?: Exit): Promise<{ passes: boolean; since: string | null }> {
    const claim = (await this.tracked.entry(matchId))?.claim ?? null;
    const { db, client } = this.options;
    const deviceId = await this.deviceId;
    // Before the rows: a claim made while they are read gives another moment.
    const holder = await this.readHolder(matchId).catch((error) => {
      if (isClaimForbidden(error)) return null;
      throw error;
    });
    const since = holder?.deviceId === deviceId ? holder.claimedAt : null;
    const before = await kept?.answer.catch(() => null);
    if (since && before?.passes && before.since === since) return before;
    if (!(await hasUnknownWork(db, client, this.pendingChanges, deviceId, matchId))) return { passes: true, since };
    if (claim !== null || !(await this.takeOlderCopy(matchId))) {
      await this.enterTwoScores(matchId, holder && (await this.otherThanHere(holder)), claim);
    }
    return { passes: false, since: null };
  }

  /**
   * A match never claimed here, whose rows an older version of the app left: nothing tells which of them it had sent.
   * When the server has every one of them, removed alike, and none is later here, this device recorded nothing that the
   * server lacks: it takes the server's score. False, having changed nothing, otherwise.
   */
  private async takeOlderCopy(matchId: string): Promise<boolean> {
    if (!(await hasUnsent(this.options.db, this.pendingChanges, matchId))) return false;
    const server = await this.readServerRecord(matchId);
    return this.takeServers(matchId, server, null, (local) => isOlderCopy(server.rows, local));
  }

  /**
   * Keeps rows this device doesn't know out of the match until it is known that they aren't another device's: they would
   * end up beside its own, a mix of two scores.
   */
  private readonly pullGate: MatchSyncDeps["pullGate"] = async (matchId, table, rows) => {
    const claimNow = async () => (await this.tracked.entry(matchId))?.claim ?? null;
    const isRefused = (await claimNow()) === "pending-force" && (await this.trySettling(matchId)) === "refused";
    const claim = await claimNow();
    if (claim === "held" || claim === null || isRefused) {
      const isUnsent = (await this.pendingChanges.count({ matchId })) > 0;
      if ((claim === null && !isUnsent) || !(await this.hasNews(table, rows))) return;
      const holder = await this.askHolder(matchId).catch((error) => {
        if (isClaimForbidden(error)) return null; // Deleted on the server: nothing of another device can come in.
        throw error;
      });
      const other = await this.otherThanHere(holder);
      if (claim === "held" && other) await this.leave(matchId, other, claim);
      // The exit rule again, whoever is named: these rows may have been written since it was asked.
      this.exits.delete(matchId);
      const isAlone = await this.mayLeave(matchId);
      // Rows left by an older version of the app (no claim) may be on the server already: their push tells.
      const isWaiting = !isRefused && other && (await this.pendingChanges.count({ matchId, statuses: ["pending"] })) > 0;
      if (isAlone && (await claimNow()) === claim && !isWaiting) return;
    }
    throw new Error(`match ${matchId}: the server's rows wait until it is settled`);
  };

  /** Whether these rows of the server would change something here. */
  private async hasNews(table: MatchCollectionName, rows: Record<string, any>[]): Promise<boolean> {
    const collection = this.options.db[table] as unknown as RxCollection<any>;
    const ofSets = rows.filter((row) => !isLooseEvent(table, row));
    const here = await collection.storageInstance.findDocumentsById(ofSets.map((row) => row.id), true);
    const known = new Map(here.map((row) => [row.id, row]));
    return ofSets.some((row) => !docsEqual(known.get(row.id), toLocalRow(collection, row)));
  }

  private readonly checkingScorer = new Map<string, Promise<void>>();

  /** A row was refused because another device scores the match: one check at a time per match. */
  private onOtherScorer(matchId: string): Promise<void> {
    return shared(this.checkingScorer, matchId, async () => {
      const claim = (await this.tracked.entry(matchId))?.claim ?? null;
      if (claim !== null && claim !== "held") return;
      try {
        const other = await this.otherThanHere(await this.readHolder(matchId));
        if (!other) return;
        this.exits.delete(matchId);
        if (claim) await this.leave(matchId, other, claim);
        else if (!(await this.takeOlderCopy(matchId))) await this.enterTwoScores(matchId, other, claim);
      } catch (error) {
        // Not given up on a guess: the row is sent again, or the next resume tells.
        console.debug(`[sync] match ${matchId}: asking who scores it failed`, error);
      }
    });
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
