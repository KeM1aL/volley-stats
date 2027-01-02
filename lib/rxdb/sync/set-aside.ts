import { nativeSha256 } from "rxdb";
import { map, type Observable } from "rxjs";
import type { LocalDatabase } from "../collections";
import { modifyLocal } from "../local-doc";
import type { MatchRecord, ScoreSummary, Side } from "./match-record";

/** A score that was not kept: every row of the match on that side, removed ones included, as it was stored. */
export interface SetAsideScore {
  id: string;
  match_id: string;
  /** The account that chose, and that can save the file. */
  user_id: string;
  /** Whose score it was: this device's ("here"), or the one on the server. */
  side: Side;
  at: string;
  summary: ScoreSummary;
  record: MatchRecord;
}

/** What the list shows of it, without its rows. */
export type SetAsideEntry = Omit<SetAsideScore, "record">;

const LIST_ID = "set-aside";
const docId = (id: string) => `${LIST_ID}-${id}`;
type ListDoc = { scores: SetAsideEntry[] };

/**
 * The scores that were not kept, on this device only. The app never removes one. They are local documents of the
 * database, not a collection: RxDB's free edition allows no 14th one, and a local document has no schema to migrate.
 * One document per score with its rows, and one with the list.
 */
export class SetAsideScores {
  constructor(private readonly db: LocalDatabase) {}

  /** Resolves once it is stored. The same score of a match put aside twice is stored once. */
  async add(score: Omit<SetAsideScore, "id" | "at">): Promise<void> {
    const id = await nativeSha256(`${score.match_id}/${score.side}/${JSON.stringify(score.record)}`);
    const stored: SetAsideScore = { id, at: new Date().toISOString(), ...score };
    await modifyLocal<SetAsideScore | Record<string, never>>(this.db, docId(id), {}, (data) => ("record" in data ? data : stored));
    const { record: _record, ...entry } = stored;
    await modifyLocal<ListDoc>(this.db, LIST_ID, { scores: [] }, (data) =>
      data.scores.some((known) => known.id === id) ? data : { ...data, scores: [...data.scores, entry] }
    );
  }

  /** The scores put aside on this device, whichever account chose. */
  list$(): Observable<SetAsideEntry[]> {
    return this.db.getLocal$<ListDoc>(LIST_ID).pipe(map((doc) => (doc ? (doc.toJSON().data as ListDoc).scores : [])));
  }

  async list(): Promise<SetAsideEntry[]> {
    const doc = await this.db.getLocal<ListDoc>(LIST_ID);
    return doc ? (doc.toJSON().data as ListDoc).scores : [];
  }

  /** The whole of it: what the saved file holds. */
  async get(id: string): Promise<SetAsideScore | null> {
    const doc = await this.db.getLocal<SetAsideScore>(docId(id));
    return doc ? (doc.toJSON().data as SetAsideScore) : null;
  }
}
