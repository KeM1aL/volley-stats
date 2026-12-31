import type { SupabaseClient } from "@supabase/supabase-js";
import type { RxCollection, RxDocumentData, WithDeleted } from "rxdb";
import type { ScoringRules } from "@/lib/matches/set-winner";
import type { LocalDatabase } from "../collections";
import { storedRows } from "../stored-rows";
import { docsEqual } from "./conflict-handler";
import { toLocalRow } from "./helper";
import {
  changedElsewhere,
  completeness,
  goesFurther,
  isLooseEvent,
  wholeRecord,
  type Completeness,
  type MatchRecord,
} from "./match-record";
import { matchReplicationIdentifier } from "./match-sync";
import { pendingId, type PendingChange, type PendingChanges } from "./pending-changes";
import type { Upload } from "./record-upload";
import { readAssumedStates, toDocState, writeAssumedStates } from "./replication-meta";
import { getMatchScorer, type ScorerInfo } from "./scorer-claim";
import { isoToMicros } from "./timestamps";
import { MATCH_COLLECTIONS, type MatchCollectionName } from "./types";

/**
 * Settling a match: this device and the server may each have a record of it, and one of them is kept whole. This file
 * reads both, says which one is kept, what to upload when it is this device's (`uploadsFor`), and rewrites the match
 * here when it is the server's. SyncManager runs it.
 */

/** Rows per request when reading the server's record. */
const PAGE = 500;
/** How many times in a row a match that changes while it is read is read again, before leaving it for later. */
const READS = 4;

const matchField = (table: MatchCollectionName) => (table === "matches" ? "id" : "match_id");

const byId = <T extends { id: string }>(rows: T[]): Map<string, T> => new Map(rows.map((row) => [row.id, row]));

/** A record made table by table. */
async function eachTable(rowsOf: (table: MatchCollectionName) => WithDeleted<any>[] | Promise<WithDeleted<any>[]>): Promise<MatchRecord> {
  const tables = await Promise.all(MATCH_COLLECTIONS.map(async (table) => [table, await rowsOf(table)] as const));
  return Object.fromEntries(tables) as MatchRecord;
}

export interface ServerRecord {
  /** Who scored the match when it was read. */
  holder: ScorerInfo;
  /** Every row of the match, deleted ones included. */
  rows: MatchRecord;
  /** The record these rows make: they differ only when the replacement of a record stopped midway (`wholeRecord`). */
  record: MatchRecord;
  rules: ScoringRules | null;
}

/**
 * The server's record as it was at one moment. The tables are read apart and in pages, so the server is first asked
 * when the match last changed: nothing read is later than that, or it is all read again. `asked`: that answer, when
 * the caller just had it. Throws when a table can't be read, or when the match keeps changing.
 */
export async function readServerRecord(
  db: LocalDatabase,
  client: SupabaseClient<any>,
  deviceId: string,
  matchId: string,
  asked?: ScorerInfo
): Promise<ServerRecord> {
  for (let read = 0; read < READS; read++) {
    const holder = (read === 0 && asked) || (await getMatchScorer(client, matchId, deviceId));
    const raw = await eachTable((table) => readServerTable(client, deviceId, table, matchId));
    const lastChange = isoToMicros(holder.lastActivityAt) ?? 0;
    const changedSince = MATCH_COLLECTIONS.some((table) =>
      raw[table].some((row) => (isoToMicros(row._modified) ?? 0) > lastChange)
    );
    if (changedSince) continue;
    const formatId = raw.matches[0]?.match_format_id;
    const rules = formatId ? await db.match_formats.findOne(formatId).exec() : null;
    const whole = wholeRecord(raw, rules);
    const toLocal = (record: MatchRecord) =>
      eachTable((table) => record[table].map((row) => toLocalRow(db[table] as unknown as RxCollection<any>, row)));
    return { holder, rows: await toLocal(raw), record: await toLocal(whole), rules };
  }
  throw new Error("the match keeps changing on the server");
}

async function readServerTable(
  client: SupabaseClient<any>,
  deviceId: string,
  table: MatchCollectionName,
  matchId: string
): Promise<WithDeleted<any>[]> {
  const rows: WithDeleted<any>[] = [];
  for (;;) {
    let query = client.from(table).select("*").eq(matchField(table), matchId);
    if (rows.length > 0) query = query.gt("id", rows[rows.length - 1].id);
    const { data, error } = await query.order("id").limit(PAGE).setHeader("x-device-id", deviceId);
    if (error) throw error;
    const page = (data ?? []) as WithDeleted<any>[];
    rows.push(...page);
    if (page.length < PAGE) return rows;
  }
}

/** This device's record: every row of the match, removed ones included, and which of them the server doesn't have. */
export interface LocalRecord {
  rows: MatchRecord;
  /** Without the comments outside the sets: those are kept from both sides, whichever record is. */
  entries: RxDocumentData<PendingChange>[];
}

export async function readLocalRecord(db: LocalDatabase, pending: PendingChanges, matchId: string): Promise<LocalRecord> {
  // The rows before their entries: another tab that takes the server's record removes the entries first.
  const rows = await eachTable(async (table) => {
    const collection = db[table] as unknown as RxCollection<any>;
    const [live, removed] = await Promise.all([
      storedRows(collection, { [matchField(table)]: matchId }),
      storedRows(collection, { [matchField(table)]: matchId }, { deleted: true }),
    ]);
    return [...live, ...removed];
  });
  const loose = new Set(rows.events.filter((row) => isLooseEvent("events", row)).map((row) => row.id));
  const entries = await pending.ofMatch(matchId);
  return { rows, entries: entries.filter((entry) => entry.table_name !== "events" || !loose.has(entry.doc_id)) };
}

export interface Comparison {
  /** Another device recorded something in the match that this one doesn't have. */
  changedElsewhere: boolean;
  /** This device's record goes further than the server's, strictly. */
  goesFurther: boolean;
  /** The record on this device is kept. */
  keepsHere: boolean;
  /** How far the server's record goes. */
  server: Completeness;
}

/**
 * Which record is kept. This device's only matters while something of it is unsent; and unless another device recorded
 * something too, there is nothing to choose: the unsent changes simply upload.
 */
export async function compareRecords(
  db: LocalDatabase,
  matchId: string,
  server: ServerRecord,
  { rows, entries }: LocalRecord
): Promise<Comparison> {
  const known = await knownDeletedRows(db, matchId, server.rows, rows);
  const changed = changedElsewhere(server.rows, rows, known);
  const theirs = completeness(server.record, rows, server.rules);
  const further = goesFurther(completeness(rows, server.record, server.rules), theirs);
  return {
    changedElsewhere: changed,
    goesFurther: further,
    keepsHere: entries.length > 0 && (!changed || further),
    server: theirs,
  };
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

/**
 * The server's rows once this device's record has replaced the other one: every row of it, and the rows only the other
 * record has marked deleted, never erased. Their time is left as the server has it: that is how the replaced device
 * recognizes a replaced point (an undo moves it).
 */
export function recordToUpload(server: MatchRecord, { rows, entries }: LocalRecord): MatchRecord {
  const ofTable = (table: Exclude<MatchCollectionName, "matches">) => {
    const onServer = byId(server[table]);
    const here = byId(rows[table]);
    const onlyThere = server[table].filter((row) => !here.has(row.id)).map((row) => ({ ...row, _deleted: true }));
    // A row removed before it was ever uploaded is nobody's business.
    const mine = rows[table].filter((row) => !row._deleted || onServer.get(row.id)?._deleted === false);
    return [...onlyThere, ...mine.map((row) => toDocState(row as RxDocumentData<any>))].filter((row) => !isLooseEvent(table, row));
  };
  const [theirs] = server.matches;
  const [mine] = rows.matches;
  const matchUnsent = entries.some((entry) => entry.table_name === "matches");
  return {
    matches: theirs && mine ? [mergedMatch(theirs, mine, matchUnsent)] : [],
    sets: ofTable("sets"),
    player_stats: ofTable("player_stats"),
    score_points: ofTable("score_points"),
    events: ofTable("events"),
  };
}

/**
 * The requests that turn the server's rows into `target`, in their order. Each one passes whole or not at all, so
 * wherever they stop the server has one of the two records whole, and at most statistics and events of both:
 * 1. the new sets, still marked deleted: nothing shows, and the rows below can refer to them;
 * 2. and 3. the statistics and events only the new record has;
 * 4. all the points, new and removed: from here on the server's record is the new one (`wholeRecord`);
 * 5. and 6. the match row, then the sets, shown and removed. The sets last: until then it can be told that 5 is missing;
 * 7. and 8. the other changes of the statistics and events, the removed ones above all.
 */
export function uploadsFor(server: MatchRecord, target: MatchRecord): Upload[] {
  const differing = (table: MatchCollectionName) => {
    const onServer = byId(server[table]);
    const rows = target[table].filter((row) => !docsEqual(row, onServer.get(row.id)));
    const isAdded = (row: WithDeleted<any>) => !row._deleted && onServer.get(row.id)?._deleted !== false;
    return { rows, added: rows.filter(isAdded), others: rows.filter((row) => !isAdded(row)) };
  };
  const setsOnServer = byId(server.sets);
  const newSets = target.sets.filter((set) => !set._deleted && !setsOnServer.has(set.id));
  const stats = differing("player_stats");
  const events = differing("events");
  const uploads: Upload[] = [
    { table: "sets", rows: newSets.map((set) => ({ ...set, _deleted: true })), create: true },
    { table: "player_stats", rows: stats.added },
    { table: "events", rows: events.added },
    { table: "score_points", rows: differing("score_points").rows },
    { table: "matches", rows: differing("matches").rows },
    { table: "sets", rows: differing("sets").rows },
    { table: "player_stats", rows: stats.others },
    { table: "events", rows: events.others },
  ];
  return uploads.filter((upload) => upload.rows.length > 0);
}

/**
 * The match row holds more than the score: its status and its set totals follow the record that is kept, the rest
 * (date, place, ...) is the server's, with the players added late here.
 */
function mergedMatch(theirs: WithDeleted<any>, mine: WithDeleted<any>, hasEntry: boolean): WithDeleted<any> {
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
export function mergesServerMatch(server: MatchRecord, { rows, entries }: LocalRecord): boolean {
  const [theirs] = server.matches;
  const [mine] = rows.matches;
  if (!theirs || !mine) return !!theirs;
  const merged = mergedMatch(theirs, mine, entries.some((entry) => entry.table_name === "matches"));
  return !docsEqual({ ...merged, updated_at: null }, { ...toDocState(mine as RxDocumentData<any>), updated_at: null });
}

/**
 * Brings the match row here up to the server's, keeping what this device has unsent of it. The match's replications
 * must be stopped. Returns whether the row changed.
 */
export async function mergeMatchRow(
  db: LocalDatabase,
  pending: PendingChanges,
  matchId: string,
  server: MatchRecord
): Promise<boolean> {
  const [theirs] = server.matches;
  if (!theirs) return false;
  const local = await readLocalRecord(db, pending, matchId);
  const [mine] = local.rows.matches;
  const entries = local.entries.filter((entry) => entry.table_name === "matches");
  const row = mine ? mergedMatch(theirs, mine, entries.length > 0) : theirs;
  if (docsEqual(row, theirs)) await pending.removeUnchanged(entries);
  else await pending.markPending("matches", row as any);
  const rewritten = mergesServerMatch(server, local);
  if (!docsEqual(row, mine)) await writeRows(db, "matches", [{ previous: mine as RxDocumentData<any> | undefined, row }]);
  await writeAssumedStates(db, db.matches, matchReplicationIdentifier("matches", matchId), [theirs]);
  return rewritten;
}

/**
 * The server was read again and holds the whole of `sent`, this device's record: its rows are not unsent any more, and
 * the replication knows it. What was recorded since then is left to the replication, as an edit of what was sent. The
 * match's replications must be stopped. Returns whether the match here changed.
 */
export async function recordUploaded(
  db: LocalDatabase,
  pending: PendingChanges,
  matchId: string,
  server: MatchRecord,
  sent: LocalRecord
): Promise<boolean> {
  const versions = new Map<string, string>();
  for (const table of MATCH_COLLECTIONS) {
    if (table === "matches") continue;
    const onServer = byId(server[table]);
    const rows = sent.rows[table].filter((row) => !isLooseEvent(table, row));
    for (const row of rows) versions.set(pendingId(table, row.id), row.updated_at);
    // Not on the server: removed before it was ever uploaded. Known as it is, it never uploads.
    const states = rows.map((row) => onServer.get(row.id) ?? toDocState(row as RxDocumentData<any>));
    await writeAssumedStates(db, db[table] as unknown as RxCollection<any>, matchReplicationIdentifier(table, matchId), states);
  }
  await pending.uploadedTogether(versions);
  return mergeMatchRow(db, pending, matchId, server);
}

/** What one row of the match becomes on this device. */
interface RowChange {
  /** The row as it was read here; written against, so a change made meanwhile makes the write fail. */
  previous: RxDocumentData<any> | undefined;
  row: WithDeleted<any>;
}

/** What replaces this device's match by the server's: what was never uploaded is removed here, and nothing is sent. */
export function changesToServerRecord(
  server: MatchRecord,
  { rows, entries }: LocalRecord
): Map<MatchCollectionName, RowChange[]> {
  const unsent = new Set(entries.map((entry) => entry.id));
  const changes = new Map<MatchCollectionName, RowChange[]>();
  for (const table of MATCH_COLLECTIONS) {
    const onServer = byId(server[table]);
    const here = byId(rows[table] as RxDocumentData<any>[]);
    const hasEntry = (id: string) => unsent.has(pendingId(table, id));
    const theirs = server[table]
      .filter((row) => {
        const mine = here.get(row.id);
        return hasEntry(row.id) || (mine ? !docsEqual(mine, row) : !row._deleted);
      })
      .map((row) => ({ previous: here.get(row.id), row }));
    const onlyHere = [...here.values()]
      .filter((row) => !onServer.has(row.id) && !isLooseEvent(table, row) && (hasEntry(row.id) || !row._deleted))
      .map((previous) => ({ previous, row: { ...toDocState(previous), _deleted: true } }));
    if (theirs.length + onlyHere.length > 0) changes.set(table, [...theirs, ...onlyHere]);
  }
  return changes;
}

/**
 * Writes these changes. The entries first: interrupted there or later, nothing is unsent any more, so the match is
 * settled again with the same choice. The match's replications must be stopped. Throws when a row was written meanwhile.
 */
export async function takeServerRecord(
  db: LocalDatabase,
  pending: PendingChanges,
  matchId: string,
  changes: Map<MatchCollectionName, RowChange[]>,
  entries: RxDocumentData<PendingChange>[]
): Promise<void> {
  const removed = await pending.removeUnchanged(entries);
  if (removed.size < entries.length) throw new Error(`settling: ${entries.length - removed.size} row(s) changed meanwhile`);
  for (const [table, rows] of changes) {
    const collection = db[table] as unknown as RxCollection<any>;
    await writeAssumedStates(db, collection, matchReplicationIdentifier(table, matchId), rows.map(({ row }) => row));
    await writeRows(db, table, rows);
  }
}

async function writeRows(db: LocalDatabase, table: MatchCollectionName, changes: RowChange[]): Promise<void> {
  // The wrapped storage instance sets `_rev` and `_meta.lwt` (the upstream looks at the row again) and tells the queries.
  const { error } = await (db[table] as unknown as RxCollection<any>).storageInstance.bulkWrite(
    changes.map(({ previous, row }) => ({
      previous,
      document: { ...row, _attachments: {}, _meta: previous?._meta ?? { lwt: 0 }, _rev: previous?._rev ?? "" },
    })),
    "sync-settle"
  );
  if (error.length > 0) throw new Error(`settling ${table}: ${error.length} row(s) not written (status ${error[0].status})`);
}
