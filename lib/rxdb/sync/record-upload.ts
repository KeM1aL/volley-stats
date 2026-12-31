import type { SupabaseClient } from "@supabase/supabase-js";
import type { WithDeleted } from "rxdb";
import { classifyPushError, type ClassifiedError } from "./errors";
import { hasSession } from "./helper";
import type { MatchCollectionName } from "./types";

/** Rows of one table sent in one request, which the server accepts whole or not at all. */
export interface Upload {
  table: MatchCollectionName;
  rows: WithDeleted<any>[];
  /** The server has none of these rows. One it got meanwhile must make the request fail, not be written over. */
  create?: true;
}

/** The request didn't pass. `permanent` reasons don't go away by themselves. */
export class UploadError extends Error {
  constructor(readonly reason: ClassifiedError) {
    super(`upload: ${reason.code}`);
    this.name = "UploadError";
  }
}

/**
 * The one place that says how the rows are sent. "Insert or update" goes through the access rules of an insertion too,
 * even for a row that exists; so the match row, which always exists, is updated. A field a row lacks gets the column's
 * default, as when it is inserted alone.
 */
function send(client: SupabaseClient<any>, { table, rows, create }: Upload) {
  const query = client.from(table);
  if (table === "matches") return query.update(rows[0]).eq("id", rows[0].id);
  if (create) return query.insert(rows, { defaultToNull: false });
  return query.upsert(rows, { onConflict: "id", defaultToNull: false });
}

/** Resolves once the server has written every row; throws UploadError otherwise. */
export async function uploadRows(client: SupabaseClient<any>, deviceId: string, upload: Upload): Promise<void> {
  const { data, error, status } = await send(client, upload).select("id").setHeader("x-device-id", deviceId);
  if (error) {
    const reason = classifyPushError(error, status);
    // Another tab of this device created them: what the server has must be read again.
    throw new UploadError(reason.code === "duplicate" ? { ...reason, kind: "temporary" } : reason);
  }
  if ((data?.length ?? 0) >= upload.rows.length) return;
  // The access rules hide a row from a write without an error. So does a lost session (the request carries the anon key).
  throw new UploadError((await hasSession(client)) ? { kind: "permanent", code: "rls" } : { kind: "temporary", code: "auth" });
}
