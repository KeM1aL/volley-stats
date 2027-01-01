import type { SupabaseClient } from "@supabase/supabase-js";
import type { RxCollection } from "rxdb";
import type { LocalDatabase } from "../collections";
import { insist } from "./helper";
import { recordRows } from "./match-record";
import { matchReplicationIdentifier } from "./match-sync";
import { pendingId, type PendingChanges } from "./pending-changes";
import { readAssumedStates } from "./replication-meta";
import { readLocalRecord, readServerTable } from "./settlement";

/**
 * Whether the server has the work of another device that this one never took in, whatever is noted here about who scored:
 * - a live row of a live set whose id was never here;
 * - a row that is live here and removed there, or the other way round, when that isn't what this device last knew of it.
 * Only the ids and the removed marks are read. Throws when the server can't be read.
 *
 * A row with something unsent is never one of the second kind: this device may have removed it itself, lost the answer,
 * and recorded it again since.
 */
export async function hasUnknownWork(
  db: LocalDatabase,
  client: SupabaseClient<any>,
  pending: PendingChanges,
  deviceId: string,
  matchId: string
): Promise<boolean> {
  // Before the server is asked: a row on its way there still has its entry then.
  const local = await readLocalRecord(db, pending, matchId);
  const unsent = new Set(local.entries.map((entry) => entry.id));
  const tables = ["sets", "player_stats", "score_points", "events"] as const;
  const [sets, player_stats, score_points, events] = await Promise.all(
    tables.map((table) =>
      insist(() => readServerTable(client, deviceId, table, matchId, table === "sets" ? "id, _deleted" : "id, set_id, _deleted"))
    )
  );
  const server = { matches: [], sets, player_stats, score_points, events };
  const [theirs, mine] = [recordRows(server), recordRows(local.rows)];
  for (const table of tables) {
    const collection = db[table] as unknown as RxCollection<any>;
    const live = new Set(theirs[table].map((row) => row.id));
    const removed = new Set(server[table].filter((row) => row._deleted).map((row) => row.id));
    const here = new Set(local.rows[table].map((row) => row.id));
    const unknown = [...live].filter((id) => !here.has(id));
    // Unless it came in since.
    if ((await collection.storageInstance.findDocumentsById(unknown, true)).length < unknown.length) return true;
    const changed = [
      ...mine[table].filter((row) => removed.has(row.id)),
      ...local.rows[table].filter((row) => row._deleted && live.has(row.id)),
    ].filter((row) => !unsent.has(pendingId(table, row.id)));
    const known = await readAssumedStates(db, collection, matchReplicationIdentifier(table, matchId), changed.map((row) => row.id));
    if (changed.some((row) => (known.get(row.id) ?? row)._deleted === row._deleted)) return true;
  }
  return false;
}
