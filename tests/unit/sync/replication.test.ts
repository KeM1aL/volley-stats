import { afterEach, describe, expect, it, vi } from "vitest";
import type { RxReplicationState } from "rxdb/plugins/replication";
import type { LocalDatabase } from "@/lib/rxdb/collections";
import { replicateSupabase } from "@/lib/rxdb/sync/replication";
import { toLocalRow } from "@/lib/rxdb/sync/helper";
import { readAssumedStates } from "@/lib/rxdb/sync/replication-meta";
import type { PushGate, PushReporter, RowFollower } from "@/lib/rxdb/sync/types";
import type { FakeQuery, FakeSupabaseServer } from "../fakes/fake-supabase";
import { createTestDb } from "../helpers/test-db";
import { createFakeServer } from "../helpers/server";
import { aSet, seedServerMatch, seedTeams } from "../helpers/fixtures";
import { holdsFor, sleep, waitFor } from "../helpers/wait";

function recordingReporter(neverUploaded = new Set<string>(), notCreatedHere = new Set<string>()) {
  const calls = {
    rejected: [] as Array<{ id: string; code: string; neverUploaded: boolean }>,
    otherScorer: 0,
    attempts: [] as string[],
    unreachable: 0,
  };
  const reporter: PushReporter = {
    rejected: async (doc, error, opts) => {
      calls.rejected.push({ id: doc.id, code: error.code, neverUploaded: opts.neverUploaded });
    },
    otherScorer: async () => {
      calls.otherScorer += 1;
    },
    unreachable: async () => {
      calls.unreachable += 1;
    },
    temporaryFailure: async (doc) => {
      calls.attempts.push(doc.id);
      return calls.attempts.filter((id) => id === doc.id).length;
    },
    neverUploaded: async (id) => neverUploaded.has(id),
    createdHere: async (id) => !notCreatedHere.has(id),
  };
  return { reporter, calls };
}

describe("replicateSupabase", () => {
  let db: LocalDatabase;
  let server: FakeSupabaseServer;
  let matchId: string;
  const states: RxReplicationState<any, any>[] = [];
  let signedIn = true;

  async function setup() {
    signedIn = true;
    server = createFakeServer();
    seedTeams(server);
    matchId = seedServerMatch(server);
    ({ db } = await createTestDb());
  }

  function replicate(
    table: "matches" | "sets",
    extra: {
      identifier?: string;
      gate?: PushGate;
      reporter?: PushReporter;
      pullBatchSize?: number;
      pullGate?: () => Promise<void>;
      refused?: (ids: string[]) => Promise<Set<string>>;
      beforeStart?: () => Promise<void>;
      waitForLeadership?: boolean;
    } = {}
  ) {
    const state = replicateSupabase({
      replicationIdentifier: extra.identifier ?? `test_${table}`,
      collection: db[table] as any,
      client: server.client({ signedIn: () => signedIn }),
      tableName: table,
      deviceId: "device-a",
      live: true,
      retryTime: 50,
      waitForLeadership: extra.waitForLeadership ?? false,
      beforeStart: extra.beforeStart,
      pull: {
        batchSize: extra.pullBatchSize,
        gate: extra.pullGate,
        refused: extra.refused,
        queryBuilder: (query) => (table === "matches" ? query.eq("id", matchId) : query.eq("match_id", matchId)),
      },
      push: { gate: extra.gate, reporter: extra.reporter },
    });
    states.push(state);
    return state;
  }

  afterEach(async () => {
    await Promise.all(states.splice(0).map((state) => state.cancel()));
    await db?.remove();
  });

  it("keeps every update of a set (updates used to be discarded as conflicts)", async () => {
    await setup();
    const state = replicate("sets");
    await state.awaitInitialReplication();
    const set = aSet(matchId);
    await db.sets.insert(set as any);
    for (let score = 1; score <= 5; score++) {
      await db.sets.findOne(set.id).update({ $set: { home_score: score } });
      await waitFor(() => server.row("sets", set.id)?.home_score === score, { message: `score ${score} uploaded` });
    }
    for (let score = 6; score <= 10; score++) await db.sets.findOne(set.id).update({ $set: { home_score: score } });
    await waitFor(() => server.row("sets", set.id)?.home_score === 10, { message: "score 10 uploaded" });
    await state.awaitInSync();
    expect((await db.sets.findOne(set.id).exec())!.home_score).toBe(10);
  });

  it("keeps the device's version when the server row changed under it", async () => {
    await setup();
    const state = replicate("sets");
    await state.awaitInitialReplication();
    const set = aSet(matchId);
    await db.sets.insert(set as any);
    await waitFor(() => !!server.row("sets", set.id), { message: "set uploaded" });
    server.editAsWebsite("sets", set.id, { home_score: 99 });
    await db.sets.findOne(set.id).update({ $set: { home_score: 3 } });
    await waitFor(() => server.row("sets", set.id)?.home_score === 3, { message: "device version on the server" });
    await state.awaitInSync();
    expect((await db.sets.findOne(set.id).exec())!.home_score).toBe(3);
  });

  it("does not put back a version read before this device's upload of a newer one", async () => {
    await setup();
    let pass = async () => {};
    const state = replicate("sets", { pullGate: () => pass() });
    await state.awaitInitialReplication();
    const set = aSet(matchId);
    await db.sets.insert(set as any);
    await waitFor(() => !!server.row("sets", set.id), { message: "set uploaded" });
    await state.awaitInSync();

    // A pull reads 1-0 and is slow to end; 2-0 is recorded and uploaded meanwhile.
    server.editAsWebsite("sets", set.id, { home_score: 1 });
    let read = false;
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    pass = () => {
      read = true;
      return slow;
    };
    state.reSync();
    await waitFor(() => read, { message: "the older version read" });
    await db.sets.findOne(set.id).update({ $set: { home_score: 2 } });
    await waitFor(() => server.row("sets", set.id)?.home_score === 2, { message: "2-0 uploaded" });
    await sleep(100); // RxDB records what the server has
    const shown: number[] = [];
    const watch = db.sets.$.subscribe((event) => shown.push(event.documentData.home_score!));
    release();
    await sleep(300);
    watch.unsubscribe();
    expect(shown, "1-0 never comes back, not even for a moment").not.toContain(1);
    expect((await db.sets.findOne(set.id).exec())!.home_score).toBe(2);
  });

  it.each(["nothing was read before", "after another read"])("shows a version the server got after this device's upload, when a slow read brings it: %s", async (when) => {
    await setup();
    const [before, set, after] = [1, 2, 3].map((set_number) => aSet(matchId, { set_number }));
    const isRead = (query: unknown) => (query as FakeQuery).op === "select" && (query as FakeQuery).ids().length === 0;
    const reads = () => server.log.filter((request) => request.table === "sets" && request.op === "select" && request.ids.length === 0).length;
    if (when === "after another read") server.seed("sets", before);
    const state = replicate("sets");
    await state.awaitInitialReplication();
    for (const row of [set, after]) await db.sets.insert(row as any);
    await waitFor(() => !!server.row("sets", after.id), { message: "uploaded" });
    await state.awaitInSync();
    await sleep(100);
    // The server serves the read once this device's change is uploaded, and the website made another one.
    server.hang("sets", isRead);
    state.reSync();
    await waitFor(() => server.hungCount > 0, { message: "the read" });
    await db.sets.findOne(set.id).update({ $set: { home_score: 1 } });
    await waitFor(() => server.row("sets", set.id)?.home_score === 1, { message: "this device's version uploaded" });
    await sleep(100); // RxDB records what the server has
    server.editAsWebsite("sets", set.id, { home_score: 2 });
    server.editAsWebsite("sets", after.id, { home_score: 7 });
    server.releaseHung();
    const score = async (id: string) => (await db.sets.findOne(id).exec())?.home_score;
    await waitFor(async () => (await score(set.id)) === 2 && (await score(after.id)) === 7, { message: "the last versions" });
    const count = reads();
    await sleep(300);
    expect(reads(), "and no more reads").toBe(count);
    expect(server.row("sets", set.id)!.home_score).toBe(2);
  });

  it("drops server-only columns when pulling", async () => {
    await setup();
    server.setScorer(matchId, { deviceId: "device-b" });
    const state = replicate("matches");
    await state.awaitInitialReplication();
    const local = (await db.matches.findOne(matchId).exec())!.toJSON() as Record<string, unknown>;
    expect(local.id).toBe(matchId);
    expect(local).not.toHaveProperty("scorer_device_id");
    expect(local).not.toHaveProperty("_modified");
  });

  it("pulls new rows with the _modified checkpoint", async () => {
    await setup();
    server.seed("sets", aSet(matchId, { set_number: 1 }));
    const state = replicate("sets");
    await state.awaitInitialReplication();
    server.seed("sets", aSet(matchId, { set_number: 2 }));
    state.reSync();
    await waitFor(async () => (await db.sets.find().exec()).length === 2, { message: "second set pulled" });
  });

  it("pulls every row when several share one _modified across batch boundaries", async () => {
    await setup();
    const shared = server.now(); // right after the migration, every existing row has the same _modified
    const tied = [1, 2, 3, 4, 5].map((n) => server.seedAt("sets", aSet(matchId, { set_number: n }), shared));
    const later = server.seed("sets", aSet(matchId, { set_number: 6 }));
    const state = replicate("sets", { pullBatchSize: 2 });
    await state.awaitInitialReplication();
    const local = (await db.sets.find().exec()).map((doc) => doc.id).sort();
    expect(local).toEqual([...tied.map((row) => row.id), later.id].sort());
  });

  it("does not raise a conflict when an insert's response was lost", async () => {
    await setup();
    const state = replicate("sets");
    await state.awaitInitialReplication();
    const conflicts: unknown[] = [];
    state.conflict$.subscribe((conflict) => conflicts.push(conflict));
    server.loseNextResponse("sets");
    const set = aSet(matchId);
    await db.sets.insert(set as any);
    await waitFor(
      () => server.log.filter((entry) => entry.table === "sets" && entry.op === "insert" && entry.ids.includes(set.id)).length >= 2,
      { message: "insert retried" }
    );
    await state.awaitInSync();
    expect(conflicts).toHaveLength(0);
  });

  it("keeps an edit made after an interrupted insert", async () => {
    await setup();
    const state = replicate("sets");
    await state.awaitInitialReplication();
    server.loseNextResponse("sets");
    const set = aSet(matchId);
    await db.sets.insert(set as any);
    await waitFor(() => !!server.row("sets", set.id), { message: "insert committed" });
    await db.sets.findOne(set.id).update({ $set: { home_score: 4 } });
    await waitFor(() => server.row("sets", set.id)?.home_score === 4, { message: "edit uploaded" });
  });

  it("does not let a stale local copy overwrite a later website correction", async () => {
    await setup();
    const set = aSet(matchId, { home_score: 7, updated_at: "2026-01-01T00:00:00.000Z" });
    server.seed("sets", { ...set });
    server.editAsWebsite("sets", set.id, { home_score: 10 });
    await db.sets.insert(set as any); // the copy an older app version left on the device
    const state = replicate("sets", { identifier: "fresh_after_upgrade" });
    await waitFor(async () => (await db.sets.findOne(set.id).exec())?.home_score === 10, { message: "device takes the correction" });
    await state.awaitInSync();
    expect(server.row("sets", set.id)!.home_score).toBe(10);
  });

  it("keeps sending the other rows when one is rejected", async () => {
    await setup();
    const { reporter, calls } = recordingReporter();
    server.denyWrites("sets", (row) => row.set_number === 1);
    const state = replicate("sets", { reporter });
    await state.awaitInitialReplication();
    const first = aSet(matchId, { set_number: 1 });
    const second = aSet(matchId, { set_number: 2 });
    await db.sets.insert(first as any);
    await db.sets.insert(second as any);
    await waitFor(() => !!server.row("sets", second.id), { message: "second set uploaded" });
    expect(server.row("sets", first.id)).toBeUndefined();
    expect(calls.rejected).toEqual([{ id: first.id, code: "rls", neverUploaded: true }]);
  });

  it("leaves alone an upgraded row the server already has when it refuses the write", async () => {
    await setup();
    // Copies an older app version left on the device (no pending entry), and an edit made on this device.
    const upgraded = aSet(matchId, { set_number: 1, home_score: 7 });
    const edited = aSet(matchId, { set_number: 2, home_score: 7 });
    server.seed("sets", { ...upgraded, home_score: 9 });
    server.seed("sets", { ...edited, home_score: 9 });
    server.denyWrites("sets", () => true); // a club member who isn't the team owner
    await db.sets.bulkInsert([upgraded as any, edited as any]);
    const { reporter, calls } = recordingReporter(new Set(), new Set([upgraded.id]));
    const state = replicate("sets", { reporter, identifier: "fresh_after_upgrade" });
    await waitFor(() => calls.rejected.length > 0, { message: "the edited row rejected" });
    await state.awaitInSync();
    await holdsFor(() => calls.rejected.length === 1 && calls.otherScorer === 0, 200, "the edited row stays the only rejection");
    expect(calls.rejected).toEqual([{ id: edited.id, code: "rls", neverUploaded: true }]);
  });

  it.each([
    ["later here", { home_score: 9, updated_at: "2026-01-01T00:00:00.000Z" }],
    ["removed there", { _deleted: true }],
  ])("doesn't take an upgraded row for the server's when it refuses the write and has another version: %s", async (_case, theirs) => {
    await setup();
    const upgraded = aSet(matchId, { home_score: 7 });
    server.seed("sets", { ...upgraded, ...theirs });
    server.denyWrites("sets", () => true);
    await db.sets.insert(upgraded as any);
    const { reporter, calls } = recordingReporter(new Set(), new Set([upgraded.id]));
    const refused = async () => new Set(calls.rejected.map(({ id }) => id));
    const state = replicate("sets", { reporter, refused, identifier: "fresh_after_upgrade" });
    await waitFor(() => calls.rejected.length > 0, { message: "rejected" });
    await state.awaitInSync();
    expect(calls.rejected).toEqual([{ id: upgraded.id, code: "rls", neverUploaded: true }]);
    expect((await db.sets.findOne(upgraded.id).exec())!.home_score).toBe(7);
  });

  describe("a row that was allowed to leave, then isn't any more", () => {
    const writes = () => server.log.filter((entry) => entry.table === "sets" && ["insert", "update"].includes(entry.op));
    const gate = (follower: RowFollower): PushGate => ({ check: async () => ({ kind: "send" }), follow: async () => follower });

    it("doesn't go without the session, lost while the gate was asked", async () => {
      await setup();
      const check = async () => {
        signedIn = false;
        return { kind: "send" } as const;
      };
      const { reporter, calls } = recordingReporter();
      const state = replicate("sets", { gate: { check }, reporter });
      await state.awaitInitialReplication();
      await db.sets.insert(aSet(matchId) as any);
      await waitFor(() => calls.unreachable > 1, { message: "no session" });
      expect(writes()).toEqual([]);
      expect(calls.rejected).toEqual([]);
    });

    it("isn't inserted when it was given up while the server was asked what it has", async () => {
      await setup();
      const set = aSet(matchId);
      let isGivenUp = false;
      const { reporter } = recordingReporter(new Set([set.id]));
      const state = replicate("sets", { gate: gate(async () => (isGivenUp ? "given-up" : "send")), reporter });
      await state.awaitInitialReplication();
      await db.sets.insert(set as any);
      await waitFor(() => !!server.row("sets", set.id), { message: "uploaded" });
      await state.awaitInSync();
      // The server lost it, and the next change finds no row.
      (server as any).tables.get("sets").delete(set.id);
      server.hang("sets", (query) => (query as FakeQuery).op === "select" && query.ids().includes(set.id));
      await db.sets.findOne(set.id).update({ $set: { home_score: 3 } });
      await waitFor(() => server.hungCount > 0, { message: "the question" });
      isGivenUp = true;
      server.releaseHung();
      await state.awaitInSync();
      expect(server.row("sets", set.id)).toBeUndefined();
    });

    it("isn't written as a copy of the server's before the server could be read, nor when it was given up meanwhile", async () => {
      await setup();
      let answer: Awaited<ReturnType<RowFollower>> = "copy";
      const isQuestion = (query: unknown) => (query as FakeQuery).op === "select" && (query as FakeQuery).ids().length > 0;
      const state = replicate("sets", { gate: gate(async () => answer) });
      await state.awaitInitialReplication();
      server.hang("sets", isQuestion);
      await db.sets.insert(aSet(matchId) as any);
      await waitFor(() => server.hungCount > 0, { message: "the question" });
      server.failNextOn("sets", "server-error");
      server.releaseOldest();
      await waitFor(() => server.hungCount > 0, { message: "the question again" });
      expect(writes()).toEqual([]);
      answer = "given-up";
      server.releaseHung();
      await state.awaitInSync();
      expect(writes()).toEqual([]);
    });

    it("is noted as the server's when it is a copy of it: the next change made there comes in", async () => {
      await setup();
      const set = aSet(matchId);
      server.seed("sets", set);
      await db.sets.insert(toLocalRow(db.sets as any, server.row("sets", set.id)!) as any);
      const state = replicate("sets", { gate: gate(async () => "copy") });
      await state.awaitInitialReplication();
      await state.awaitInSync();
      server.editAsWebsite("sets", set.id, { home_score: 5 });
      state.reSync();
      await waitFor(async () => (await db.sets.findOne(set.id).exec())!.home_score === 5, { message: "the change" });
      expect(writes()).toEqual([]);
    });

    it("is sent as a change made here when the server still has the version known: its entry went too early", async () => {
      await setup();
      const set = aSet(matchId);
      let answer: Awaited<ReturnType<RowFollower>> = "send";
      const state = replicate("sets", { gate: gate(async () => answer) });
      await state.awaitInitialReplication();
      await db.sets.insert(set as any);
      await waitFor(() => !!server.row("sets", set.id), { message: "uploaded" });
      await state.awaitInSync();
      answer = "copy";
      await db.sets.findOne(set.id).update({ $set: { home_score: 4 } });
      await waitFor(() => server.row("sets", set.id)!.home_score === 4, { message: "the change" });
    });

    it("doesn't cut the first pull short: a copy found equal during the read wasn't uploaded", async () => {
      await setup();
      const sets = [1, 2, 3, 4, 5].map((set_number) => aSet(matchId, { set_number }));
      for (const set of sets) server.seed("sets", set);
      // A first page was stored, and the app closed before RxDB noted it.
      for (const set of sets.slice(0, 2)) await db.sets.insert(toLocalRow(db.sets as any, server.row("sets", set.id)!) as any);
      const isRead = (query: unknown) => (query as FakeQuery).op === "select" && (query as FakeQuery).ids().length === 0;
      // Both copies are looked at once the read has left, and before it is answered.
      let start!: () => void;
      const reading = new Promise<void>((resolve) => (start = resolve));
      server.delay = (_, query) => {
        if (!isRead(query)) return reading;
        start();
        return sleep(100);
      };
      const state = replicate("sets", { gate: gate(async () => "copy"), pullBatchSize: 2 });
      await state.awaitInitialReplication();
      expect(await db.sets.find().exec()).toHaveLength(5);
      expect(writes()).toEqual([]);
    });

    it("isn't noted as the server's, nor counted as an attempt, once given up", async () => {
      await setup();
      const set = aSet(matchId, { home_score: 1 });
      let answer: Awaited<ReturnType<RowFollower>> = "send";
      const { reporter, calls } = recordingReporter();
      const state = replicate("sets", { gate: gate(async () => answer), reporter });
      await state.awaitInitialReplication();
      await db.sets.insert(set as any);
      await waitFor(() => !!server.row("sets", set.id), { message: "uploaded" });
      await state.awaitInSync();
      const known = async () => (await readAssumedStates(db, db.sets as any, "test_sets", [set.id])).get(set.id)?.home_score;
      expect(await known()).toBe(1);
      answer = "given-up";
      await db.sets.findOne(set.id).update({ $set: { home_score: 2 } });
      await state.awaitInSync();
      expect(await known()).toBe(1);
      expect(server.row("sets", set.id)!.home_score).toBe(1);

      answer = "send";
      server.denyWrites("sets", () => true, { status: 400, code: "54000" });
      server.hang("sets", (query) => (query as FakeQuery).op === "update");
      await db.sets.findOne(set.id).update({ $set: { home_score: 3 } });
      await waitFor(() => server.hungCount > 0, { message: "the change" });
      answer = "given-up";
      server.releaseHung();
      await state.awaitInSync();
      expect(calls.attempts).toEqual([]);
      expect(calls.rejected).toEqual([]);
    });
  });

  it("holds back rows the gate says must wait, without sending them", async () => {
    await setup();
    let ready = false;
    const gate: PushGate = { check: async () => (ready ? { kind: "send" } : { kind: "wait", reason: "parents" }) };
    const state = replicate("sets", { gate });
    await state.awaitInitialReplication();
    const set = aSet(matchId);
    await db.sets.insert(set as any);
    await holdsFor(() => !server.log.some((entry) => entry.table === "sets" && entry.op === "insert"), 200, "no insert while the gate says wait");
    ready = true;
    await waitFor(() => !!server.row("sets", set.id), { message: "set uploaded once the gate opened" });
  });

  it("asks the gate about the first row of a batch only, and sends nothing of the batch while it waits", async () => {
    await setup();
    let ready = false;
    const asked: string[] = [];
    const gate: PushGate = {
      check: async (doc) => {
        asked.push(doc.id);
        return ready ? { kind: "send" } : { kind: "wait", reason: "parents" };
      },
    };
    const state = replicate("sets", { gate });
    await state.awaitInitialReplication();
    const rows = [1, 2, 3].map((set_number) => aSet(matchId, { set_number }));
    await db.sets.bulkInsert(rows as any); // one push batch
    await waitFor(() => asked.length >= 3, { message: "several attempts while the gate waits" });
    // Every attempt stops at the first row: the later rows of the batch are never asked about.
    expect(new Set(asked).size).toBe(1);
    expect(rows.map((row) => row.id)).toContain(asked[0]);
    expect(server.log.some((entry) => entry.table === "sets" && entry.op === "insert")).toBe(false);
    ready = true;
    await waitFor(() => rows.every((row) => !!server.row("sets", row.id)), { message: "the whole batch uploaded once the gate opened" });
  });

  it("is cancelled only once what goes before its start is over, and never starts then", async () => {
    await setup();
    let end: () => void = () => undefined;
    const beforeStart = vi.fn(() => new Promise<void>((resolve) => (end = resolve)));
    const state = replicate("sets", { beforeStart });
    await waitFor(() => beforeStart.mock.calls.length === 1, { message: "the preparation" });
    let isCancelled = false;
    const cancelled = state.cancel().then(() => (isCancelled = true));
    await holdsFor(() => !isCancelled, 60, "the cancellation waits");
    end();
    await cancelled;
    await sleep(50);
    expect(state.wasStarted).toBe(false);
  });

  it("prepares nothing once cancelled while another tab leads", async () => {
    await setup();
    Object.defineProperty(db, "multiInstance", { value: true, configurable: true });
    let lead: () => void = () => undefined;
    vi.spyOn(db, "waitForLeadership").mockReturnValue(new Promise((resolve) => (lead = () => resolve(true))));
    const beforeStart = vi.fn(async () => undefined);
    await replicate("sets", { beforeStart, waitForLeadership: true }).cancel();
    lead();
    await sleep(50);
    expect(beforeStart).not.toHaveBeenCalled();
    Object.defineProperty(db, "multiInstance", { value: false, configurable: true });
  });

  it("refuses a replication with neither pull nor push", async () => {
    await setup();
    expect(() =>
      replicateSupabase({
        replicationIdentifier: "nothing",
        collection: db.sets as any,
        client: server.client({ signedIn: () => true }),
        tableName: "sets",
        waitForLeadership: false,
      })
    ).toThrow(/at least one of pull and push/);
  });

  it("does not resend or re-report a rejected row when another row of its batch is retried", async () => {
    await setup();
    const { reporter, calls } = recordingReporter();
    server.denyWrites("sets", (row) => row.set_number === 1);
    let ready = false;
    const gate: PushGate = {
      check: async (doc) =>
        doc.set_number === 2 && !ready ? { kind: "wait", reason: "parents" } : { kind: "send" },
    };
    const state = replicate("sets", { reporter, gate });
    await state.awaitInitialReplication();
    const first = aSet(matchId, { set_number: 1 });
    const second = aSet(matchId, { set_number: 2 });
    // bulkInsert so that both rows are in the same push batch
    await db.sets.bulkInsert([first as any, second as any]);
    await waitFor(() => calls.rejected.length === 1, { message: "the first set rejected" });
    // several retry cycles while the second set waits
    await holdsFor(
      () =>
        calls.rejected.length === 1 &&
        server.log.filter((entry) => entry.table === "sets" && entry.op === "insert" && entry.ids.includes(first.id)).length === 1,
      300,
      "the first set is rejected once and sent once while the second waits"
    );
    expect(calls.rejected).toEqual([{ id: first.id, code: "rls", neverUploaded: true }]);
    ready = true;
    await waitFor(() => !!server.row("sets", second.id), { message: "second set uploaded once the gate opened" });
    expect(calls.rejected).toHaveLength(1);
  });

  it("says that another device scores the match, and keeps the row to send", async () => {
    await setup();
    server.setScorer(matchId, { deviceId: "device-b" });
    const { reporter, calls } = recordingReporter();
    const state = replicate("sets", { reporter });
    await state.awaitInitialReplication();
    const set = aSet(matchId);
    await db.sets.insert(set as any);
    await waitFor(() => calls.otherScorer > 0, { message: "the other scorer reported" });
    expect(server.row("sets", set.id)).toBeUndefined();
    expect(calls.rejected).toEqual([]);
    server.setScorer(matchId, { deviceId: "device-a" });
    await waitFor(() => !!server.row("sets", set.id), { message: "sent once this device scores" });
  });

  it("retries through a network outage without counting attempts", async () => {
    await setup();
    const { reporter, calls } = recordingReporter();
    const state = replicate("sets", { reporter });
    await state.awaitInitialReplication();
    server.offline = true;
    const set = aSet(matchId);
    await db.sets.insert(set as any);
    await holdsFor(() => server.row("sets", set.id) === undefined, 300, "nothing stored while the server is offline");
    expect(calls.unreachable).toBeGreaterThan(0);
    server.offline = false;
    await waitFor(() => !!server.row("sets", set.id), { message: "uploaded after the outage" });
    expect(calls.attempts).toEqual([]);
    expect(calls.rejected).toEqual([]);
  });

  it("rejects a row whose parent never arrives after 20 attempts", async () => {
    await setup();
    const { reporter, calls } = recordingReporter();
    const state = replicate("sets", { reporter });
    await state.awaitInitialReplication();
    const orphan = aSet("20000000-0000-4000-8000-0000000000ff");
    await db.sets.insert(orphan as any);
    await waitFor(() => calls.rejected.some((call) => call.id === orphan.id), { message: "orphan rejected", timeoutMs: 15_000 });
    expect(calls.rejected.find((call) => call.id === orphan.id)!.code).toBe("too_many_attempts");
  });

  it("rejects, instead of re-creating, an update of a row deleted on the server", async () => {
    await setup();
    const { reporter, calls } = recordingReporter();
    const state = replicate("sets", { reporter });
    await state.awaitInitialReplication();
    const set = aSet(matchId);
    await db.sets.insert(set as any);
    await waitFor(() => !!server.row("sets", set.id), { message: "set uploaded" });
    server.hardDelete("sets", set.id);
    await db.sets.findOne(set.id).update({ $set: { home_score: 2 } });
    await waitFor(() => calls.rejected.some((call) => call.id === set.id), { message: "update rejected" });
    expect(calls.rejected[0].code).toBe("deleted_on_server");
    expect(server.row("sets", set.id)).toBeUndefined();
  });

  it("rejects an update the server silently refuses (RLS), without a request loop", async () => {
    await setup();
    const { reporter, calls } = recordingReporter();
    const state = replicate("sets", { reporter });
    await state.awaitInitialReplication();
    const set = aSet(matchId);
    await db.sets.insert(set as any);
    await waitFor(() => !!server.row("sets", set.id), { message: "set uploaded" });
    await state.awaitInSync();
    server.hideFromUpdates("sets", (row) => row.id === set.id);
    const updates = () => server.log.filter((entry) => entry.table === "sets" && entry.op === "update").length;
    const before = updates();
    await db.sets.findOne(set.id).update({ $set: { home_score: 2 } });
    await waitFor(() => calls.rejected.some((call) => call.id === set.id), { message: "update rejected" });
    // One UPDATE is sent and its refusal is final, so the row is not sent again. The margin of 2 allows
    // for a push RxDB may already have queued; a conflict loop sends dozens in 300 ms (no retryTime applies).
    await holdsFor(() => updates() - before <= 3, 300, "no request loop after the refusal");
    expect(calls.rejected).toEqual([{ id: set.id, code: "rls", neverUploaded: false }]);
    expect(server.row("sets", set.id)!.home_score).toBe(0);
  });

  it("waits, instead of rejecting, when an update without a session finds no row it can read", async () => {
    await setup();
    const { reporter, calls } = recordingReporter();
    const state = replicate("sets", { reporter });
    await state.awaitInitialReplication();
    const set = aSet(matchId);
    await db.sets.insert(set as any);
    await waitFor(() => !!server.row("sets", set.id), { message: "set uploaded" });
    await state.awaitInSync();
    // The session is lost while the UPDATE is on its way (anon key): RLS hides the row from it (200, `[]`) and from the read-back.
    server.hideFromUpdates(
      "sets",
      (row) => {
        if (row.id !== set.id) return false;
        signedIn = false;
        return true;
      },
      { unreadable: true }
    );
    await db.sets.findOne(set.id).update({ $set: { home_score: 2 } });
    await holdsFor(() => calls.rejected.length === 0, 300, "no rejection while signed out");
    signedIn = true;
    server.showToUpdates("sets");
    await waitFor(() => server.row("sets", set.id)?.home_score === 2, { message: "update uploaded once signed in again" });
    expect(calls.rejected).toEqual([]);
  });

  it("waits, instead of rejecting, when an update without a session reads back the unchanged row", async () => {
    await setup();
    const { reporter, calls } = recordingReporter();
    const state = replicate("sets", { reporter });
    await state.awaitInitialReplication();
    const set = aSet(matchId);
    await db.sets.insert(set as any);
    await waitFor(() => !!server.row("sets", set.id), { message: "set uploaded" });
    await state.awaitInSync();
    // The session is lost while the UPDATE is on its way: it is refused (200, `[]`) but match tables are publicly
    // readable, so the read-back finds the row unchanged. That is the anon key, not a permanent RLS refusal.
    server.hideFromUpdates("sets", (row) => {
      if (row.id !== set.id) return false;
      signedIn = false;
      return true;
    });
    const updates = () => server.log.filter((entry) => entry.table === "sets" && entry.op === "update").length;
    const before = updates();
    await db.sets.findOne(set.id).update({ $set: { home_score: 2 } });
    await waitFor(() => updates() > before, { message: "update refused" });
    await holdsFor(() => calls.rejected.length === 0, 300, "no rejection while signed out");
    signedIn = true;
    server.showToUpdates("sets");
    await waitFor(() => server.row("sets", set.id)?.home_score === 2, { message: "update uploaded once signed in again" });
    expect(calls.rejected).toEqual([]);
  });

  it("sends nothing without a session, so a session back right after an answer rejects no update", async () => {
    await setup();
    const { reporter, calls } = recordingReporter();
    const state = replicate("sets", { reporter });
    await state.awaitInitialReplication();
    const set = aSet(matchId);
    await db.sets.insert(set as any);
    await waitFor(() => !!server.row("sets", set.id), { message: "set uploaded" });
    await state.awaitInSync();
    // An UPDATE sent with the anon key matches nothing; judged with the session that came back meanwhile, it
    // would look like a final refusal.
    signedIn = false;
    server.hideFromUpdates("sets", () => {
      if (signedIn) return false;
      queueMicrotask(() => (signedIn = true));
      return true;
    });
    const updates = () => server.log.filter((entry) => entry.table === "sets" && entry.op === "update").length;
    const before = updates();
    await db.sets.findOne(set.id).update({ $set: { home_score: 2 } });
    await holdsFor(() => updates() === before && calls.rejected.length === 0, 300, "no update sent while signed out");
    signedIn = true;
    await waitFor(() => server.row("sets", set.id)?.home_score === 2, { message: "update uploaded once signed in again" });
    expect(calls.rejected).toEqual([]);
  });

  it("inserts a row the server never accepted when it is retried", async () => {
    await setup();
    const neverUploaded = new Set<string>();
    const { reporter } = recordingReporter(neverUploaded);
    const state = replicate("sets", { reporter });
    await state.awaitInitialReplication();
    server.denyWrites("sets", () => true);
    const set = aSet(matchId);
    neverUploaded.add(set.id);
    await db.sets.insert(set as any);
    await holdsFor(() => server.row("sets", set.id) === undefined, 200, "the denied row is not stored");
    server.allowWrites("sets");
    await db.sets.findOne(set.id).update({ $set: { home_score: 1 } });
    await waitFor(() => server.row("sets", set.id)?.home_score === 1, { message: "row inserted on retry" });
  });

  it("sends x-device-id with every request", async () => {
    await setup();
    const state = replicate("sets");
    await state.awaitInitialReplication();
    const set = aSet(matchId);
    await db.sets.insert(set as any);
    await waitFor(() => !!server.row("sets", set.id), { message: "set uploaded" });
    const requests = server.log.filter((entry) => entry.table === "sets");
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.every((entry) => entry.headers["x-device-id"] === "device-a")).toBe(true);
  });
});
