import type { LocalDatabase } from "../collections";
import { map, type Observable } from "rxjs";
import type { ScorerInfo } from "./scorer-claim";

/**
 * This device's right to score a match:
 * - `held`: the server named this device, and the match was read from the server since;
 * - `pending-force`: scored without reaching the server (the name is the stored value of older versions, which
 *   forced the claim here). Settled with the server's record before anything is uploaded;
 * - `settling`: one of the two records is replacing the other on this device;
 * - `lost`: another device scores the match, this one only shows it.
 */
export type ClaimState = "held" | "pending-force" | "settling" | "lost";

/** A match this device syncs (it opened it), shared by every tab. */
export interface TrackedMatch {
  userId: string;
  /** null: never claimed (just opened, or seeded by the upgrade): read-only, but its unsent rows upload. */
  claim: ClaimState | null;
  lastOpenedAt: string;
  lostTo: ScorerInfo | null;
  /**
   * Held with a record made without the server, or kept over another device's, that isn't all uploaded yet. If scoring
   * is lost meanwhile, the match is settled again instead of waiting for the person: the server only has a part of it.
   */
  unsentRecord?: true;
  /** Another device's record replaced this one's; until this device holds scoring again. */
  replaced?: true;
}

/**
 * The one rule on writing match data, checked by the hooks every local write goes through. A match this device doesn't
 * track isn't shared with another device.
 */
export function mayWriteMatch(entry: TrackedMatch | null): boolean {
  return !entry || entry.claim === "held" || entry.claim === "pending-force";
}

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

  track(matchId: string, userId: string, now: string = new Date().toISOString()): Promise<void> {
    return this.modify((matches) => {
      const previous = matches[matchId];
      const entry = previous?.userId === userId ? previous : { userId, claim: null, lostTo: null };
      return { ...matches, [matchId]: { ...entry, lastOpenedAt: now } };
    });
  }

  setClaim(
    matchId: string,
    claim: ClaimState,
    lostTo: ScorerInfo | null = null,
    { unsentRecord = false }: { unsentRecord?: boolean } = {}
  ): Promise<void> {
    return this.change(matchId, ({ unsentRecord: _previous, replaced, ...entry }) => ({
      ...entry,
      claim,
      lostTo,
      ...(claim === "lost" && replaced ? { replaced } : {}),
      ...(unsentRecord ? { unsentRecord: true } : {}),
    }));
  }

  /**
   * This device records the match without reaching the server, so another one may record it too: they are compared
   * before anything uploads. Only a claim among `from` changes, in one step.
   */
  recordedWithoutServer(matchId: string, from: ReadonlyArray<ClaimState | null> = ["held"]): Promise<void> {
    return this.change(matchId, (entry) => {
      if (!from.includes(entry.claim)) return entry;
      const { unsentRecord: _implied, ...rest } = entry;
      return { ...rest, claim: "pending-force", lostTo: null };
    });
  }

  /** The rows of another device's record are about to take the place of this one's. */
  recordReplaced(matchId: string): Promise<void> {
    return this.change(matchId, (entry) => ({ ...entry, replaced: true }));
  }

  /** Everything this device recorded of the match is on the server. */
  recordUploaded(matchId: string): Promise<void> {
    return this.change(matchId, ({ unsentRecord: _uploaded, ...entry }) => entry);
  }

  private change(matchId: string, change: (entry: TrackedMatch) => TrackedMatch): Promise<void> {
    return this.modify((matches) => {
      const entry = matches[matchId];
      const changed = entry && change(entry);
      return changed === entry ? matches : { ...matches, [matchId]: changed };
    });
  }

  remove(matchId: string): Promise<void> {
    return this.modify((matches) => {
      const { [matchId]: _removed, ...rest } = matches;
      return rest;
    });
  }

  /**
   * Read-modify-write, serialized within this tab. Nothing is written when `change` returns the same map: every write
   * makes the sync and the live page go over the matches again.
   */
  private modify(change: (matches: TrackedMatchMap) => TrackedMatchMap): Promise<void> {
    const run = async () => {
      let doc = await this.db.getLocal<TrackedDoc>(DOC_ID);
      if (!doc) {
        try {
          // insertLocal, not upsertLocal: upsert overwrites a list another tab just created.
          await this.db.insertLocal<TrackedDoc>(DOC_ID, { matches: change({}) });
          return;
        } catch (err) {
          if ((err as { status?: number })?.status !== 409) throw err;
          doc = await this.db.getLocal<TrackedDoc>(DOC_ID);
          if (!doc) throw err;
        }
      }
      const current: TrackedMatchMap = doc.toJSON().data.matches ?? {};
      if (change(current) === current) return;
      await doc.incrementalModify((data: TrackedDoc) => ({ ...data, matches: change({ ...data.matches }) }));
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }
}
