import type { LocalDatabase } from "../collections";
import { map, type Observable } from "rxjs";
import { goesFurther, type Completeness } from "./match-record";
import type { ScorerInfo } from "./scorer-claim";

/**
 * This device's right to score a match:
 * - `held`: the server named this device, and the match was read from the server since;
 * - `pending-force`: scored without reaching the server (the name is the stored value of older versions, which
 *   forced the claim here), or being uploaded whole over another record. The replications wait until it is settled;
 * - `settling`: the server's record is replacing the one on this device;
 * - `lost`: another device scores the match, this one only shows it.
 */
export type ClaimState = "held" | "pending-force" | "settling" | "lost";

/** A match this device syncs (it opened it), shared by every tab. */
export interface TrackedMatch {
  userId: string;
  /** null: never claimed (just opened, or seeded by the upgrade): read-only, but its unsent rows upload. */
  claim: ClaimState | null;
  lastOpenedAt: string;
  /**
   * Who scores a `lost` match. On a `pending-force` one: another device does, this one no longer takes scoring from it by
   * itself, and the person has to decide.
   */
  lostTo: ScorerInfo | null;
  /**
   * Held with a record made without the server, or kept over another device's, that isn't all uploaded yet. If scoring
   * is lost meanwhile, the match is settled again instead of waiting for the person: the server only has a part of it.
   */
  unsentRecord?: true;
  /** Another device's record replaced this one's; until this device holds scoring again. */
  replaced?: true;
  /**
   * This device's record was chosen over another one, which goes as far as `over`, under this claim, and the server may
   * have taken it already (an answer that was lost). What is left goes the same way, whole, not row by row; and the choice
   * stands as long as nobody else scored and this record still goes further, whatever the server has by then.
   */
  replacing?: { claimedAt: string | null; over: Completeness };
  /**
   * The furthest record of the server this device asked to take scoring over by itself, how many times, and the claim
   * it last did it from (when it was made). Written before the server is asked, so a lost answer counts too.
   */
  tookOver?: { record: Completeness; times: number; from: string | null };
}

/**
 * The one rule on writing match data, checked by the hooks every local write goes through. A match this device doesn't
 * track isn't shared with another device.
 */
export function mayWriteMatch(entry: TrackedMatch | null): boolean {
  return !entry || entry.claim === "held" || entry.claim === "pending-force";
}

/** How many times a device takes scoring by itself over one same record: once, and again if that didn't get through. */
export const MAX_TAKEOVERS_OF_A_RECORD = 3;

/**
 * Whether this device may take scoring by itself over this record of the server, which goes less far than its own.
 * Each time it must go further than the last one, a few tries apart, so two devices can't take scoring from each other
 * for ever: records only grow when somebody scores. Past that, the person decides. `from`: when the other device got
 * scoring. If the last request left that as it was, it never got through, and is sent again.
 */
export function mayTakeOverByItself({ tookOver }: TrackedMatch, record: Completeness, from: string | null): boolean {
  if (!tookOver || goesFurther(record, tookOver.record) || tookOver.times < MAX_TAKEOVERS_OF_A_RECORD) return true;
  return askedFrom(tookOver, from);
}

const askedFrom = (tookOver: NonNullable<TrackedMatch["tookOver"]>, from: string | null): boolean =>
  from !== null && tookOver.from === from;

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
    return this.change(matchId, ({ unsentRecord: _previous, replaced, replacing: _done, ...entry }) => ({
      ...entry,
      claim,
      lostTo,
      ...(claim !== "held" && replaced ? { replaced } : {}),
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

  /**
   * This device's record is kept and about to replace the other one. It can go on being written: until the server took
   * it, the match is scored without the server, as before.
   */
  replaceRecord(matchId: string, replacing: NonNullable<TrackedMatch["replacing"]>): Promise<void> {
    return this.change(matchId, ({ replaced: _replaced, ...entry }) => ({
      ...entry,
      claim: "pending-force",
      lostTo: null,
      replacing,
    }));
  }

  /** Scored here and by `holder`: this device took scoring by itself often enough, the person decides. */
  leftToPerson(matchId: string, holder: ScorerInfo): Promise<void> {
    return this.change(matchId, (entry) => (entry.claim === "pending-force" ? { ...entry, lostTo: holder } : entry));
  }

  /** This device is about to take scoring by itself from the one whose record goes this far, and that got it at `from`. */
  takingOver(matchId: string, record: Completeness, from: string | null): Promise<void> {
    return this.change(matchId, (entry) => {
      const { tookOver } = entry;
      if (!tookOver || goesFurther(record, tookOver.record)) return { ...entry, tookOver: { record, times: 1, from } };
      if (askedFrom(tookOver, from)) return entry;
      return { ...entry, tookOver: { ...tookOver, times: tookOver.times + 1, from } };
    });
  }

  /** Another device's record took the place of this one's, or is about to, if `when` still holds of the match. */
  recordReplaced(matchId: string, when: (entry: TrackedMatch) => boolean = () => true): Promise<void> {
    return this.change(matchId, (entry) => (!entry.replaced && when(entry) ? { ...entry, replaced: true } : entry));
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

  /** Stops tracking the match, if `when` still holds of its entry. */
  remove(matchId: string, when: (entry: TrackedMatch) => boolean = () => true): Promise<void> {
    return this.modify((matches) => {
      if (!matches[matchId] || !when(matches[matchId])) return matches;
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
