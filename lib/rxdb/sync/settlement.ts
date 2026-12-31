import type { SupabaseClient } from "@supabase/supabase-js";
import type { RxCollection, RxDocumentData, WithDeleted } from "rxdb";
import type { LocalDatabase } from "../collections";
import { storedRows } from "../stored-rows";
import { docsEqual } from "./conflict-handler";
import { toLocalRow } from "./helper";
import { changedElsewhere, isLooseEvent, isMoreComplete, type MatchRecord } from "./match-record";
import { matchReplicationIdentifier } from "./match-sync";
import { pendingId, type PendingChange, type PendingChanges } from "./pending-changes";
import { readAssumedStates, toDocState, writeAssumedStates } from "./replication-meta";
import { MATCH_COLLECTIONS, type MatchCollectionName } from "./types";

/**
 * Settling a match: this device and the server may each have a record of it, and one of them is kept whole. Decided
 * and applied on this device only: its rows and what the replication believes the server has are rewritten, then the
 * match's normal replication uploads whatever differs. SyncManager runs it, with the replications stopped.
 */

/** Rows per request when reading the server's record. */
const PAGE = 500;

const matchField = (table: MatchCollectionName) => (table === "matches" ? "id" : "match_id");

async function readRecord(read: (table: MatchCollectionName) => Promise<WithDeleted<any>[]>): Promise<MatchRecord> {
  const tables = await Promise.all(MATCH_COLLECTIONS.map(async (table) => [table, await read(table)] as const));
  return Object.fromEntries(tables) as MatchRecord;
}

/** Every row of the match on the server, deleted ones included. Throws if a table can't be read. */
export function readServerRecord(
  db: LocalDatabase,
  client: SupabaseClient<any>,
  deviceId: string,
  matchId: string
): Promise<MatchRecord> {
  return readRecord(async (table) => {
    const collection = db[table] as unknown as RxCollection<any>;
    const rows: WithDeleted<any>[] = [];
    for (;;) {
      let query = client.from(table).select("*").eq(matchField(table), matchId);
      if (rows.length > 0) query = query.gt("id", rows[rows.length - 1].id);
      const { data, error } = await query.order("id").limit(PAGE).setHeader("x-device-id", deviceId);
      if (error) throw error;
      const page = (data ?? []) as Record<string, unknown>[];
      rows.push(...page.map((row) => toLocalRow(collection, row)));
      if (page.length < PAGE) return rows;
    }
  });
}

/** Every row of the match on this device, removed ones included, as stored. */
function readLocalRecord(db: LocalDatabase, matchId: string): Promise<MatchRecord> {
  return readRecord(async (table) => {
    const collection = db[table] as unknown as RxCollection<any>;
    const [live, removed] = await Promise.all([
      storedRows(collection, { [matchField(table)]: matchId }),
      storedRows(collection, { [matchField(table)]: matchId }, { deleted: true }),
    ]);
    return [...live, ...removed];
  });
}

interface Comparison {
  /** Another device recorded something in the match that this one doesn't have. */
  changedElsewhere: boolean;
  /** The record on this device is kept. */
  keepsHere: boolean;
}

/**
 * Which record is kept. This device's only matters while something of it is `unsent`; and unless another device
 * recorded something too, there is nothing to choose: the unsent changes simply upload.
 */
async function compareRecords(
  db: LocalDatabase,
  matchId: string,
  server: MatchRecord,
  here: MatchRecord,
  unsent: boolean
): Promise<Comparison> {
  const changed = changedElsewhere(server, here, await knownDeletedRows(db, matchId, server, here));
  if (!unsent || !changed) return { changedElsewhere: changed, keepsHere: unsent };
  const formatId = here.matches[0]?.match_format_id;
  const format = formatId ? await db.match_formats.findOne(formatId).exec() : null;
  return { changedElsewhere: true, keepsHere: isMoreComplete(here, server, format) };
}

/** The rows live on this device and deleted on the server that this device knew were deleted there. */
async function knownDeletedRows(
  db: LocalDatabase,
  matchId: string,
  server: MatchRecord,
  here: MatchRecord
): Promise<Set<string>> {
  const known = new Set<string>();
  for (const table of MATCH_COLLECTIONS) {
    const live = new Set(here[table].filter((row) => !row._deleted).map((row) => row.id));
    const ids = server[table].filter((row) => row._deleted && live.has(row.id)).map((row) => row.id as string);
    const collection = db[table] as unknown as RxCollection<any>;
    const assumed = await readAssumedStates(db, collection, matchReplicationIdentifier(table, matchId), ids);
    for (const [id, state] of assumed) if (state._deleted) known.add(id);
  }
  return known;
}

/** What one row of the match becomes on this device. */
interface RowChange {
  table: MatchCollectionName;
  /** The row as it was read here; written against, so a change made meanwhile makes the write fail. */
  previous: RxDocumentData<any> | undefined;
  row: WithDeleted<any>;
  /** The server's version when the row must be uploaded over it; null: the server never had the row. */
  uploadOver?: WithDeleted<any> | null;
}

/** The entries of the match that a settlement decides on; comments outside the sets are kept from both sides. */
function settledEntries(entries: PendingChange[], here: MatchRecord): PendingChange[] {
  const loose = new Set(here.events.filter((row) => isLooseEvent("events", row)).map((row) => row.id));
  return entries.filter((entry) => entry.table_name !== "events" || !loose.has(entry.doc_id));
}

export interface SettlementPlan extends Comparison {
  /** What this device has unsent in the match. */
  entries: PendingChange[];
  changes: RowChange[];
  /** The rows here, or what is to be uploaded, change. */
  rewritten: boolean;
}

/** Chooses the record that is kept and what that changes on this device. `interrupted`: a settlement was, before its end. */
export async function planSettlement(
  db: LocalDatabase,
  pending: PendingChanges,
  matchId: string,
  server: MatchRecord,
  interrupted: boolean
): Promise<SettlementPlan> {
  // The rows before their entries: another tab that settles the match changes its entries first.
  const here = await readLocalRecord(db, matchId);
  const entries = settledEntries(await pending.ofMatch(matchId), here);
  const comparison = await compareRecords(db, matchId, server, here, entries.length > 0);
  const uploadsAsItIs =
    comparison.keepsHere &&
    !comparison.changedElsewhere &&
    !interrupted &&
    entries.every((change) => change.status !== "superseded") &&
    !mergesServerMatch(server, here, entries);
  if (uploadsAsItIs) return { ...comparison, entries, changes: [], rewritten: false };
  const changes = (comparison.keepsHere ? keepLocalRecord : takeServerRecord)(server, here, entries);
  return { ...comparison, entries, changes, rewritten: changes.length > 0 || entries.length > 0 };
}

/** This device's match becomes the server's: what was never uploaded is removed here, and nothing is sent. */
function takeServerRecord(server: MatchRecord, here: MatchRecord, entries: PendingChange[]): RowChange[] {
  const unsent = new Set(entries.map((entry) => entry.id));
  return MATCH_COLLECTIONS.flatMap((table) => {
    const changes: RowChange[] = [];
    forEachRow(server[table], here[table], (theirs, mine) => {
      const hasEntry = unsent.has(pendingId(table, (theirs ?? mine)!.id));
      if (theirs) {
        if (hasEntry || (mine ? !docsEqual(mine, theirs) : !theirs._deleted)) changes.push({ table, previous: mine, row: theirs });
      } else if (!isLooseEvent(table, mine!) && (hasEntry || !mine!._deleted)) {
        changes.push({ table, previous: mine, row: { ...toDocState(mine!), _deleted: true } });
      }
    });
    return changes;
  });
}

/**
 * The server's match becomes this device's: every row that differs is uploaded, and the rows only the other record has
 * are removed (marked deleted, never erased). Their time is left as the server has it: that is how the replaced device
 * and `isMoreComplete` recognize a replaced row.
 */
function keepLocalRecord(server: MatchRecord, here: MatchRecord, entries: PendingChange[]): RowChange[] {
  const unsent = new Set(entries.map((entry) => entry.id));
  return MATCH_COLLECTIONS.flatMap((table) => {
    const changes: RowChange[] = [];
    forEachRow(server[table], here[table], (theirs, mine) => {
      const hasEntry = unsent.has(pendingId(table, (theirs ?? mine)!.id));
      if (isLooseEvent(table, (theirs ?? mine)!)) {
        if (theirs && !docsEqual(mine, theirs)) changes.push({ table, previous: mine, row: theirs });
        return;
      }
      const kept = keptRow(table, theirs, mine, hasEntry);
      if (!kept) return;
      if (theirs && docsEqual(kept, theirs)) {
        if (hasEntry || !docsEqual(mine, theirs)) changes.push({ table, previous: mine, row: theirs });
      } else {
        changes.push({ table, previous: mine, row: kept, uploadOver: theirs ?? null });
      }
    });
    return changes;
  });
}

/** The version of a row in this device's record; null when neither side needs it. */
function keptRow(
  table: MatchCollectionName,
  theirs: WithDeleted<any> | undefined,
  mine: RxDocumentData<any> | undefined,
  hasEntry: boolean
): WithDeleted<any> | null {
  if (table === "matches") return mine && theirs ? mergedMatch(theirs, mine, hasEntry) : (theirs ?? null);
  if (!mine) return theirs!._deleted ? null : { ...theirs!, _deleted: true };
  if (mine._deleted && theirs?._deleted) return theirs;
  if (mine._deleted && !theirs && !hasEntry) return null;
  return toDocState(mine);
}

/**
 * The match row holds more than the score: its status and its set totals follow the record that is kept, the rest
 * (date, place, ...) is the server's, with the players added late here.
 */
function mergedMatch(theirs: WithDeleted<any>, mine: RxDocumentData<any>, hasEntry: boolean): WithDeleted<any> {
  const withMine = (field: "home_available_players" | "away_available_players") => ({
    [field]: hasEntry && mine[field] ? [...new Set([...(theirs[field] ?? []), ...mine[field]])] : theirs[field],
  });
  const merged = {
    ...theirs,
    status: mine.status,
    home_score: mine.home_score,
    away_score: mine.away_score,
    ...withMine("home_available_players"),
    ...withMine("away_available_players"),
  };
  return docsEqual(merged, theirs) ? theirs : { ...merged, updated_at: new Date().toISOString() };
}

/** Whether the server's match row has something this device's lacks (its date or place edited on the website, ...). */
function mergesServerMatch(server: MatchRecord, here: MatchRecord, entries: PendingChange[]): boolean {
  const [theirs] = server.matches;
  const [mine] = here.matches;
  if (!theirs || !mine) return true;
  const merged = mergedMatch(theirs, mine, entries.some((entry) => entry.table_name === "matches"));
  return !docsEqual({ ...merged, updated_at: null }, { ...toDocState(mine), updated_at: null });
}

function forEachRow(
  server: WithDeleted<any>[],
  here: WithDeleted<any>[],
  visit: (theirs: WithDeleted<any> | undefined, mine: RxDocumentData<any> | undefined) => void
): void {
  const local = new Map(here.map((row) => [row.id, row as RxDocumentData<any>]));
  for (const theirs of server) {
    visit(theirs, local.get(theirs.id));
    local.delete(theirs.id);
  }
  for (const mine of local.values()) visit(undefined, mine);
}

/**
 * Writes the changes on this device. The entries first: interrupted there or later, the match is settled again from
 * what is left, and the entries then tell the same choice (nothing unsent: the server's record). Throws when a row was
 * written meanwhile.
 */
export async function applyChanges(
  db: LocalDatabase,
  pending: PendingChanges,
  matchId: string,
  changes: RowChange[],
  entries: PendingChange[]
): Promise<void> {
  const uploads = changes.filter((change) => change.uploadOver !== undefined);
  await pending.replaceEntries(
    entries,
    uploads.map(({ table, row, uploadOver }) => ({ table, doc: row as any, onServer: uploadOver !== null }))
  );
  for (const table of MATCH_COLLECTIONS) {
    const tableChanges = changes.filter((change) => change.table === table);
    if (tableChanges.length === 0) continue;
    const collection = db[table] as unknown as RxCollection<any>;
    await writeTableStates(db, collection, matchReplicationIdentifier(table, matchId), tableChanges);
    // The wrapped storage instance sets `_rev` and `_meta.lwt` (the upstream looks at the row again) and tells the queries.
    const { error } = await collection.storageInstance.bulkWrite(
      tableChanges.map(({ previous, row }) => ({
        previous,
        document: { ...row, _attachments: {}, _meta: previous?._meta ?? { lwt: 0 }, _rev: previous?._rev ?? "" },
      })),
      "sync-settle"
    );
    if (error.length > 0) throw new Error(`settling ${table}: ${error.length} row(s) not written (status ${error[0].status})`);
  }
}

/** Tells the replication what the server has, so that it uploads exactly the rows meant to be. */
async function writeTableStates(
  db: LocalDatabase,
  collection: RxCollection<any>,
  replicationIdentifier: string,
  changes: RowChange[]
): Promise<void> {
  const newRows = changes.filter((change) => change.uploadOver === null).map((change) => change.row.id as string);
  const recordedAsSent = await readAssumedStates(db, collection, replicationIdentifier, newRows);
  const states = changes.flatMap(({ row, uploadOver }) => {
    if (uploadOver === undefined) return [row];
    if (uploadOver) return [uploadOver];
    // RxDB recorded a row refused for its device as sent, and would skip it. Any other state makes it try again; the
    // server not having the row then turns the edit into an insertion (`never_uploaded`).
    return recordedAsSent.has(row.id) ? [{ ...row, _deleted: !row._deleted }] : [];
  });
  await writeAssumedStates(db, collection, replicationIdentifier, states);
}
