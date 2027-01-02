import { toTypedRxJsonSchema, type BulkWriteRow, type RxCollection, type RxDatabase, type RxDocumentData, type WithDeleted } from "rxdb";
import { filter, firstValueFrom, map, of, timeout, type Observable } from "rxjs";
import { storedRows } from "../stored-rows";
import { docsEqual } from "./conflict-handler";
import { WriteRefusedError, type ClassifiedError } from "./errors";
import { toDocState } from "./replication-meta";
import { isoToMicros } from "./timestamps";
import { MATCH_COLLECTIONS, type MatchCollectionName } from "./types";

/** `superseded` is only left by older versions of the app: such an entry becomes pending again when the app starts. */
export type PendingStatus = "pending" | "rejected" | "superseded";

/** One row changed on this device that the server doesn't have yet (or refused). */
export interface PendingChange {
  id: string;
  table_name: MatchCollectionName;
  doc_id: string;
  match_id: string;
  status: PendingStatus;
  attempts: number;
  error_code: string | null;
  error_params: Record<string, string> | null;
  /** The server never accepted this row, so a retry must insert it. */
  never_uploaded: boolean;
  /** Created on this device and not uploaded yet: rows that reference it must wait. */
  is_insert: boolean;
  /** `updated_at` of the row version that was marked. */
  doc_updated_at: string;
  created_at: string;
  updated_at: string;
}

export const pendingChangeSchema = toTypedRxJsonSchema({
  version: 0,
  primaryKey: "id",
  type: "object",
  properties: {
    id: { type: "string", maxLength: 100 },
    table_name: { type: "string", maxLength: 20 },
    doc_id: { type: "string", maxLength: 36 },
    match_id: { type: "string", maxLength: 36 },
    status: { type: "string", enum: ["pending", "rejected", "superseded"], maxLength: 10 },
    attempts: { type: "number", minimum: 0, maximum: 1000000, multipleOf: 1 },
    error_code: { type: ["string", "null"] },
    error_params: { type: ["object", "null"] },
    never_uploaded: { type: "boolean" },
    is_insert: { type: "boolean" },
    doc_updated_at: { type: "string", maxLength: 40 },
    created_at: { type: "string", maxLength: 40 },
    updated_at: { type: "string", maxLength: 40 },
  },
  required: [
    "id",
    "table_name",
    "doc_id",
    "match_id",
    "status",
    "attempts",
    "never_uploaded",
    "is_insert",
    "doc_updated_at",
    "created_at",
    "updated_at",
  ],
  indexes: ["match_id", "status"],
});

export type PendingDoc = { id: string; match_id?: string | null; updated_at?: string };

export interface PendingFilter {
  matchId?: string;
  tables?: readonly MatchCollectionName[];
  statuses?: readonly PendingStatus[];
}

export interface ParentRef {
  table: MatchCollectionName;
  docId: string;
}

export type ParentStatus =
  | { kind: "none" }
  | { kind: "pending"; refs: ParentRef[] }
  | { kind: "rejected"; ref: ParentRef };

/** A pending entry this old whose version never reached the local row comes from a write that failed. */
export const SETTLE_GRACE_MS = 30_000;

/** Rows per lookup and bulk write in `markManyPending`. */
const MARK_CHUNK = 1000;

export const pendingId = (table: MatchCollectionName, docId: string): string => `${table}:${docId}`;

export const matchIdOf = (table: MatchCollectionName, doc: PendingDoc): string =>
  table === "matches" ? doc.id : String(doc.match_id);

function toSelector({ matchId, tables, statuses }: PendingFilter): Record<string, unknown> {
  const selector: Record<string, unknown> = {};
  if (matchId) selector.match_id = matchId;
  if (tables) selector.table_name = { $in: [...tables] };
  if (statuses) selector.status = { $in: [...statuses] };
  return selector;
}

/** A new entry, pending unless `patch` says otherwise. */
const newEntry = (table: MatchCollectionName, doc: PendingDoc, now: string, patch: Partial<PendingChange> = {}): PendingChange => ({
  id: pendingId(table, doc.id),
  table_name: table,
  doc_id: doc.id,
  match_id: matchIdOf(table, doc),
  status: "pending",
  attempts: 0,
  error_code: null,
  error_params: null,
  never_uploaded: false,
  is_insert: false,
  doc_updated_at: doc.updated_at ?? now,
  created_at: now,
  updated_at: now,
  ...patch,
});

export class PendingChanges {
  /** Whether this device may write the match now. Set by the SyncManager, which knows who scores it. */
  mayWrite: (matchId: string) => Promise<boolean> = async () => true;

  constructor(
    readonly collection: RxCollection<PendingChange>,
    private readonly now: () => string = () => new Date().toISOString()
  ) {}

  /**
   * Called by the collection hooks before a row is written on this device: marks it pending, or throws
   * WriteRefusedError when this device may not write the match, which cancels the write. Checked again once marked:
   * a loss of scoring looks for entries after it is noted, so it either sees this one or is seen here.
   */
  async beforeWrite(table: MatchCollectionName, doc: PendingDoc, opts: { insert: boolean } = { insert: false }): Promise<void> {
    const matchId = matchIdOf(table, doc);
    if (!(await this.mayWrite(matchId))) throw new WriteRefusedError("scoring-moved");
    const previous = await this.markPending(table, doc, opts);
    if (await this.mayWrite(matchId)) return;
    await this.unmark(table, doc.id, previous);
    throw new WriteRefusedError("scoring-moved");
  }

  /** Puts the entry of a write that didn't happen back as it was. */
  private async unmark(table: MatchCollectionName, docId: string, previous: PendingChange | null): Promise<void> {
    const entry = await this.collection.findOne(pendingId(table, docId)).exec();
    if (!previous) {
      await entry?.remove();
      return;
    }
    const { status, error_code, error_params, attempts, is_insert, doc_updated_at } = previous;
    await entry?.incrementalModify((data) => ({
      ...data,
      status,
      error_code,
      error_params,
      attempts,
      is_insert,
      doc_updated_at,
    }));
  }

  /** The row has a version the server doesn't have yet. Returns its entry from before, if any. */
  async markPending(
    table: MatchCollectionName,
    doc: PendingDoc,
    opts: { insert: boolean } = { insert: false }
  ): Promise<PendingChange | null> {
    const existing = await this.get(table, doc.id);
    await this.write(table, doc, {
      status: "pending",
      attempts: 0,
      error_code: null,
      error_params: null,
      // Still an insert until it uploads, even if it is edited or removed meanwhile.
      is_insert: opts.insert || existing?.is_insert === true || existing?.never_uploaded === true,
      doc_updated_at: doc.updated_at ?? this.now(),
    });
    return existing;
  }

  /**
   * Marks many rows pending at once (the upgrade marks every local row of its matches): one lookup
   * and a few bulk writes instead of a read and a write per row. A row that already has an entry
   * keeps it as it is (its status and attempts are not reset).
   */
  async markManyPending(items: ReadonlyArray<{ table: MatchCollectionName; doc: PendingDoc }>): Promise<void> {
    for (let start = 0; start < items.length; start += MARK_CHUNK) {
      const chunk = items.slice(start, start + MARK_CHUNK);
      const existing = await this.collection.findByIds(chunk.map(({ table, doc }) => pendingId(table, doc.id))).exec();
      const now = this.now();
      const entries: PendingChange[] = [];
      for (const { table, doc } of chunk) {
        if (!existing.has(pendingId(table, doc.id))) entries.push(newEntry(table, doc, now));
      }
      if (entries.length === 0) continue;
      const { error } = await this.collection.bulkInsert(entries);
      // A conflict means a hook marked that row meanwhile: its entry is the newer one. Anything else
      // is a failed write: throw, so the upgrade runs again at the next start instead of tracking unmarked rows.
      const failed = error.find((writeError) => writeError.status !== 409);
      if (failed) throw new Error(`could not mark ${error.length} row(s) pending (status ${failed.status})`);
    }
  }

  /**
   * A replication reported the row as uploaded. Another version than the one stored, or than the one marked (its write
   * may not have landed yet), leaves the entry pending, but the row now exists on the server: it no longer holds
   * children back. Never "an older one": this device's clock may have been set back in between.
   */
  async onSent(table: MatchCollectionName, doc: PendingDoc): Promise<void> {
    const entry = await this.collection.findOne(pendingId(table, doc.id)).exec();
    if (!entry || entry.status !== "pending") return;
    const [stored] = await this.collection.database.collections[table].storageInstance.findDocumentsById([doc.id], true);
    if (stored && docsEqual(toDocState(stored), doc) && isoToMicros(doc.updated_at) === isoToMicros(entry.doc_updated_at)) {
      await entry.remove();
      return;
    }
    if (!entry.is_insert && !entry.never_uploaded) return;
    await entry.incrementalModify((data) =>
      data.status === "pending" ? { ...data, is_insert: false, never_uploaded: false, updated_at: this.now() } : data
    );
  }

  async reject(
    table: MatchCollectionName,
    doc: PendingDoc,
    error: ClassifiedError,
    opts: { neverUploaded: boolean }
  ): Promise<void> {
    await this.write(table, doc, {
      status: "rejected",
      error_code: error.code,
      error_params: error.params ?? null,
      never_uploaded: opts.neverUploaded,
    });
  }

  /**
   * What older versions of the app put aside when another device took scoring is unsent work like any other. Returns
   * whether there was some.
   */
  async reviveSuperseded(matchId: string): Promise<boolean> {
    const docs = await this.collection.find({ selector: toSelector({ matchId, statuses: ["superseded"] }) }).exec();
    const patch = { status: "pending" as const, attempts: 0, error_code: null, error_params: null, updated_at: this.now() };
    await Promise.all(docs.map((doc) => doc.incrementalPatch(patch)));
    return docs.length > 0;
  }

  /** The server doesn't have the rows of these entries: they are inserted when they are sent. */
  async markNeverUploaded(ids: string[]): Promise<void> {
    const docs = await this.collection.findByIds(ids).exec();
    await Promise.all([...docs.values()].map((doc) => doc.incrementalPatch({ never_uploaded: true })));
  }

  /** Counts a failure that connectivity can't explain; returns the attempts so far. */
  async recordAttempt(table: MatchCollectionName, doc: PendingDoc): Promise<number> {
    const existing = await this.get(table, doc.id);
    const attempts = (existing?.attempts ?? 0) + 1;
    await this.write(table, doc, { status: existing?.status === "rejected" ? "rejected" : "pending", attempts });
    return attempts;
  }

  async isNeverUploaded(table: MatchCollectionName, docId: string): Promise<boolean> {
    return (await this.get(table, docId))?.never_uploaded === true;
  }

  async get(table: MatchCollectionName, docId: string): Promise<PendingChange | null> {
    const doc = await this.collection.findOne(pendingId(table, docId)).exec();
    return doc ? (doc.toJSON() as PendingChange) : null;
  }

  /**
   * Whether these parents block a child row. Only rows the server doesn't have
   * yet block: an unsent or a rejected insert. A pending or rejected update of an uploaded parent doesn't.
   */
  async parentStatus(refs: ParentRef[]): Promise<ParentStatus> {
    if (refs.length === 0) return { kind: "none" };
    const found = await this.collection.findByIds(refs.map((ref) => pendingId(ref.table, ref.docId))).exec();
    const entries = [...found.values()].map((doc) => doc.toJSON() as PendingChange);
    const toRef = (entry: PendingChange): ParentRef => ({ table: entry.table_name, docId: entry.doc_id });
    const notOnServer = (entry: PendingChange) => entry.is_insert || entry.never_uploaded;
    const rejected = entries.find((entry) => entry.status === "rejected" && notOnServer(entry));
    if (rejected) return { kind: "rejected", ref: toRef(rejected) };
    const inserts = entries.filter((entry) => entry.status === "pending" && entry.is_insert);
    return inserts.length > 0 ? { kind: "pending", refs: inserts.map(toRef) } : { kind: "none" };
  }

  /** Resolves true once none of these entries is pending, false after `timeoutMs`. */
  waitUntilSettled(refs: ParentRef[], timeoutMs: number): Promise<boolean> {
    const ids = refs.map((ref) => pendingId(ref.table, ref.docId));
    return firstValueFrom(
      this.collection.find({ selector: { id: { $in: ids }, status: "pending" } }).$.pipe(
        filter((docs) => docs.length === 0),
        map(() => true),
        timeout({ first: timeoutMs, with: () => of(false) })
      )
    );
  }

  /**
   * Called once the table's replication for the match is idle and in sync: removes the `pending` entries whose row
   * (live or removed) is stored as the replication noted it of the server (`noted`). Contents tell, never a time of this
   * device, whose clock may have been moved: a row that differs is unsent, however old its entry.
   *
   * An entry marked for another version than the one stored is kept for SETTLE_GRACE_MS: its write may be on its way
   * (the hook runs before the write). After that the write failed, or the server's version took the row's place.
   *
   * Returns in how many ms the first of those passes the grace (null: none kept for it). The caller checks again then:
   * a write lost when the app was closed leaves an entry that nothing else clears once the rest of the match is uploaded.
   */
  async clearSettled(
    db: RxDatabase<any>,
    matchId: string,
    table: MatchCollectionName,
    noted: (docIds: string[]) => Promise<Map<string, WithDeleted<any>>>
  ): Promise<number | null> {
    const entries = await this.collection.find({ selector: { match_id: matchId, table_name: table, status: "pending" } }).exec();
    if (entries.length === 0) return null;
    const ids = entries.map((entry) => entry.doc_id);
    const rows: RxDocumentData<any>[] = await db.collections[table].storageInstance.findDocumentsById(ids, true);
    const local = new Map(rows.map((row) => [row.id as string, row]));
    const onServer = await noted(ids);
    const now = Date.parse(this.now());
    const settled: typeof entries = [];
    const graceEnds: number[] = [];
    for (const entry of entries) {
      const row = local.get(entry.doc_id);
      if (row && !docsEqual(toDocState(row), onServer.get(entry.doc_id))) continue;
      const hasLanded = row && isoToMicros(row.updated_at) === isoToMicros(entry.doc_updated_at);
      const graceEndsIn = Date.parse(entry.updated_at) + SETTLE_GRACE_MS - now;
      // Marked later than now, by more than the grace: the clock was set back since.
      const isRecent = graceEndsIn >= 0 && graceEndsIn <= 2 * SETTLE_GRACE_MS;
      if (hasLanded || !isRecent) settled.push(entry);
      else graceEnds.push(graceEndsIn);
    }
    // An entry marked again meanwhile no longer matches its read revision: bulkRemove leaves it.
    if (settled.length > 0) await this.collection.bulkRemove(settled);
    return graceEnds.length > 0 ? Math.min(...graceEnds) : null;
  }

  async list(filter: PendingFilter = {}): Promise<PendingChange[]> {
    const docs = await this.collection.find({ selector: toSelector(filter) }).exec();
    return docs.map((doc) => doc.toJSON() as PendingChange);
  }

  /** Every entry of the match, read from storage like `withStatus`. */
  ofMatch(matchId: string): Promise<RxDocumentData<PendingChange>[]> {
    return storedRows(this.collection, { match_id: matchId });
  }

  /**
   * The entries among these ids that have this status, read from storage (not RxDB's document cache,
   * which can lag behind another tab's write). Their revision guards removeUnchanged: a rejected row
   * edited meanwhile turns its entry pending.
   */
  async withStatus(ids: string[], status: PendingStatus): Promise<RxDocumentData<PendingChange>[]> {
    if (ids.length === 0) return [];
    const stored = await this.collection.storageInstance.findDocumentsById(ids, false);
    return stored.filter((entry) => entry.status === status);
  }

  /** Which of these rows have an entry (with this status), read from storage like `withStatus`. */
  async listedAmong(table: MatchCollectionName, docIds: string[], status?: PendingStatus): Promise<Set<string>> {
    const ids = docIds.map((docId) => pendingId(table, docId));
    const entries = status ? await this.withStatus(ids, status) : await this.collection.storageInstance.findDocumentsById(ids, false);
    return new Set(entries.map((entry) => entry.doc_id));
  }

  /**
   * Deletes these entries unless they changed since they were read (the write is checked against the
   * revision read). Returns the ids removed.
   */
  async removeUnchanged(entries: RxDocumentData<PendingChange>[]): Promise<Set<string>> {
    if (entries.length === 0) return new Set();
    // The wrapped storage instance sets `_rev` and `_meta.lwt`; the collection sees the removal (counts update).
    const result = await this.collection.storageInstance.bulkWrite(
      entries.map((previous) => ({ previous, document: { ...previous, _deleted: true } })),
      "sync-discard-entries"
    );
    const failed = new Set(result.error.map((error) => error.documentId));
    return new Set(entries.map((entry) => entry.id).filter((id) => !failed.has(id)));
  }

  /**
   * The server has all these rows, in these versions (`updated_at` by entry id): the bulk form of `onSent`. The entry
   * of a row edited since then stays, but the row exists on the server now. One storage write; an entry written
   * meanwhile is left as it is.
   */
  async uploadedTogether(versions: ReadonlyMap<string, string>): Promise<void> {
    const entries = await this.collection.storageInstance.findDocumentsById([...versions.keys()], false);
    if (entries.length === 0) return;
    const now = this.now();
    const rows: BulkWriteRow<PendingChange>[] = entries.map((previous) => {
      const sent = isoToMicros(versions.get(previous.id)) === isoToMicros(previous.doc_updated_at);
      const document = sent
        ? { ...previous, _deleted: true }
        : { ...previous, status: "pending" as const, is_insert: false, never_uploaded: false, updated_at: now };
      return { previous, document };
    });
    const { error } = await this.collection.storageInstance.bulkWrite(rows, "sync-uploaded-together");
    const failed = error.find((writeError) => writeError.status !== 409);
    if (failed) throw new Error(`could not write ${error.length} pending entries (status ${failed.status})`);
  }

  count(filter: PendingFilter = {}): Promise<number> {
    return this.collection.count({ selector: toSelector(filter) }).exec();
  }

  count$(filter: PendingFilter = {}): Observable<number> {
    return this.collection.count({ selector: toSelector(filter) }).$;
  }

  all$(): Observable<PendingChange[]> {
    return this.collection.find().$.pipe(map((docs) => docs.map((doc) => doc.toJSON() as PendingChange)));
  }

  /**
   * Re-queues rejected rows, removed ones included.
   * Parents go first: a child queued while its rejected parent still waits would be
   * rejected again at once as `parent_rejected`. An entry whose row is gone from this device entirely
   * (neither live nor removed) is dropped with a warning: there is nothing left to upload.
   */
  async retryRejected(db: RxDatabase<any>, matchId?: string): Promise<number> {
    const entries = (await this.collection.find({ selector: toSelector({ matchId, statuses: ["rejected"] }) }).exec()).sort(
      (a, b) => MATCH_COLLECTIONS.indexOf(a.table_name) - MATCH_COLLECTIONS.indexOf(b.table_name)
    );
    let retried = 0;
    for (const entry of entries) {
      const collection = db.collections[entry.table_name];
      const [stored] = await collection.storageInstance.findDocumentsById([entry.doc_id], true);
      if (!stored) {
        console.warn(`[sync] ${entry.table_name} ${entry.doc_id}: the rejected row is gone from this device, dropping its entry`);
        await this.collection.bulkRemove([entry]);
      } else if (await this.retryRow(collection, entry.toJSON() as PendingChange, stored)) {
        retried += 1;
      }
    }
    return retried;
  }

  /**
   * Writes a new revision of the row, so the replication pushes it again. Through the storage instance (which sets
   * `_rev` and `_meta`, as `bulkRemove` does): RxDB documents can't be edited once deleted, and nothing new is
   * recorded, so the hooks' rule on who may write doesn't apply. The entry is marked pending here.
   */
  private async retryRow(
    collection: RxCollection<any>,
    entry: PendingChange,
    previous: RxDocumentData<any>
  ): Promise<boolean> {
    const document = { ...previous, updated_at: this.now() };
    await this.markPending(entry.table_name, document);
    const result = await collection.storageInstance.bulkWrite([{ previous, document }], "sync-retry");
    if (result.error.length === 0) return true;
    // Written meanwhile: put the entry back as it was, so the user can retry again.
    const { status, error_code, error_params, attempts, doc_updated_at } = entry;
    await this.write(entry.table_name, document, { status, error_code, error_params, attempts, doc_updated_at });
    return false;
  }

  private async write(table: MatchCollectionName, doc: PendingDoc, patch: Partial<PendingChange>): Promise<void> {
    const id = pendingId(table, doc.id);
    const now = this.now();
    // An entry removed since it was read (its row was just uploaded) is made anew: patched, it would stay removed.
    const apply = (data: WithDeleted<PendingChange>): WithDeleted<PendingChange> => {
      if (data._deleted) return { ...newEntry(table, doc, now, patch), _deleted: false };
      return { ...data, ...patch, updated_at: now };
    };
    const existing = await this.collection.findOne(id).exec();
    if (existing) {
      await existing.incrementalModify(apply);
      return;
    }
    try {
      await this.collection.insert(newEntry(table, doc, now, patch));
    } catch (error) {
      // Written concurrently by another hook call: patch that entry instead.
      const again = await this.collection.findOne(id).exec();
      if (!again) throw error;
      await again.incrementalModify(apply);
    }
  }
}

/** Every local write of match data is checked and marked pending. Replication writes bypass hooks. */
export function installPendingHooks(db: RxDatabase<any>, pending: PendingChanges): void {
  for (const table of MATCH_COLLECTIONS) {
    const collection = db.collections[table];
    collection.preInsert((data: PendingDoc) => pending.beforeWrite(table, data, { insert: true }), false);
    collection.preSave((data: PendingDoc) => pending.beforeWrite(table, data), false);
    collection.preRemove((data: PendingDoc) => pending.beforeWrite(table, data), false);
  }
}
