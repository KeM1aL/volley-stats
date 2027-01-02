import type { SupabaseClient } from "@supabase/supabase-js";
import { nativeSha256, type RxCollection, type RxDocumentData, type WithDeleted } from "rxdb";
import type { ScoringRules } from "@/lib/matches/set-winner";
import type { LocalDatabase } from "../collections";
import { storedRows } from "../stored-rows";
import { docsEqual, updatedAtMicros } from "./conflict-handler";
import { toLocalRow } from "./helper";
import { eachTable, isLooseEvent, recordRows, type MatchRecord } from "./match-record";
import { matchReplicationIdentifier } from "./match-sync";
import { pendingId, type PendingChange, type PendingChanges } from "./pending-changes";
import { readAssumedStates, toDocState, writeAssumedStates } from "./replication-meta";
import { getMatchScorer, type ScorerInfo } from "./scorer-claim";
import { isoToMicros } from "./timestamps";
import { MATCH_COLLECTIONS, type MatchCollectionName } from "./types";

/**
 * This device and the server may each have a score of the match. This file reads both, tells whether there is something
 * to choose, and brings the match here in line with the server. A person chooses (SyncManager.keepScore);
 * replace-record.ts sends this device's score.
 */

/** Rows per request when reading the server's record. */
const PAGE = 500;
/** How many times in a row a match that changes while it is read is read again, before leaving it for later. */
const READS = 4;

const matchField = (table: MatchCollectionName) => (table === "matches" ? "id" : "match_id");

const byId = <T extends { id: string }>(rows: T[]): Map<string, T> => new Map(rows.map((row) => [row.id, row]));

async function readTables(read: (table: MatchCollectionName) => Promise<WithDeleted<any>[]>): Promise<MatchRecord> {
  const tables = await Promise.all(MATCH_COLLECTIONS.map(async (table) => [table, await read(table)] as const));
  return Object.fromEntries(tables) as MatchRecord;
}

export interface ServerRecord {
  /** Who scored the match when it was read. */
  holder: ScorerInfo;
  /** Every row of the match, deleted ones included. */
  rows: MatchRecord;
  /** What tells the server which match was read (`seenOf`); null when a row came without a time it was written. */
  seen: string | null;
  /** The score it shows: the same, but of the match row, which a claim changes, only how the match stands. */
  version: string;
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
    const raw = await readTables((table) => readServerTable(client, deviceId, table, matchId));
    const lastChange = isoToMicros(holder.lastActivityAt) ?? 0;
    const changedSince = MATCH_COLLECTIONS.some((table) =>
      raw[table].some((row) => (isoToMicros(row._modified) ?? 0) > lastChange)
    );
    if (changedSince) continue;
    const formatId = raw.matches[0]?.match_format_id;
    const rules = formatId ? await db.match_formats.findOne(formatId).exec() : null;
    const rows = eachTable((table) => raw[table].map((row) => toLocalRow(db[table] as unknown as RxCollection<any>, row)));
    const standing = raw.matches.map((match) => `${match.status}/${match.home_score}/${match.away_score}`);
    const version = [await seenOf({ ...raw, matches: [] }), ...standing].join("\n");
    return { holder, rows, seen: await seenOf(raw), version, rules };
  }
  throw new Error("the match keeps changing on the server");
}

/**
 * The rows read and when each was written, for `replace_match_record` (p_seen), which refuses to replace another match
 * than this one. The events outside the sets don't count.
 */
export async function seenOf(raw: MatchRecord): Promise<string | null> {
  const lines: string[] = [];
  for (const table of MATCH_COLLECTIONS) {
    for (const row of raw[table]) {
      if (isLooseEvent(table, row)) continue;
      const written = isoToMicros(row._modified);
      if (written === null) return null;
      lines.push(`${table}/${row.id}/${written}`);
    }
  }
  return nativeSha256(lines.sort().join("\n"));
}

export async function readServerTable(
  client: SupabaseClient<any>,
  deviceId: string,
  table: MatchCollectionName,
  matchId: string,
  columns = "*"
): Promise<WithDeleted<any>[]> {
  const rows: WithDeleted<any>[] = [];
  for (;;) {
    let query = client.from(table).select(columns).eq(matchField(table), matchId);
    if (rows.length > 0) query = query.gt("id", rows[rows.length - 1].id);
    const { data, error } = await query.order("id").limit(PAGE).setHeader("x-device-id", deviceId);
    if (error) throw error;
    const page = (data ?? []) as unknown as WithDeleted<any>[];
    rows.push(...page);
    if (page.length < PAGE) return rows;
  }
}

/** This device's score: every row of the match, removed ones included, and which of them the server doesn't have. */
export interface LocalRecord {
  rows: MatchRecord;
  /** Without the events outside the sets: those are kept from both sides, whichever score is. */
  entries: RxDocumentData<PendingChange>[];
}

export async function readLocalRecord(db: LocalDatabase, pending: PendingChanges, matchId: string): Promise<LocalRecord> {
  // The rows before their entries: another tab that takes the server's record removes the entries first.
  const rows = await readTables(async (table) => {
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

/** Whether something of the match is unsent here, whatever became of it. The events outside the sets go on their own. */
export async function hasUnsent(db: LocalDatabase, pending: PendingChanges, matchId: string): Promise<boolean> {
  const entries = await pending.ofMatch(matchId);
  if (entries.some((entry) => entry.table_name !== "events")) return true;
  const events = await db.events.storageInstance.findDocumentsById(entries.map((entry) => entry.doc_id), true);
  const loose = new Set(events.filter((row) => isLooseEvent("events", row)).map((row) => row.id));
  return entries.some((entry) => !loose.has(entry.doc_id));
}

/** Names the two scores as they are shown: every row and its version, but not the match row here, whose entry tells. */
export function shownScores(server: ServerRecord, { rows, entries }: LocalRecord): Promise<string> {
  const lines = entries.map((entry) => `unsent/${entry.id}/${entry.doc_updated_at}`);
  for (const table of MATCH_COLLECTIONS) {
    if (table === "matches") continue;
    for (const row of rows[table]) if (!isLooseEvent(table, row)) lines.push(`${table}/${row.id}/${row._rev}`);
  }
  return nativeSha256([server.version, ...lines.sort()].join("\n"));
}

/** Whether the server has this row as it is here, or removed like here. */
function isOnServer(table: MatchCollectionName, mine: WithDeleted<any>, theirs: WithDeleted<any> | undefined): boolean {
  if (!theirs) return false;
  if (table === "matches") return mergedMatch(theirs, mine, true) === theirs;
  return docsEqual(mine, theirs) || (!!mine._deleted && !!theirs._deleted);
}

/**
 * The unsent rows of this device that the server really lacks. One it has just the same was sent, and its answer was
 * lost; one whose write never landed is nothing.
 */
export function unsentWork(server: MatchRecord, { rows, entries }: LocalRecord): PendingChange[] {
  return entries.filter((entry) => {
    const mine = rows[entry.table_name].find((row) => row.id === entry.doc_id);
    const theirs = server[entry.table_name].find((row) => row.id === entry.doc_id);
    return !!mine && !isOnServer(entry.table_name, mine, theirs);
  });
}

/**
 * Whether everything unsent here is only a copy of what the server has: every row is there, removed alike, and none is
 * later here. An entry without a row is a write that never landed.
 */
export function isOlderCopy(server: MatchRecord, { rows, entries }: LocalRecord): boolean {
  return entries.every((entry) => {
    const mine = rows[entry.table_name].find((row) => row.id === entry.doc_id);
    const theirs = server[entry.table_name].find((row) => row.id === entry.doc_id);
    return !mine || (!!theirs && !mine._deleted === !theirs._deleted && updatedAtMicros(theirs) >= updatedAtMicros(mine));
  });
}

/**
 * Whether these rows of the server hold the work of another device: a live one this device never had, or that it removed
 * and has nothing left to send about (it was recorded again since).
 */
export function hasOthersWork(server: Omit<MatchRecord, "matches">, { rows, entries }: LocalRecord): boolean {
  const unsent = new Set(entries.map((entry) => entry.id));
  return (["sets", "player_stats", "score_points", "events"] as const).some((table) => {
    const here = byId(rows[table]);
    return server[table].some((row) => {
      if (row._deleted || isLooseEvent(table, row)) return false;
      const mine = here.get(row.id);
      return !mine || (!!mine._deleted && !unsent.has(pendingId(table, row.id)));
    });
  });
}

/**
 * Whether the server, which names this device, has this device's score and nothing else: it took it, and the answer was
 * lost. What it lacks of it is still to be sent.
 */
export function isAnswerLost(server: MatchRecord, local: LocalRecord): boolean {
  const unsent = new Set(local.entries.map((entry) => entry.id));
  const record = recordRows(local.rows);
  const allThere = (["sets", "player_stats", "score_points", "events"] as const).every((table) => {
    const theirs = byId(server[table]);
    return record[table].every((row) => unsent.has(pendingId(table, row.id)) || theirs.get(row.id)?._deleted === false);
  });
  return allThere && !hasOthersWork(server, local);
}

/**
 * The match row holds more than the score: its status and its set totals follow the score that is kept, the rest
 * (date, place, ...) is the server's, with the players added late here.
 */
export function mergedMatch(theirs: WithDeleted<any>, mine: WithDeleted<any>, hasEntry: boolean): WithDeleted<any> {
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

/**
 * The server has this device's score, as it was just read: the rows that are the same there are not unsent any more, and
 * the replication, which must be stopped, sends the others, as edits of the server's version when it has one. No row of
 * the match changes.
 */
export async function markSent(db: LocalDatabase, pending: PendingChanges, matchId: string, server: MatchRecord): Promise<void> {
  const local = await readLocalRecord(db, pending, matchId);
  const statuses = new Map(local.entries.map((entry) => [entry.id, entry.status]));
  const versions = new Map<string, string>();
  const lacking: string[] = [];
  for (const table of MATCH_COLLECTIONS) {
    const collection = db[table] as unknown as RxCollection<any>;
    const identifier = matchReplicationIdentifier(table, matchId);
    const onServer = byId(server[table]);
    const states: WithDeleted<any>[] = [];
    const toSend: RxDocumentData<any>[] = [];
    for (const row of local.rows[table] as RxDocumentData<any>[]) {
      const theirs = onServer.get(row.id);
      const status = statuses.get(pendingId(table, row.id));
      if (isLooseEvent(table, row)) continue;
      const sent = isOnServer(table, row, theirs);
      // A row the server refused, and doesn't have, keeps its reason: only the person sends it again.
      if (!sent && (status === "pending" || (status && theirs))) toSend.push(row);
      // A row changed there and not here comes with the next pull; the match row is merged by its conflict handler.
      if (!theirs || (!sent && (!status || table === "matches"))) continue;
      states.push(sent ? toDocState(row) : theirs);
      versions.set(pendingId(table, row.id), sent ? row.updated_at : "");
    }
    // Counted as sent by an older version, though the server never had it: it would never be sent again.
    const absent = toSend.filter((row) => !onServer.has(row.id)).map((row) => row.id);
    for (const [id, state] of await readAssumedStates(db, collection, identifier, absent)) {
      states.push({ ...state, _deleted: !state._deleted });
      lacking.push(pendingId(table, id));
    }
    await writeAssumedStates(db, collection, identifier, states);
    // A new revision of the same row, so that the replication looks at it whatever it had already gone through.
    if (toSend.length > 0) await writeRows(db, table, toSend.map((row) => ({ previous: row, row })));
  }
  await pending.markNeverUploaded(lacking);
  await pending.uploadedTogether(versions);
}

/**
 * Whether the server's record takes the place of points of this device: it never had them, or deleted them as they were.
 * One undone by the scoring device got a new time instead.
 */
export function replacesPoints(server: MatchRecord, here: MatchRecord): boolean {
  const onServer = byId(server.score_points);
  return recordRows(here).score_points.some((point) => {
    const theirs = onServer.get(point.id);
    return !theirs || (theirs._deleted && isoToMicros(theirs.updated_at) === isoToMicros(point.updated_at));
  });
}

/** What one row of the match becomes on this device. */
interface RowChange {
  /** The row as it was read here; written against, so a change made meanwhile makes the write fail. */
  previous: RxDocumentData<any> | undefined;
  row: WithDeleted<any>;
}

/** What makes the match here the server's: what was never uploaded is removed here, and nothing is sent. */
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
        if (mine && isLooseEvent(table, row)) return false;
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
 * Writes these changes. The entries first: interrupted there or later, nothing is unsent any more, so the next attempt
 * finishes the same thing. The match's replications must be stopped. Throws when a row was written meanwhile.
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
