import { isoToMicros } from "@/lib/rxdb/sync/timestamps";
import { FunctionError, replaceMatchRecord } from "./replace-match-record";

export type Row = Record<string, any>;
export interface FakeError {
  code: string;
  message: string;
  details: string | null;
  hint: string | null;
}
export interface FakeResponse {
  data: any;
  error: FakeError | null;
  status: number;
}
export interface ForeignKey {
  table: string;
  column: string;
  refTable: string;
}
export interface FakeServerOptions {
  /** Column names per table (local schema properties + server-only columns). */
  tables: Record<string, string[]>;
  foreignKeys?: ForeignKey[];
  /** Tables guarded by the scorer trigger (besides `matches`). */
  scorerTables?: string[];
}
export interface ClientContext {
  online?: () => boolean;
  userId?: string;
  userName?: string | null;
  /** Whether the client holds a session (default true); without one supabase-js sends the anon key. */
  signedIn?: () => boolean;
  /** Whose session it is, when the test cares. */
  sessionUser?: () => string | undefined;
}
/** `anon-rls`: the request went out with the anon key (no session) and RLS refused it. */
export type Fault =
  | "network"
  | "timeout"
  | "jwt-expired"
  | "anon-rls" | "forbidden"
  | "server-error"
  | "statement-timeout"
  | "deadlock";
export interface LoggedRequest {
  table: string;
  op: string;
  columns?: string;
  headers: Record<string, string>;
  ids: string[];
  status: number;
  code: string | null;
}

type Filter = (row: Row) => boolean;
type RequestFilter = (request: FakeQuery | FakeRpc) => boolean;

/** Rows an RLS `USING` clause hides from UPDATE (and, if unreadable, from SELECT too). */
interface HiddenRows {
  predicate: (row: Row) => boolean;
  unreadable: boolean;
}

function compare(a: unknown, b: unknown): number {
  if (a === null || a === undefined || b === null || b === undefined) {
    return (a ?? null) === (b ?? null) ? 0 : Number.NaN;
  }
  const am = isoToMicros(a);
  const bm = isoToMicros(b);
  if (am !== null && bm !== null) return am - bm;
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "boolean" || typeof b === "boolean") return String(a) === String(b) ? 0 : Number.NaN;
  const as = String(a);
  const bs = String(b);
  return as === bs ? 0 : as < bs ? -1 : 1;
}

/** Parses the checkpoint filter `replication.ts` sends: `"m".gt.X,and("m".eq.X,"id".gt.Y)`. */
function parseCheckpointOr(expression: string): Filter {
  const match = /^"([^"]+)"\.gt\.([^,]+),and\("([^"]+)"\.eq\.([^,]+),"([^"]+)"\.gt\.([^)]+)\)$/.exec(expression);
  if (!match) throw new Error(`fake supabase: unsupported or() filter ${expression}`);
  const [, column, value, , , idColumn, id] = match;
  return (row) =>
    compare(row[column], value) > 0 || (compare(row[column], value) === 0 && compare(row[idColumn], id) > 0);
}

const ok = (data: unknown, status = 200): FakeResponse => ({ data, error: null, status });
const fail = (status: number, code: string, message: string, details: string | null = null): FakeResponse => ({
  data: null,
  error: { code, message, details, hint: null },
  status,
});
const networkError = (): FakeResponse => fail(0, "", "TypeError: Failed to fetch");

function faultResponse(fault: Fault): FakeResponse {
  switch (fault) {
    case "network":
      return networkError();
    case "timeout":
      return fail(0, "20", "AbortError: The operation was aborted.");
    case "jwt-expired":
      return fail(401, "PGRST303", "JWT expired");
    case "anon-rls":
      return fail(401, "42501", "permission denied for table");
    case "forbidden":
      return fail(403, "42501", "not allowed");
    case "server-error":
      return fail(503, "", "Service Unavailable");
    case "statement-timeout":
      return fail(500, "57014", "canceling statement due to statement timeout");
    case "deadlock":
      return fail(500, "40P01", "deadlock detected");
  }
}

export class FakeQuery implements PromiseLike<FakeResponse> {
  op: "select" | "insert" | "update" = "select";
  payload: Row | Row[] | undefined;
  filters: Filter[] = [];
  orders: Array<{ column: string; ascending: boolean }> = [];
  max: number | undefined;
  returnRows = false;
  headers: Record<string, string> = {};
  private idFilters: string[] = [];
  private signal: AbortSignal | undefined;

  constructor(
    private readonly server: FakeSupabaseServer,
    readonly table: string,
    readonly context: ClientContext
  ) {}

  columns = "*";
  select(columns = "*"): this {
    this.columns = columns;
    if (this.op !== "select") this.returnRows = true;
    return this;
  }
  /** Several rows are one request: written whole or not at all. */
  insert(rows: Row | Row[]): this {
    this.op = "insert";
    this.payload = rows;
    return this;
  }
  update(patch: Row): this {
    this.op = "update";
    this.payload = patch;
    return this;
  }
  eq(column: string, value: unknown): this {
    if (column === "id") this.idFilters.push(String(value));
    this.filters.push((row) => compare(row[column], value) === 0);
    return this;
  }
  is(column: string, value: unknown): this {
    this.filters.push((row) =>
      value === null ? row[column] === null || row[column] === undefined : row[column] === value
    );
    return this;
  }
  in(column: string, values: unknown[]): this {
    if (column === "id") this.idFilters.push(...values.map(String));
    this.filters.push((row) => values.some((value) => compare(row[column], value) === 0));
    return this;
  }
  gt(column: string, value: unknown): this {
    this.filters.push((row) => compare(row[column], value) > 0);
    return this;
  }
  or(expression: string): this {
    this.filters.push(parseCheckpointOr(expression));
    return this;
  }
  order(column: string, options?: { ascending?: boolean }): this {
    this.orders.push({ column, ascending: options?.ascending !== false });
    return this;
  }
  limit(count: number): this {
    this.max = count;
    return this;
  }
  setHeader(name: string, value: string): this {
    this.headers[name.toLowerCase()] = value;
    return this;
  }
  /** Like postgrest-js: once the signal aborts, the request answers with an AbortError (status 0). */
  abortSignal(signal: AbortSignal): this {
    this.signal = signal;
    return this;
  }
  sentRows(): Row[] {
    if (!this.payload) return [];
    return Array.isArray(this.payload) ? this.payload : [this.payload as Row];
  }
  ids(): string[] {
    const ids = this.sentRows().flatMap((row) => (row.id ? [String(row.id)] : []));
    return ids.length > 0 ? ids : this.idFilters;
  }
  then<A = FakeResponse, B = never>(
    onfulfilled?: ((value: FakeResponse) => A | PromiseLike<A>) | null,
    onrejected?: ((reason: unknown) => B | PromiseLike<B>) | null
  ): PromiseLike<A | B> {
    const run = this.server.delay(this.table, this).then(() => this.server.execute(this));
    const signal = this.signal;
    if (!signal) return run.then(onfulfilled, onrejected);
    const aborted = new Promise<FakeResponse>((resolve) => {
      const answer = () => resolve(fail(0, "", "AbortError: This operation was aborted"));
      if (signal.aborted) answer();
      else signal.addEventListener("abort", answer, { once: true });
    });
    return Promise.race([run, aborted]).then(onfulfilled, onrejected);
  }
}

export class FakeRpc implements PromiseLike<FakeResponse> {
  readonly op = "rpc";
  headers: Record<string, string> = {};
  constructor(
    private readonly server: FakeSupabaseServer,
    readonly name: string,
    readonly params: Record<string, any>,
    readonly context: ClientContext
  ) {}
  setHeader(name: string, value: string): this {
    this.headers[name.toLowerCase()] = value;
    return this;
  }
  ids(): string[] {
    return [String(this.params.p_match_id ?? "")];
  }
  then<A = FakeResponse, B = never>(
    onfulfilled?: ((value: FakeResponse) => A | PromiseLike<A>) | null,
    onrejected?: ((reason: unknown) => B | PromiseLike<B>) | null
  ): PromiseLike<A | B> {
    return this.server.delay(`rpc:${this.name}`, this).then(() => this.server.executeRpc(this)).then(onfulfilled, onrejected);
  }
}

export class FakeSupabaseServer {
  readonly tables = new Map<string, Map<string, Row>>();
  readonly log: LoggedRequest[] = [];
  /** Whole server unreachable (every client). */
  offline = false;
  /** Delay before each request is processed. */
  latencyMs = 0;
  /** Called after each write that changed the server, with how many there were so far. */
  onWrite: ((count: number, query: FakeQuery) => void) | null = null;
  /** Called once an RPC was executed, before its answer leaves. */
  onRpc: ((name: string, response: FakeResponse, deviceId: string | undefined) => void) | null = null;
  private writes = 0;
  private readonly hung = new Map<string, RequestFilter>();
  private readonly hungRequests: Array<() => void> = [];
  private readonly columns = new Map<string, Set<string>>();
  private readonly faults: Fault[] = [];
  private readonly writeFaults: Fault[] = [];
  private readonly tableFaults = new Map<string, Fault[]>();
  private readonly lostResponses = new Map<string, number>();
  private readonly writeDenials = new Map<string, { predicate: (row: Row) => boolean; status: number; code: string }>();
  private readonly updateHidden = new Map<string, HiddenRows>();
  private readonly ignored = new Map<string, (row: Row) => boolean>();
  private readonly triggers = new Map<string, (row: Row) => Row>();
  private readonly missingFunctions = new Set<string>();
  private lastMicros = 0;

  constructor(private readonly options: FakeServerOptions) {
    for (const [table, columns] of Object.entries(options.tables)) {
      this.tables.set(table, new Map());
      this.columns.set(table, new Set(columns));
    }
  }

  /** Strictly increasing server clock in Postgres' format (microseconds, +00:00). */
  now(): string {
    const micros = Math.max(Date.now() * 1000, this.lastMicros + 1);
    this.lastMicros = micros;
    const ms = Math.floor(micros / 1000);
    return `${new Date(ms).toISOString().slice(0, 23)}${String(micros % 1000).padStart(3, "0")}+00:00`;
  }

  client(context: ClientContext = {}): any {
    return {
      from: (table: string) => new FakeQuery(this, table, context),
      rpc: (name: string, params: Record<string, any>) => new FakeRpc(this, name, params, context),
      auth: {
        getSession: async () => ({
          data: {
            session: (context.signedIn?.() ?? true)
              ? { access_token: "x", ...(context.sessionUser && { user: { id: context.sessionUser() } }) }
              : null,
          },
          error: null,
        }),
      },
    };
  }

  delay(target: string, request: FakeQuery | FakeRpc): Promise<void> {
    const hang = this.hung.get(target);
    if (hang?.(request)) return new Promise((resolve) => this.hungRequests.push(resolve));
    return this.latencyMs > 0 ? new Promise((resolve) => setTimeout(resolve, this.latencyMs)) : Promise.resolve();
  }

  /**
   * Requests to this table (or RPC, as `rpc:<name>`) are accepted but never answered until releaseHung().
   * `when` narrows it to some requests of the table (default: all).
   */
  hang(target: string, when: RequestFilter = () => true): void {
    this.hung.set(target, when);
  }
  /** How many requests are waiting for releaseHung(). */
  get hungCount(): number {
    return this.hungRequests.length;
  }
  /** Lets only the request that has waited longest through. */
  releaseOldest(): void {
    this.hungRequests.shift()?.();
  }
  /** Stops hanging and lets the hung requests through. */
  releaseHung(): void {
    this.hung.clear();
    for (const release of this.hungRequests.splice(0)) release();
  }

  // ---- test controls ----
  failNext(...faults: Fault[]): void {
    this.faults.push(...faults);
  }
  /** Like failNext, but only inserts and updates get the faults (pulls go through). */
  failNextWrites(...faults: Fault[]): void {
    this.writeFaults.push(...faults);
  }
  /** Like failNext, but only requests to this table (or RPC, as `rpc:<name>`) get the faults. */
  failNextOn(table: string, ...faults: Fault[]): void {
    this.tableFaults.set(table, [...(this.tableFaults.get(table) ?? []), ...faults]);
  }
  /** Drops the faults queued by failNext, failNextWrites and failNextOn that haven't been used yet. */
  clearFaults(): void {
    this.faults.length = 0;
    this.writeFaults.length = 0;
    this.tableFaults.clear();
    this.lostResponses.clear();
  }
  /** The next `count` writes to this table (or calls of this RPC, `rpc:<name>`) commit, but their responses are lost (status 0). */
  loseNextResponse(table: string, count = 1): void {
    this.lostResponses.set(table, (this.lostResponses.get(table) ?? 0) + count);
  }
  /** Refuses the writes of these rows: a policy unless told otherwise (a check, an error the app doesn't know). */
  denyWrites(table: string, predicate: (row: Row) => boolean, { status, code } = { status: 403, code: "42501" }): void {
    this.writeDenials.set(table, { predicate, status, code });
  }
  private denial(table: string, row: Row): FakeResponse | null {
    const denial = this.writeDenials.get(table);
    return denial?.predicate(row) ? fail(denial.status, denial.code, `write refused on table "${table}"`) : null;
  }
  allowWrites(table: string): void {
    this.writeDenials.delete(table);
  }
  /**
   * RLS `USING` filters these rows out of UPDATEs: PostgREST answers `[]`
   * (no error, status 200), as for a non-owner or a request sent with the anon key.
   */
  hideFromUpdates(
    table: string,
    predicate: (row: Row) => boolean,
    options: { unreadable?: boolean } = {}
  ): void {
    this.updateHidden.set(table, { predicate, unreadable: options.unreadable ?? false });
  }
  /** Writes to these rows do nothing and say nothing: 200, with only the other rows in the answer. */
  ignoreWrites(table: string, predicate: (row: Row) => boolean): void {
    this.ignored.set(table, predicate);
  }
  heedWrites(table: string): void {
    this.ignored.delete(table);
  }
  /** A BEFORE trigger of this table: what it returns is stored in place of the row. */
  setTrigger(table: string, trigger: (row: Row) => Row): void {
    this.triggers.set(table, trigger);
  }
  dropTrigger(table: string): void {
    this.triggers.delete(table);
  }
  /** As long as its SQL wasn't applied to the database, a function doesn't exist. */
  dropFunction(name: string): void {
    this.missingFunctions.add(name);
  }
  createFunction(name: string): void {
    this.missingFunctions.delete(name);
  }
  showToUpdates(table: string): void {
    this.updateHidden.delete(table);
  }
  dropColumn(table: string, column: string): void {
    this.columns.get(table)!.delete(column);
  }
  row(table: string, id: string): Row | undefined {
    const row = this.tables.get(table)!.get(id);
    return row ? { ...row } : undefined;
  }
  rows(table: string, predicate: (row: Row) => boolean = () => true): Row[] {
    return [...this.tables.get(table)!.values()].filter(predicate).map((row) => ({ ...row }));
  }
  /** Inserts a row directly, as if it already existed on the server. */
  seed(table: string, row: Row): Row {
    const now = this.now();
    const full = { _deleted: false, created_at: now, updated_at: now, ...row, _modified: now };
    this.tables.get(table)!.set(row.id, full);
    return { ...full };
  }
  /**
   * Like seed, with a given `_modified`: several rows can share one (right after the
   * migration every existing row has the same `_modified`).
   */
  seedAt(table: string, row: Row, modified: string): Row {
    const full = { _deleted: false, created_at: modified, updated_at: modified, ...row, _modified: modified };
    this.tables.get(table)!.set(row.id, full);
    return { ...full };
  }
  /** An edit made from another screen (API layer: no x-device-id header, so updated_at is bumped). */
  editAsWebsite(table: string, id: string, patch: Row): void {
    const row = this.tables.get(table)!.get(id);
    if (!row) throw new Error(`fake supabase: no ${table} row ${id}`);
    const now = this.now();
    Object.assign(row, patch, { updated_at: now, _modified: now });
  }
  hardDelete(table: string, id: string): void {
    this.tables.get(table)!.delete(id);
  }
  setScorer(matchId: string, scorer: { deviceId: string; userId?: string; name?: string | null; label?: string }): void {
    const match = this.tables.get("matches")!.get(matchId);
    if (!match) throw new Error(`fake supabase: no match ${matchId}`);
    const now = this.now();
    Object.assign(match, {
      scorer_device_id: scorer.deviceId,
      scorer_user_id: scorer.userId ?? "user-2",
      scorer_name: scorer.name ?? "Sam",
      scorer_device_label: scorer.label ?? "iPad",
      scorer_claimed_at: now,
      _modified: now,
    });
  }
  responseCodes(): string[] {
    return this.log.map((entry) => entry.code).filter((code): code is string => !!code);
  }

  // ---- request handling ----
  execute(query: FakeQuery): FakeResponse {
    const response = this.run(query);
    this.log.push({
      table: query.table,
      op: query.op,
      columns: query.columns,
      headers: { ...query.headers },
      ids: query.ids(),
      status: response.status,
      code: response.error?.code || null,
    });
    if (query.op !== "select" && response.status >= 200 && response.status < 300) this.onWrite?.(++this.writes, query);
    return response;
  }

  executeRpc(call: FakeRpc): FakeResponse {
    const response = this.runRpc(call);
    this.log.push({
      table: `rpc:${call.name}`,
      op: call.op,
      headers: { ...call.headers },
      ids: call.ids(),
      status: response.status,
      code: response.error?.code || null,
    });
    this.onRpc?.(call.name, response, call.headers["x-device-id"]);
    return response;
  }

  private unreachable(context: ClientContext): FakeResponse | null {
    if (this.offline || context.online?.() === false) return networkError();
    const fault = this.faults.shift();
    return fault ? faultResponse(fault) : null;
  }

  private run(query: FakeQuery): FakeResponse {
    const blocked = this.unreachable(query.context);
    if (blocked) return blocked;
    const tableFault = this.tableFaults.get(query.table)?.shift();
    if (tableFault) return faultResponse(tableFault);
    const table = this.tables.get(query.table);
    if (!table) return fail(404, "42P01", `relation "public.${query.table}" does not exist`);
    if (query.op === "select") return this.select(query, table);
    const writeFault = this.writeFaults.shift();
    if (writeFault) return faultResponse(writeFault);
    return query.op === "update" ? this.update(query, table) : this.insert(query, table);
  }

  private select(query: FakeQuery, table: Map<string, Row>): FakeResponse {
    const hidden = this.updateHidden.get(query.table);
    let rows = [...table.values()].filter(
      (row) => query.filters.every((filter) => filter(row)) && !(hidden?.unreadable && hidden.predicate(row))
    );
    for (const { column, ascending } of [...query.orders].reverse()) {
      rows.sort((a, b) => (ascending ? 1 : -1) * (compare(a[column], b[column]) || 0));
    }
    if (query.max !== undefined) rows = rows.slice(0, query.max);
    return ok(rows.map((row) => ({ ...row })));
  }

  /** Every row is checked, as Postgres does, before any is written. */
  private insert(query: FakeQuery, table: Map<string, Row>): FakeResponse {
    const deviceId = query.headers["x-device-id"] ?? null;
    const now = this.now(); // now() is the same for the whole transaction
    const written: Row[] = [];
    for (const input of query.sentRows()) {
      const unknown = this.unknownColumn(query.table, input);
      if (unknown) return fail(400, "PGRST204", `Could not find the '${unknown}' column of '${query.table}' in the schema cache`);
      // BEFORE INSERT triggers and the INSERT policies come before the unique check.
      const scorerFault = this.checkScorer(query.table, input, undefined, deviceId);
      if (scorerFault) return scorerFault;
      const denied = this.denial(query.table, input);
      if (denied) return denied;
      if (table.has(input.id)) {
        return fail(409, "23505", "duplicate key value violates unique constraint", `Key (id)=(${input.id}) already exists.`);
      }
      const fkFault = this.checkForeignKeys(query.table, input);
      if (fkFault) return fkFault;
      const row: Row = { _deleted: false, created_at: now, updated_at: now, ...input };
      if (!this.ignored.get(query.table)?.(input)) written.push({ ...this.stored(query.table, row), _modified: now });
    }
    for (const row of written) table.set(row.id, row);
    if (written.length > 0 && this.consumeLostResponse(query.table)) return networkError();
    return ok(query.returnRows ? written.map((row) => ({ ...row })) : null, 201);
  }

  private update(query: FakeQuery, table: Map<string, Row>): FakeResponse {
    const deviceId = query.headers["x-device-id"] ?? null;
    const patch = query.payload as Row;
    const unknown = this.unknownColumn(query.table, patch);
    if (unknown) return fail(400, "PGRST204", `Could not find the '${unknown}' column of '${query.table}' in the schema cache`);
    const hidden = this.updateHidden.get(query.table);
    const matching = [...table.values()].filter((row) => query.filters.every((filter) => filter(row)));
    const targets = matching.filter((row) => !hidden?.predicate(row) && !this.ignored.get(query.table)?.(row));
    if (hidden && targets.length < matching.length && targets.length === 0) {
      return { data: query.returnRows ? [] : null, error: null, status: 200 };
    }
    // One statement: every row is checked before any is written, so a refused row leaves all untouched.
    const changes = targets.map((previous) => ({ previous, next: { ...previous, ...patch } as Row }));
    const patched = new Set(Object.keys(patch));
    for (const { previous, next } of changes) {
      const scorerFault = this.checkScorer(query.table, next, previous, deviceId);
      if (scorerFault) return scorerFault;
      const denied = this.denial(query.table, next);
      if (denied) return denied;
      // Postgres checks a foreign key only when its column is part of the UPDATE.
      const fkFault = this.checkForeignKeys(query.table, next, patched);
      if (fkFault) return fkFault;
    }
    const updated: Row[] = [];
    const now = this.now();
    for (const change of changes) {
      const next = this.stored(query.table, change.next);
      // update_updated_at_column(): only requests without x-device-id get the server time.
      if (!deviceId) next.updated_at = now;
      next._modified = now;
      table.set(next.id, next);
      updated.push({ ...next });
    }
    if (updated.length > 0 && this.consumeLostResponse(query.table)) return networkError();
    return ok(query.returnRows ? updated : null);
  }

  private runRpc(call: FakeRpc): FakeResponse {
    const blocked = this.unreachable(call.context);
    if (blocked) return blocked;
    const rpcFault = this.tableFaults.get(`rpc:${call.name}`)?.shift();
    if (rpcFault) return faultResponse(rpcFault);
    if (this.missingFunctions.has(call.name)) return this.noFunction(call.name);
    if (call.name === "replace_match_record") return this.replaceRecord(call);
    // claim_match_scorer validates the device id before it looks at the match.
    if (call.name === "claim_match_scorer") {
      const deviceId = call.params.p_device_id;
      if (typeof deviceId !== "string" || deviceId.trim() === "") return fail(400, "22023", "invalid_device_id");
    }
    const match = this.tables.get("matches")!.get(call.params.p_match_id);
    if (!match) return fail(400, "P0002", "match_not_found");
    if (call.name === "get_match_scorer") return ok(this.scorerInfo(match));
    if (call.name === "claim_match_scorer") {
      // Its SELECT ... FOR UPDATE only finds the matches this user may update.
      if (this.updateHidden.get("matches")?.predicate(match)) return fail(400, "P0002", "match_not_found");
      const free = !match.scorer_device_id || match.scorer_device_id === call.params.p_device_id;
      if (free || call.params.p_force) {
        const now = this.now();
        Object.assign(match, {
          scorer_device_id: call.params.p_device_id,
          scorer_user_id: call.context.userId ?? "user-1",
          scorer_name: call.context.userName === undefined ? "Alex" : call.context.userName,
          scorer_device_label: call.params.p_label,
          scorer_claimed_at: now,
          _modified: now,
        });
        if (this.consumeLostResponse(`rpc:${call.name}`)) return networkError();
        return ok({ claimed: true, ...this.scorerInfo(match) });
      }
      return ok({ claimed: false, ...this.scorerInfo(match) });
    }
    return this.noFunction(call.name);
  }

  private noFunction(name: string): FakeResponse {
    return fail(404, "PGRST202", `Could not find the function public.${name} in the schema cache`);
  }

  private replaceRecord(call: FakeRpc): FakeResponse {
    // Granted to signed-in people only.
    if (call.context.signedIn?.() === false) return fail(401, "42501", `permission denied for function ${call.name}`);
    try {
      const replaced = replaceMatchRecord(
        {
          deviceId: call.headers["x-device-id"] ?? null,
          now: this.now(),
          rows: (table) => this.tables.get(table)!,
          hasColumn: (table, column) => this.columns.get(table)!.has(column),
          mayRead: (table, row) => !(this.updateHidden.get(table)?.unreadable && this.updateHidden.get(table)!.predicate(row)),
          mayUpdate: (table, row) => !this.updateHidden.get(table)?.predicate(row) && !this.ignored.get(table)?.(row),
          check: (table, row, columns) => {
            if (this.writeDenials.get(table)?.predicate(row)) throw new FunctionError("42501", `new row violates row-level security policy for table "${table}"`);
            const error = this.checkForeignKeys(table, row, columns)?.error;
            if (error) throw new FunctionError(error.code, error.message, error.details);
          },
          stored: (table, row) => this.stored(table, row),
        },
        call.params
      );
      if (this.consumeLostResponse(`rpc:${call.name}`)) return networkError();
      return ok({ replaced, ...this.scorerInfo(this.tables.get("matches")!.get(call.params.p_match_id)!) });
    } catch (error) {
      if (!(error instanceof FunctionError)) throw error;
      const status = { "42501": 403, "23503": 409, "23505": 409 }[error.code] ?? 400;
      return fail(status, error.code, error.message, error.details);
    }
  }

  /** The row as it is stored, once the table's trigger ran. */
  private stored(table: string, row: Row): Row {
    return this.triggers.get(table)?.({ ...row }) ?? row;
  }

  private scorerInfo(match: Row): Row {
    const times = [
      match._modified,
      ...["sets", "score_points", "player_stats", "events"].flatMap((table) =>
        this.rows(table, (row) => row.match_id === match.id).map((row) => row._modified)
      ),
    ].filter(Boolean);
    times.sort((a, b) => compare(a, b));
    return {
      scorer_device_id: match.scorer_device_id ?? null,
      scorer_user_id: match.scorer_user_id ?? null,
      scorer_name: match.scorer_name ?? null,
      scorer_device_label: match.scorer_device_label ?? null,
      scorer_claimed_at: match.scorer_claimed_at ?? null,
      last_activity_at: times.at(-1) ?? null,
    };
  }

  private checkScorer(table: string, next: Row, previous: Row | undefined, deviceId: string | null): FakeResponse | null {
    if (!deviceId) return null;
    const mismatch = fail(400, "P0001", "scorer_mismatch");
    if (table === "matches") {
      if (!previous?.scorer_device_id) return null;
      if (next.scorer_device_id !== previous.scorer_device_id) return null; // a claim
      return previous.scorer_device_id !== deviceId ? mismatch : null;
    }
    if (!this.options.scorerTables?.includes(table)) return null;
    const scorer = this.tables.get("matches")?.get(next.match_id)?.scorer_device_id;
    return scorer && scorer !== deviceId ? mismatch : null;
  }

  private consumeLostResponse(table: string): boolean {
    const left = this.lostResponses.get(table) ?? 0;
    if (left <= 0) return false;
    if (left === 1) this.lostResponses.delete(table);
    else this.lostResponses.set(table, left - 1);
    return true;
  }

  /** `columns`: only the foreign keys of these columns are checked (an UPDATE's patch); default all. */
  private checkForeignKeys(table: string, row: Row, columns?: ReadonlySet<string>): FakeResponse | null {
    for (const fk of this.options.foreignKeys ?? []) {
      if (fk.table !== table) continue;
      if (columns && !columns.has(fk.column)) continue;
      const value = row[fk.column];
      if (value === null || value === undefined) continue;
      if (!this.tables.get(fk.refTable)?.has(value)) {
        return fail(
          409,
          "23503",
          `insert or update on table "${table}" violates foreign key constraint "${table}_${fk.column}_fkey"`,
          `Key (${fk.column})=(${value}) is not present in table "${fk.refTable}".`
        );
      }
    }
    return null;
  }

  private unknownColumn(table: string, row: Row): string | null {
    const columns = this.columns.get(table)!;
    return Object.keys(row).find((key) => !columns.has(key)) ?? null;
  }
}
