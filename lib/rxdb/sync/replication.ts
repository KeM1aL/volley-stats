import {
  addRxPlugin,
  flatClone,
  lastOfArray,
  type ReplicationPullOptions,
  type ReplicationPushOptions,
  type RxReplicationWriteToMasterRow,
  type WithDeleted,
} from "rxdb";
import { RxDBLeaderElectionPlugin } from "rxdb/plugins/leader-election";
import { RxReplicationState, startReplicationOnLeaderShip } from "rxdb/plugins/replication";
import { copiesOfServer, docsEqual, updatedAtMicros } from "./conflict-handler";
import { classifyPushError, countsTowardsAttemptLimit, MAX_TEMPORARY_ATTEMPTS, type ClassifiedError, type PostgrestLikeError } from "./errors";
import { addDocEqualityToQuery, hasSession, POSTGRES_INSERT_CONFLICT_CODE, toLocalRow } from "./helper";
import { keepAssumedState, toDocState } from "./replication-meta";
import type { RowFollower, SupabaseCheckpoint, SupabaseReplicationOptions } from "./types";

/** Server-only checkpoint column, set by a trigger (spec section 1). */
export const MODIFIED_FIELD = "_modified";
export const DELETED_FIELD = "_deleted";

/** Thrown by the push handler so RxDB retries the batch after `retryTime`. */
export class PushRetryError extends Error {
  constructor(readonly reasons: string[]) {
    super(`push retry: ${reasons.join(", ")}`);
    this.name = "PushRetryError";
  }
}

/** An UPDATE that matched no row although the server row is the assumed one (classified as `rls`). */
const UPDATE_REFUSED: PostgrestLikeError = { code: "42501", message: "update_refused" };

/** The client has no session, so its requests carry the anon key (classified as a temporary `auth` error). */
const NO_SESSION: PostgrestLikeError = { code: "PGRST301", message: "no_session" };

/** Insert errors raised before the unique check: RLS (`42501`) and the scorer trigger (`P0001`). */
const WRITE_REFUSED_CODES = new Set(["42501", "P0001"]);

type WriteOutcome =
  /** `isCopy`: the server had it just the same, nothing was uploaded. */
  | { kind: "ok"; isCopy?: boolean }
  | { kind: "conflict"; master: WithDeleted<any> }
  | { kind: "wait" }
  | { kind: "given-up" }
  | { kind: "error"; error: PostgrestLikeError; status: number; phase: "insert" | "update" };

type FetchOutcome = { doc: WithDeleted<any> | null } | { error: PostgrestLikeError; status: number };

async function prepareAndStart(prepare: () => Promise<void>, waitForLeadership: boolean, state: RxReplicationState<any, any>): Promise<void> {
  const { database } = state.collection;
  if (waitForLeadership && database.multiInstance) await database.waitForLeadership();
  if (state.isStopped()) return;
  const prepared = prepare().catch((error) => console.warn(`[sync] preparing ${state.replicationIdentifier} failed:`, error));
  state.onCancel.push(() => prepared);
  await prepared;
  await startReplicationOnLeaderShip(false, state);
}

/**
 * RxDB replication with Supabase, based on rxdb/plugins/replication-supabase
 * 17.6.0. Differences: the `_modified` checkpoint column is server-only,
 * unknown server columns are dropped, rows are pushed one at a time through a
 * gate (parents first, scorer claim) with per-row error classification, and
 * sync requests carry `x-device-id`.
 */
export function replicateSupabase(options: SupabaseReplicationOptions): RxReplicationState<any, SupabaseCheckpoint> {
  const { collection, client, tableName, deviceId } = options;
  if (!options.pull && !options.push) {
    // Same check as RxDB's replicateRxCollection (UT3): a replication with neither direction is a config mistake.
    throw new Error(`replicateSupabase(${options.replicationIdentifier}): configure at least one of pull and push`);
  }
  addRxPlugin(RxDBLeaderElectionPlugin);
  const primaryPath = collection.schema.primaryPath as string;

  function withDevice<Q>(query: Q): Q {
    return deviceId ? (query as any).setHeader("x-device-id", deviceId) : query;
  }

  async function fetchById(id: string): Promise<FetchOutcome> {
    const { data, error, status } = await withDevice(client.from(tableName).select("*").eq(primaryPath, id).limit(1));
    if (error) return { error, status };
    return { doc: data && data.length === 1 ? toLocalRow(collection, data[0]) : null };
  }

  /**
   * Asked last of all before each request that writes: null when the row may go. A row of which nothing is unsent isn't
   * written: the server's version is read, and taken. Unless the server doesn't have it, or still has the version known
   * here: it was changed on this device then, and its entry went too early (the clock was moved).
   */
  async function heldBack(doc: WithDeleted<any>, follower: RowFollower, assumed?: WithDeleted<any>): Promise<WriteOutcome | null> {
    // First: a session that has to be renewed takes its time.
    if (!(await hasSession(client, options.userId))) return { kind: "error", error: NO_SESSION, status: 401, phase: "update" };
    let kind = await follower(doc);
    if (kind === "copy") {
      const found = await fetchById(doc[primaryPath]);
      if ("error" in found) return { kind: "error", error: found.error, status: found.status, phase: "update" };
      if (found.doc && docsEqual(found.doc, doc)) return { kind: "ok", isCopy: true };
      if (found.doc && !docsEqual(found.doc, assumed)) {
        copiesOfServer.add(doc);
        return { kind: "conflict", master: found.doc };
      }
      kind = await follower(doc);
    }
    return kind === "send" || kind === "copy" ? null : { kind };
  }

  async function insert(doc: WithDeleted<any>, follower: RowFollower): Promise<WriteOutcome> {
    const held = await heldBack(doc, follower);
    if (held) return held;
    const { error, status } = await withDevice(client.from(tableName).insert(doc));
    if (!error) return { kind: "ok" };
    if (WRITE_REFUSED_CODES.has(error.code ?? "") && !(await options.push?.reporter?.createdHere(doc[primaryPath]))) {
      // A copy an older version left on the device (upgrade, spec section 9), marked as unsent: RLS and the scorer
      // trigger run before the unique check, so a row the server has is refused, not a duplicate.
      // If the server has it, and nothing later here, there is nothing to rescue and nothing this device may write.
      const found = await fetchById(doc[primaryPath]);
      if (!("error" in found) && found.doc && found.doc._deleted === doc._deleted && updatedAtMicros(doc) <= updatedAtMicros(found.doc)) {
        return { kind: "ok" };
      }
    }
    if (error.code !== POSTGRES_INSERT_CONFLICT_CODE) return { kind: "error", error, status, phase: "insert" };
    const found = await fetchById(doc[primaryPath]);
    if ("error" in found) return { kind: "error", error: found.error, status: found.status, phase: "insert" };
    // Duplicate on another unique constraint, or a row this user can't read.
    if (!found.doc) return { kind: "error", error, status, phase: "insert" };
    // An earlier attempt was committed but its response was lost.
    if (docsEqual(found.doc, doc)) return { kind: "ok" };
    return { kind: "conflict", master: found.doc };
  }

  async function update(doc: WithDeleted<any>, assumed: WithDeleted<any>, follower: RowFollower): Promise<WriteOutcome> {
    const held = await heldBack(doc, follower, assumed);
    if (held) return held;
    const id = doc[primaryPath] as string;
    const row: Record<string, unknown> = flatClone(doc);
    delete row[MODIFIED_FIELD];
    const query = addDocEqualityToQuery(
      collection.schema.jsonSchema,
      DELETED_FIELD,
      MODIFIED_FIELD,
      assumed,
      client.from(tableName).update(row)
    );
    const { data, error, status } = await withDevice(query.select());
    if (error) return { kind: "error", error, status, phase: "update" };
    if (data && data.length > 0) return { kind: "ok" };
    // No row matched. A write refused by RLS `USING` (not an owner, or the anon key after a failed
    // refresh) looks the same as a changed row: PostgREST answers `[]`, not an error.
    const refused: WriteOutcome = { kind: "error", error: UPDATE_REFUSED, status, phase: "update" };
    const found = await fetchById(id);
    if ("error" in found) return { kind: "error", error: found.error, status: found.status, phase: "update" };
    if (!found.doc) {
      // Sent without a session (anon key): RLS answers 200 `[]` to the UPDATE and to the read-back, so
      // the row may just be hidden from the anon role. Wait for the session instead of deciding.
      if (!(await hasSession(client, options.userId))) return { kind: "error", error: NO_SESSION, status: 401, phase: "update" };
      // Never accepted by the server (rejected insert being retried): insert it.
      if (await options.push?.reporter?.neverUploaded(id)) return insert(doc, follower);
      // Deleted on the server: never re-create it silently.
      return { kind: "error", error: { code: "row_missing", message: "row_missing" }, status: 404, phase: "update" };
    }
    if (docsEqual(found.doc, doc)) return { kind: "ok" };
    // The server still has the version this device knew, so the equality filter matched it: the write
    // was refused, not overtaken. A conflict here would be resolved and re-pushed in a loop.
    // Match tables are publicly readable, so a lost session (anon key) reads the row back unchanged
    // too: that is temporary, wait for the session. With a session, RLS refused it for good.
    if (docsEqual(found.doc, assumed)) {
      if (!(await hasSession(client, options.userId))) return { kind: "error", error: NO_SESSION, status: 401, phase: "update" };
      return refused;
    }
    return { kind: "conflict", master: found.doc };
  }

  // When each row was last uploaded by this device, in order with the reads.
  let step = 0;
  const uploadedAt = new Map<string, number>();

  /**
   * This device's version of the rows the server refused, given to RxDB in place of a downloaded one. RxDB skips a row
   * that differs from the version known (`keepAssumedState`), but not one never known, or noted by an older version of the app.
   */
  async function refusedHere(ids: string[]): Promise<Map<string, WithDeleted<any>>> {
    const refused = ids.length > 0 ? await options.pull?.refused?.(ids) : undefined;
    if (!refused?.size) return new Map();
    const stored = await collection.storageInstance.findDocumentsById([...refused], true);
    return new Map(stored.map((doc) => [doc[primaryPath] as string, toDocState(doc)]));
  }

  const pull: ReplicationPullOptions<any, SupabaseCheckpoint> | undefined = options.pull
    ? {
        batchSize: options.pull.batchSize ?? 100,
        async handler(lastCheckpoint, batchSize) {
          let query = client.from(tableName).select("*");
          if (options.pull?.queryBuilder) query = options.pull.queryBuilder(query) ?? query;
          if (lastCheckpoint?.modified) {
            const { modified, id } = lastCheckpoint;
            query = query.or(
              `"${MODIFIED_FIELD}".gt.${modified},and("${MODIFIED_FIELD}".eq.${modified},"${primaryPath}".gt.${id})`
            );
          }
          query = query
            .order(MODIFIED_FIELD, { ascending: true })
            .order(primaryPath, { ascending: true })
            .limit(batchSize);
          const readStep = ++step;
          const { data, error } = await withDevice(query);
          if (error) throw error;
          const rows = (data ?? []) as Record<string, any>[];
          // After the read, and also when it brought nothing: the first pull must not count as done while it is closed.
          await options.pull?.gate?.(rows);
          // Last of all, as a row may be refused while the read or the gate is under way.
          const kept = await refusedHere(rows.map((row) => row[primaryPath]));
          // A row this device uploaded during the read came back older than the upload, and would be put back here, or newer,
          // and nothing tells which. It is left out, the checkpoint stays before it, and it is read again after the uploads.
          const isOvertaken = (row: Record<string, any>) => (uploadedAt.get(row[primaryPath]) ?? 0) > readStep;
          const overtaken = rows.findIndex(isOvertaken);
          if (overtaken >= 0) state.reSync();
          const last = overtaken < 0 ? lastOfArray(rows) : rows[overtaken - 1];
          return {
            documents: rows.filter((row) => !isOvertaken(row)).map((row) => kept.get(row[primaryPath]) ?? toLocalRow(collection, row)),
            checkpoint: last ? { id: last[primaryPath], modified: last[MODIFIED_FIELD] } : lastCheckpoint,
          };
        },
      }
    : undefined;

  // Rows (by id, with the JSON of the state) that reached a final outcome during a batch that is
  // then retried: accepted or rejected. They are not sent or reported again.
  // Conflicts are not final (RxDB resolves them), so they are not recorded.
  const settled = new Map<string, string>();

  const push: ReplicationPushOptions<any> | undefined = options.push
    ? {
        batchSize: options.push.batchSize ?? 50,
        modifier: options.push.modifier,
        async handler(rows: RxReplicationWriteToMasterRow<any>[]) {
          // Without a session supabase-js sends the anon key. A write sent with it must not be judged once the
          // session is back: it would look refused for good. `update` checks again for one lost meanwhile.
          const { gate, reporter } = options.push!;
          if (!(await hasSession(client, options.userId))) {
            await reporter?.unreachable();
            throw new PushRetryError([NO_SESSION.message!]);
          }
          const conflicts: WithDeleted<any>[] = [];
          const retryReasons: string[] = [];
          const follower: RowFollower = (await gate?.follow?.(rows.map((row) => row.newDocumentState))) ?? (async () => "send");
          // The server doesn't have this version, so it must not be noted as known: the next pull would replace it.
          const close = async (doc: WithDeleted<any>) => {
            if (state.metaInstance) await keepAssumedState(state.metaInstance, doc[primaryPath]);
            reporter?.notSent?.(doc);
            settled.set(doc[primaryPath], JSON.stringify(doc));
          };
          const reject = async (doc: WithDeleted<any>, error: ClassifiedError, neverUploaded: boolean) => {
            // Given up while the answer was on its way: it isn't to be tried again.
            if ((await follower(doc)) !== "given-up") await reporter?.rejected(doc, error, { neverUploaded });
            await close(doc);
          };

          for (const row of rows) {
            const doc = row.newDocumentState as WithDeleted<any>;
            const id = doc[primaryPath] as string;
            const docState = JSON.stringify(doc);
            if (settled.get(id) === docState) continue;

            const decision = gate ? await gate.check(doc) : ({ kind: "send" } as const);
            if (decision.kind === "wait") {
              // Rows behind it are retried with the batch; waiting on each in turn would cost PARENT_WAIT_MS per row.
              retryReasons.push(`${id}: waiting for ${decision.reason}`);
              break;
            }
            if (decision.kind === "reject") {
              await reject(doc, decision.error, !row.assumedMasterState);
              continue;
            }

            const outcome = row.assumedMasterState
              ? await update(doc, row.assumedMasterState as WithDeleted<any>, follower)
              : await insert(doc, follower);
            if (outcome.kind === "ok") {
              if (!outcome.isCopy) uploadedAt.set(id, ++step);
              settled.set(id, docState);
              continue;
            }
            if (outcome.kind === "given-up") {
              await close(doc);
              continue;
            }
            if (outcome.kind === "wait") {
              retryReasons.push(`${id}: stopped, or being given up`);
              break;
            }
            if (outcome.kind === "conflict") {
              conflicts.push(outcome.master);
              continue;
            }

            const classified = classifyPushError(outcome.error, outcome.status);
            if (classified.kind === "other-scorer") {
              // Not an outcome: the row stays unsent. The next ones would be refused too.
              retryReasons.push(`${id}: ${classified.code}`);
              await reporter?.otherScorer();
              break;
            }
            if (classified.kind === "permanent") {
              await reject(doc, classified, outcome.phase === "insert");
              continue;
            }
            if (reporter && countsTowardsAttemptLimit(classified.code) && (await follower(doc)) !== "given-up") {
              const attempts = await reporter.temporaryFailure(doc, classified);
              if (attempts >= MAX_TEMPORARY_ATTEMPTS) {
                const error = { kind: "permanent", code: "too_many_attempts", params: { last: classified.code } } as const;
                await reject(doc, error, outcome.phase === "insert");
                continue;
              }
            }
            retryReasons.push(`${id}: ${classified.code}`);
            if (classified.code === "network" || classified.code === "auth") {
              await reporter?.unreachable();
              break; // the next rows would fail too
            }
          }

          if (retryReasons.length > 0) throw new PushRetryError(retryReasons);
          for (const row of rows) settled.delete((row.newDocumentState as any)[primaryPath]);
          return conflicts;
        },
      }
    : undefined;

  const state = new RxReplicationState<any, SupabaseCheckpoint>(
    options.replicationIdentifier,
    collection,
    DELETED_FIELD,
    pull,
    push,
    options.live ?? true,
    options.retryTime ?? 5000,
    options.autoStart ?? true,
    false // keep replicating in the background tab that holds leadership
  );
  state.onCancel.push(() => settled.clear());
  const waitForLeadership = options.waitForLeadership ?? true;
  if (!options.beforeStart) startReplicationOnLeaderShip(waitForLeadership, state);
  else void prepareAndStart(options.beforeStart, waitForLeadership, state);
  return state;
}
