import type { RxDatabase } from "rxdb";
import { getLocalDocStateByParent } from "rxdb/plugins/local-documents";
import { map, type Observable } from "rxjs";
import type { LocalDatabase } from "../collections";
import { modifyLocal } from "../local-doc";
import type { ScorerInfo } from "./scorer-claim";

/**
 * This device's right to score a match:
 * - `held`: the server named this device, and nobody else scored the match since what is stored here;
 * - `pending-force`: scored without reaching the server, so who scores isn't known yet (the name is the stored value of
 *   older versions, which forced the claim here);
 * - `settling`: the match here is becoming the server's. Nothing can be written;
 * - `lost`: another device scores the match, and nothing is unsent here. This one only shows it;
 * - `two-scores`: something is unsent here, and another device scores, or scored, the match. Scoring goes on, but nothing
 *   is sent and nothing comes in until a person chooses one of the two scores.
 */
export type ClaimState = "held" | "pending-force" | "settling" | "lost" | "two-scores";

/** A match this device syncs (it opened it), shared by every tab. */
export interface TrackedMatch {
  userId: string;
  /** null: never claimed (just opened, or seeded by the upgrade): read-only, but its unsent rows upload. */
  claim: ClaimState | null;
  lastOpenedAt: string;
  /** Who scores a `lost` match, or recorded the other score of a `two-scores` one (null: not known). */
  lostTo: ScorerInfo | null;
  /**
   * This device asked for scoring, noted before the request leaves: until the answer was acted on, the server may name
   * this device without it knowing. `over`: the device named then, which scoring was taken from (null: nobody).
   */
  asking?: { over: ScorerInfo | null };
  /** Another device's score took the place of this one's; until this device holds scoring again. */
  replaced?: true;
}

const WRITABLE: ReadonlyArray<ClaimState | null> = ["held", "pending-force", "two-scores"];
/** Another device's rows and this one's may not meet in these states. */
const REPLICATED: ReadonlyArray<ClaimState | null> = [null, "held", "pending-force"];

/** Whether the match is this account's here. Another one only gets it once nothing of it is unsent. */
export const isOwnedBy = (entry: TrackedMatch | null, userId: string | null): boolean =>
  !entry || userId === null || entry.userId === userId;

/**
 * The one rule on writing match data, checked by the hooks every local write goes through. A match this device doesn't
 * track isn't shared with another device.
 */
export const mayWriteMatch = (entry: TrackedMatch | null, userId: string | null): boolean =>
  !entry || (isOwnedBy(entry, userId) && WRITABLE.includes(entry.claim));

/** Whether the match's rows are sent and received. */
export const isReplicated = (entry: TrackedMatch): boolean => REPLICATED.includes(entry.claim);

export type TrackedMatchMap = Record<string, TrackedMatch>;

/** A match leaves the list this long after it was last opened, once nothing is unsent. */
export const TRACKED_MATCH_TTL_MS = 14 * 24 * 60 * 60 * 1000;

const DOC_ID = "tracked-matches";
type TrackedDoc = { matches: TrackedMatchMap };

export class TrackedMatches {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly db: LocalDatabase) {}

  async get(): Promise<TrackedMatchMap> {
    const doc = await this.db.getLocal<TrackedDoc>(DOC_ID);
    return doc ? { ...doc.toJSON().data.matches } : {};
  }

  get$(): Observable<TrackedMatchMap> {
    return this.db.getLocal$<TrackedDoc>(DOC_ID).pipe(map((doc) => (doc ? { ...doc.toJSON().data.matches } : {})));
  }

  async entry(matchId: string): Promise<TrackedMatch | null> {
    return (await this.get())[matchId] ?? null;
  }

  /** The same, read from storage: a tab that slept, or is a moment behind, only has an older one in memory. */
  async storedEntry(matchId: string): Promise<TrackedMatch | null> {
    const { storageInstance } = await getLocalDocStateByParent(this.db as unknown as RxDatabase);
    const [stored] = await storageInstance.findDocumentsById([DOC_ID], false);
    return (stored?.data as TrackedDoc | undefined)?.matches[matchId] ?? null;
  }

  track(matchId: string, userId: string, now: string = new Date().toISOString()): Promise<void> {
    return this.modify((matches) => {
      const previous = matches[matchId];
      const entry = previous?.userId === userId ? previous : { userId, claim: null, lostTo: null };
      return { ...matches, [matchId]: { ...entry, lastOpenedAt: now } };
    });
  }

  setClaim(matchId: string, claim: ClaimState | null, lostTo: ScorerInfo | null = null): Promise<void> {
    return this.change(matchId, ({ userId, lastOpenedAt, replaced, asking }) => ({
      userId,
      lastOpenedAt,
      claim,
      lostTo,
      ...(claim !== "held" && replaced ? { replaced } : {}),
      // Any other claim is what came of the answer.
      ...(claim === "settling" && asking ? { asking } : {}),
    }));
  }

  /** Puts the claim back as it was in this entry, after `settling`: what was asked is still noted. */
  restoreClaim(matchId: string, { claim, lostTo }: TrackedMatch): Promise<void> {
    return this.change(matchId, (entry) => ({ ...entry, claim, lostTo }));
  }

  /** Before scoring is asked for. A name noted stays: that device may be the one it was taken from. */
  noteAsking(matchId: string, over: ScorerInfo | null): Promise<void> {
    return this.change(matchId, (entry) => {
      // Asking again for what this device holds tells nothing; asking to take it from another one says it doesn't.
      if (entry.claim === "held" && !over) return entry;
      const claim = entry.claim === "held" ? "pending-force" : entry.claim;
      return { ...entry, claim, asking: { over: over ?? entry.asking?.over ?? null } };
    });
  }

  /**
   * This device records the match without reaching the server, so another one may record it too: who scores is asked
   * before anything uploads. Only a claim among `from` changes, in one step.
   */
  recordedWithoutServer(matchId: string, from: ReadonlyArray<ClaimState | null> = ["held"]): Promise<void> {
    return this.change(matchId, (entry) =>
      from.includes(entry.claim) ? { ...entry, claim: "pending-force", lostTo: null } : entry
    );
  }

  /** Another device's score took the place of this one's, or is about to, if `when` still holds of the match. */
  recordReplaced(matchId: string, when: (entry: TrackedMatch) => boolean = () => true): Promise<void> {
    return this.change(matchId, (entry) => (!entry.replaced && when(entry) ? { ...entry, replaced: true } : entry));
  }

  private change(matchId: string, change: (entry: TrackedMatch) => TrackedMatch): Promise<void> {
    return this.modify((matches) => {
      const entry = matches[matchId];
      const changed = entry && change(entry);
      // Every write makes the sync and the live page go over the matches again.
      return JSON.stringify(changed) === JSON.stringify(entry) ? matches : { ...matches, [matchId]: changed };
    });
  }

  /** Stops tracking the match, if `when` still holds of its entry. */
  remove(matchId: string, when: (entry: TrackedMatch) => boolean = () => true): Promise<void> {
    return this.modify((matches) => {
      if (!matches[matchId] || !when(matches[matchId])) return matches;
      const { [matchId]: _removed, ...rest } = matches;
      return rest;
    });
  }

  /** Read-modify-write, serialized within this tab. */
  private modify(change: (matches: TrackedMatchMap) => TrackedMatchMap): Promise<void> {
    const run = () =>
      modifyLocal<TrackedDoc>(this.db, DOC_ID, { matches: {} }, (data) => {
        const current = data.matches ?? {};
        const matches = change(current);
        return matches === current ? data : { ...data, matches };
      });
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }
}
