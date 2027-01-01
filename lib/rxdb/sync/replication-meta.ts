import {
  createRevision,
  flatCloneDocWithMeta,
  getComposedPrimaryKeyOfDocumentData,
  getDefaultRevision,
  getRxReplicationMetaInstanceSchema,
  hasEncryption,
  now,
  overwritable,
  type BulkWriteRow,
  type RxCollection,
  type RxDocumentData,
  type RxStorageInstance,
  type RxStorageReplicationMeta,
  type WithDeleted,
} from "rxdb";
import type { LocalDatabase } from "../collections";

type MetaDoc = RxStorageReplicationMeta<any, unknown>;
type MetaInstance = RxStorageInstance<MetaDoc, any, any>;

/** Strips RxDB's bookkeeping fields, as the upstream does before comparing with the assumed master. */
export function toDocState(doc: RxDocumentData<any>): WithDeleted<any> {
  const { _meta: _m, _rev: _r, _attachments: _a, ...state } = doc;
  return state as WithDeleted<any>;
}

/**
 * Opens the storage where RxDB keeps, per row, the "assumed master state": the server's version this device last knew.
 * It is the one RxReplicationState opens for this collection and identifier (plugins/replication/index.ts), so the
 * replication must be stopped while it is written.
 */
async function withMetaInstance<T>(
  db: LocalDatabase,
  collection: RxCollection<any>,
  replicationIdentifier: string,
  work: (instance: MetaInstance, metaId: (docId: string) => string) => Promise<T>
): Promise<T> {
  const collectionName =
    "rx-replication-meta-" + (await db.hashFunction([collection.name, replicationIdentifier].join("-")));
  const schema = getRxReplicationMetaInstanceSchema<any, unknown>(
    collection.schema.jsonSchema,
    hasEncryption(collection.schema.jsonSchema)
  );
  const instance = await db.storage.createStorageInstance<MetaDoc>({
    databaseName: db.name,
    collectionName,
    databaseInstanceToken: db.token,
    multiInstance: db.multiInstance,
    options: {},
    schema,
    password: db.password,
    devMode: overwritable.isDevMode(),
  });
  try {
    return await work(instance, (docId) =>
      getComposedPrimaryKeyOfDocumentData(schema, { itemId: docId, isCheckpoint: "0" })
    );
  } finally {
    await instance.close();
  }
}

/**
 * For a running replication: writes again, unchanged, what is known of the server's version of this row. RxDB notes
 * every row a push doesn't return as a conflict as the server's version, a refused one too; it prepared that note
 * before the push, from the revision replaced here, so its write fails and is skipped (persistToMaster).
 */
export async function keepAssumedState(instance: RxStorageInstance<RxStorageReplicationMeta<any, any>, any, any>, docId: string): Promise<void> {
  const id = getComposedPrimaryKeyOfDocumentData(instance.schema, { itemId: docId, isCheckpoint: "0" });
  const [previous] = await instance.findDocumentsById([id], true);
  if (!previous) return;
  const document = flatCloneDocWithMeta(previous);
  document._meta.lwt = now();
  document._rev = createRevision("refused", previous);
  const { error } = await instance.bulkWrite([{ previous, document }], "sync-keep-assumed-state");
  // Written meanwhile by a pull: RxDB's note fails just the same.
  const failed = error.find((writeError) => writeError.status !== 409);
  if (failed) throw new Error(`could not keep the replication state of ${docId} (status ${failed.status})`);
}

/** For a running replication: the server's version this device last knew of these rows (absent: it never knew one). */
export async function readNotedStates(instance: RxStorageInstance<RxStorageReplicationMeta<any, any>, any, any>, ids: string[]): Promise<Map<string, WithDeleted<any>>> {
  const metaId = (itemId: string) => getComposedPrimaryKeyOfDocumentData(instance.schema, { itemId, isCheckpoint: "0" });
  const found = await instance.findDocumentsById(ids.map(metaId), true);
  return new Map(found.map((meta) => [meta.itemId, meta.docData as WithDeleted<any>]));
}

/** The same for a stopped one. */
export async function readAssumedStates(
  db: LocalDatabase,
  collection: RxCollection<any>,
  replicationIdentifier: string,
  ids: string[]
): Promise<Map<string, WithDeleted<any>>> {
  if (ids.length === 0) return new Map();
  return withMetaInstance(db, collection, replicationIdentifier, (instance) => readNotedStates(instance, ids));
}

/**
 * Writes the "assumed master state" of these rows, as RxDB's getMetaWriteRow (replication-protocol/meta-instance.ts)
 * does after a push: the upstream skips a row equal to it, and otherwise sends the row as an edit of it.
 */
export async function writeAssumedStates(
  db: LocalDatabase,
  collection: RxCollection<any>,
  replicationIdentifier: string,
  states: WithDeleted<any>[]
): Promise<void> {
  if (states.length === 0) return;
  await withMetaInstance(db, collection, replicationIdentifier, async (instance, metaId) => {
    const primaryPath = collection.schema.primaryPath as string;
    const previousById = new Map(
      (await instance.findDocumentsById(states.map((state) => metaId(state[primaryPath])), true)).map((meta) => [
        meta.itemId,
        meta,
      ])
    );
    const rows: BulkWriteRow<MetaDoc>[] = states.map((state) => {
      const docId = state[primaryPath] as string;
      const previous = previousById.get(docId);
      const document: RxDocumentData<MetaDoc> = previous
        ? flatCloneDocWithMeta(previous)
        : {
            id: metaId(docId),
            isCheckpoint: "0",
            itemId: docId,
            docData: state,
            _attachments: {},
            _deleted: false,
            _rev: getDefaultRevision(),
            _meta: { lwt: 0 },
          };
      document.docData = state;
      document._meta.lwt = now();
      document._rev = createRevision(db.token, previous);
      return { previous, document };
    });
    const result = await instance.bulkWrite(rows, "sync-assumed-states");
    if (result.error.length > 0) throw new Error(`could not write ${result.error.length} replication state(s)`);
  });
}

/**
 * RxDB goes on from the time of the last row it offered for sending, by this device's clock. After that clock was set
 * back, and the app closed, it would never offer these rows, written since: it then goes on from the first of them.
 * For a replication that isn't started, in the tab that is to run it: a running one keeps that time in memory.
 */
export async function offerAgain(
  db: LocalDatabase,
  collection: RxCollection<any>,
  replicationIdentifier: string,
  ids: string[]
): Promise<void> {
  const rows = ids.length > 0 ? await collection.storageInstance.findDocumentsById(ids, true) : [];
  if (rows.length === 0) return;
  const first = Math.min(...rows.map((row) => row._meta.lwt));
  await withMetaInstance(db, collection, replicationIdentifier, async (instance) => {
    const id = getComposedPrimaryKeyOfDocumentData(instance.schema, { itemId: "up", isCheckpoint: "1" });
    const [previous] = await instance.findDocumentsById([id], false);
    if (!previous || (previous.checkpointData as { lwt: number }).lwt < first) return;
    const document = flatCloneDocWithMeta(previous);
    document.checkpointData = { id: "", lwt: first };
    document._meta.lwt = now();
    document._rev = createRevision(db.token, previous);
    const { error } = await instance.bulkWrite([{ previous, document }], "sync-offer-again");
    if (error.length > 0) throw new Error(`could not move the checkpoint of the uploads (status ${error[0].status})`);
  });
}
