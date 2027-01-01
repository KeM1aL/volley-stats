import type { SupabaseClient } from "@supabase/supabase-js";
import type { RxDocumentData } from "rxdb";
import { SERVER_SILENCE_LIMIT_MS } from "@/lib/platform/supabase-fetch";
import type { Event } from "@/lib/types";
import type { LocalDatabase } from "../collections";
import { classifyPushError, type ClassifiedError } from "./errors";
import { POSTGRES_INSERT_CONFLICT_CODE } from "./helper";
import type { PendingChanges } from "./pending-changes";
import { toDocState } from "./replication-meta";

/**
 * Sends the unsent comments and events of the match that belong to no set, whoever scores it: they are kept from both
 * devices whichever record is. Without `x-device-id`, which the server only accepts from the scoring device. Throws
 * when the server can't be reached; one it refuses keeps its entry, with the reason. `checkSession` throws without this
 * account's session. It is asked, and the event read, just before each one leaves: the one before may have taken long.
 */
export async function sendLooseEvents(
  db: LocalDatabase,
  client: SupabaseClient<any>,
  pending: PendingChanges,
  matchId: string,
  checkSession: () => Promise<void>
): Promise<void> {
  const found = (await pending.ofMatch(matchId)).filter((entry) => entry.table_name === "events");
  for (const { id, doc_id } of found) {
    await checkSession();
    const entries = await pending.collection.storageInstance.findDocumentsById([id], false);
    const [row] = entries.length > 0 ? await db.events.storageInstance.findDocumentsById([doc_id], false) : [];
    if (!row || row.set_id) continue;
    const refused = await send(client, row);
    if (refused) await pending.reject("events", row, refused, { neverUploaded: true });
    else await pending.removeUnchanged(entries);
  }
}

/** Null once the server has the event. */
async function send(client: SupabaseClient<any>, row: RxDocumentData<Event>): Promise<ClassifiedError | null> {
  // The Supabase client only bounds the requests that carry `x-device-id`.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SERVER_SILENCE_LIMIT_MS);
  try {
    const { error, status } = await client.from("events").insert(toDocState(row)).abortSignal(controller.signal);
    if (!error || error.code === POSTGRES_INSERT_CONFLICT_CODE) return null;
    const classified = classifyPushError(error, status);
    if (classified.kind === "temporary") throw error;
    return classified;
  } finally {
    clearTimeout(timer);
  }
}
