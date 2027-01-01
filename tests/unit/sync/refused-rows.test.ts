import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { docsEqual } from "@/lib/rxdb/sync/conflict-handler";
import { matchReplicationIdentifier } from "@/lib/rxdb/sync/match-sync";
import { readAssumedStates, toDocState, writeAssumedStates } from "@/lib/rxdb/sync/replication-meta";
import { MATCH_COLLECTIONS, type MatchCollectionName } from "@/lib/rxdb/sync/types";
import type { FakeQuery, FakeSupabaseServer } from "../fakes/fake-supabase";
import { anEvent, aSet, PLAYER_ID } from "../helpers/fixtures";
import { expectServerEqualsDevice, type TestDevice } from "../helpers/test-device";
import { sleep, waitFor } from "../helpers/wait";
import { setupManagerSuite } from "./manager-helpers";

/** What the person changes in a row of each table. */
const EDITS: Record<MatchCollectionName, Record<string, unknown>> = {
  matches: { home_score: 2 },
  sets: { home_score: 10, away_score: 10 },
  player_stats: { result: "error" },
  score_points: { away_score: 7 },
  events: { comment: "changed here" },
};
/** The ways a server says no to a change, for good. */
const REFUSALS: Record<string, (server: FakeSupabaseServer, table: string) => void> = {
  "403": (server, table) => server.denyWrites(table, () => true),
  "400": (server, table) => server.denyWrites(table, () => true, { status: 400, code: "23514" }),
  "200 with no row": (server, table) => server.hideFromUpdates(table, () => true),
  "too many attempts": (server, table) => server.denyWrites(table, () => true, { status: 400, code: "54000" }),
};

/** A change the server refused for good stays on this device until the person does something about it. */
describe("a refused change", () => {
  const suite = setupManagerSuite();
  let server: FakeSupabaseServer;
  let matchId: string;
  let d: TestDevice;
  let ids: Record<MatchCollectionName, string>;

  beforeEach(async () => {
    vi.spyOn(console, "debug").mockImplementation(() => undefined);
    server = suite.server();
    matchId = suite.matchId();
    d = await suite.device({ syncOptions: { retryTime: 5 } });
    await d.signIn();
    await d.scoreMatch(matchId);
    const [setId] = await d.recordSets(matchId, [2]);
    const event = anEvent(matchId, setId);
    await d.db.events.insert(event as any);
    await d.settle(matchId);
    const [stat] = await d.db.player_stats.find().exec();
    const [point] = await d.db.score_points.find().exec();
    ids = { matches: matchId, sets: setId, player_stats: stat.id, score_points: point.id, events: event.id };
  });
  afterEach(() => {
    server.releaseHung();
    vi.restoreAllMocks();
  });

  const rejected = (table: MatchCollectionName) => d.pending.count({ matchId, tables: [table], statuses: ["rejected"] });
  const stored = async (table: MatchCollectionName) => {
    const [row] = await (d.db[table] as any).storageInstance.findDocumentsById([ids[table]], true);
    return toDocState(row);
  };
  const change = async (table: MatchCollectionName, kind: string) => {
    const doc = await (d.db[table] as any).findOne(ids[table]).exec();
    if (kind === "removed") await doc.remove();
    else await doc.incrementalPatch({ ...EDITS[table], updated_at: new Date().toISOString() });
  };
  /** Brings the server's row, unchanged, in the next read: as after any write of it there. */
  const offerAgain = (table: MatchCollectionName) => {
    const { _modified, ...row } = server.row(table, ids[table])!;
    server.seed(table, row);
  };
  const isDownload = (query: unknown) => {
    const { op, orders } = query as FakeQuery;
    return op === "select" && orders?.[0]?.column === "_modified";
  };
  /** The app comes back, and every table is read once more, to the end. */
  async function download(table: MatchCollectionName): Promise<void> {
    const reads = () => server.log.filter((entry) => entry.table === table && entry.columns === "*" && entry.status === 200).length;
    const before = reads();
    d.platform.foreground();
    await waitFor(() => reads() > before, { message: "a read" });
    await sleep(40);
  }
  const allow = (table: MatchCollectionName) => {
    server.allowWrites(table);
    server.showToUpdates(table);
  };

  const ORDERS: Record<string, (table: MatchCollectionName, act: () => Promise<void>) => Promise<void>> = {
    "a read started before the refusal ends after it": async (table, act) => {
      offerAgain(table);
      server.hang(table, isDownload as any);
      d.platform.foreground();
      await waitFor(() => server.hungCount > 0, { message: "the read" });
      await act();
      server.releaseHung();
      await sleep(40);
      await download(table);
    },
    "a read starts after the refusal": async (table, act) => {
      await act();
      offerAgain(table);
      await download(table);
    },
    "the app is opened again, then reads": async (table, act) => {
      await act();
      await d.restart();
      offerAgain(table);
      await d.signIn();
      await download(table);
    },
  };

  const cases = MATCH_COLLECTIONS.flatMap((table) =>
    (table === "matches" ? ["changed"] : ["changed", "removed"]).flatMap((kind) =>
      Object.keys(REFUSALS).flatMap((refusal) => Object.keys(ORDERS).map((order) => [table, kind, refusal, order] as const))
    )
  );
  it.each(cases)("%s %s, %s: %s", async (table, kind, refusal, order) => {
    const theirs = server.row(table, ids[table])!;
    let mine: unknown;
    REFUSALS[refusal](server, table);
    await ORDERS[order](table, async () => {
      await change(table, kind);
      mine = await stored(table);
      await waitFor(async () => (await rejected(table)) === 1, { message: "refused" });
    });
    expect(await stored(table), "as the person left it").toEqual(mine);
    expect(await rejected(table)).toBe(1);

    allow(table);
    expect(await d.manager.retryRejected(matchId)).toBe(1);
    await d.settle(matchId);
    expect(await d.pending.count({ matchId })).toBe(0);
    const sent = server.row(table, ids[table])!;
    if (kind === "removed") expect(sent._deleted).toBe(true);
    else expect(sent).toMatchObject({ ...EDITS[table], id: theirs.id, _deleted: false });
    await vi.waitFor(() => expectServerEqualsDevice(d, matchId), { timeout: 3000 });
  });

  it("isn't noted as the server's version: that one stays known, and nothing is sent again by itself", async () => {
    REFUSALS["403"](server, "sets");
    const known = () => readAssumedStates(d.db, d.db.sets as any, matchReplicationIdentifier("sets", matchId), [ids.sets]);
    const before = (await known()).get(ids.sets);
    await change("sets", "changed");
    await waitFor(async () => (await rejected("sets")) === 1, { message: "refused" });
    await sleep(50);
    expect(docsEqual((await known()).get(ids.sets), before)).toBe(true);
    const writes = () => server.log.filter((entry) => entry.table === "sets" && entry.op === "update").length;
    const sent = writes();
    await download("sets");
    await d.restart();
    await d.signIn();
    await d.scoreMatch(matchId);
    await download("sets");
    expect(writes()).toBe(sent);
  });

  it("already noted as the server's by an older version of the app: kept as well, and sent on Retry", async () => {
    REFUSALS["403"](server, "sets");
    await change("sets", "changed");
    await waitFor(async () => (await rejected("sets")) === 1, { message: "refused" });
    const mine = await stored("sets");
    await d.restart();
    await writeAssumedStates(d.db, d.db.sets as any, matchReplicationIdentifier("sets", matchId), [mine]);
    offerAgain("sets");
    await d.signIn();
    await download("sets");
    expect(await stored("sets")).toEqual(mine);
    allow("sets");
    await d.manager.retryRejected(matchId);
    await d.settle(matchId);
    expect(server.row("sets", ids.sets)).toMatchObject(EDITS.sets);
  });

  it("a refused new row that the server turns out to have: this device's version is kept, and sent on Retry", async () => {
    server.denyWrites("sets", (row) => row.set_number === 2);
    const set = aSet(matchId, { set_number: 2, home_score: 6 });
    await d.db.sets.insert(set as any);
    await waitFor(async () => (await rejected("sets")) === 1, { message: "refused" });
    server.seed("sets", { ...set, home_score: 2 });
    await download("sets");
    expect((await d.db.sets.findOne(set.id).exec())!.home_score).toBe(6);
    allow("sets");
    await d.manager.retryRejected(matchId);
    await d.settle(matchId);
    expect(server.row("sets", set.id)!.home_score).toBe(6);
  });

  it("a new row sent again with Retry while its batch is still going out reaches the server", async () => {
    server.denyWrites("score_points", (row) => row.point_number === 3);
    d.goOffline();
    const refused = await d.recordRally(matchId, ids.sets, 3);
    const behind = await d.recordRally(matchId, ids.sets, 4);
    server.hang("score_points", (request) => {
      const query = request as unknown as FakeQuery;
      return query.op === "insert" && query.sentRows()[0].id === behind.point.id;
    });
    // Both in one batch.
    await d.restart();
    d.goOnline();
    await d.signIn();
    await waitFor(async () => (await rejected("score_points")) === 1 && server.hungCount > 0, { message: "refused, the next one on its way" });
    server.allowWrites("score_points");
    expect(await d.manager.retryRejected(matchId)).toBe(1);
    server.releaseHung();
    await d.settle(matchId);
    expect(await d.pending.count({ matchId })).toBe(0);
    expect(server.row("score_points", refused.point.id)).toBeDefined();
    expect(server.row("score_points", behind.point.id)).toBeDefined();
  });

  it("an update that is not refused is still sent, in the same batch and after", async () => {
    server.denyWrites("score_points", (row) => row.id === ids.score_points);
    await change("score_points", "changed");
    const { point } = await d.recordRally(matchId, ids.sets, 3);
    await d.settle(matchId);
    expect(server.row("score_points", point.id)).toBeDefined();
    expect(await rejected("score_points")).toBe(1);
    await d.recordRally(matchId, ids.sets, 4);
    await d.settle(matchId);
    expect(server.rows("score_points", (row) => row.match_id === matchId)).toHaveLength(4);
  });

  it.each(["changed by the website meanwhile", "not changed there"])("the match row, %s: the score of this device, and the late players of both", async (how) => {
    REFUSALS["403"](server, "matches");
    const match = (await d.db.matches.findOne(matchId).exec())!;
    await match.incrementalPatch({ home_score: 1, home_available_players: [PLAYER_ID, "late-here"], updated_at: new Date().toISOString() });
    await waitFor(async () => (await rejected("matches")) === 1, { message: "refused" });
    const isChanged = how.startsWith("changed");
    if (isChanged) server.editAsWebsite("matches", matchId, { location: "Main gym", home_available_players: [PLAYER_ID, "late-there"] });
    await download("matches");
    expect(await stored("matches")).toMatchObject({ home_score: 1, home_available_players: [PLAYER_ID, "late-here"] });
    allow("matches");
    await d.manager.retryRejected(matchId);
    await d.settle(matchId);
    const sent = server.row("matches", matchId)!;
    expect(sent.home_score).toBe(1);
    expect([...sent.home_available_players].sort()).toEqual([PLAYER_ID, "late-here", ...(isChanged ? ["late-there"] : [])].sort());
    if (isChanged) expect(sent.location).toBe("Main gym");
    await vi.waitFor(() => expectServerEqualsDevice(d, matchId), { timeout: 3000 });
  });

  it("discarded: the server's version, also after reads in between", async () => {
    REFUSALS["403"](server, "sets");
    await change("sets", "changed");
    await waitFor(async () => (await rejected("sets")) === 1, { message: "refused" });
    server.editAsWebsite("sets", ids.sets, { home_score: 4, away_score: 3 });
    await download("sets");
    expect(await stored("sets")).toMatchObject(EDITS.sets);
    expect(await d.manager.discardRejected(matchId)).toBe(1);
    expect(await stored("sets")).toMatchObject({ home_score: 4, away_score: 3 });
    allow("sets");
    server.editAsWebsite("sets", ids.sets, { home_score: 5 });
    await download("sets");
    await waitFor(async () => (await stored("sets")).home_score === 5, { message: "the next versions come in again" });
  });

  it.each([
    ["in the same millisecond", 0, false],
    ["in the same millisecond", 0, true],
    ["the clock having been set back in between", -3000, false],
    ["the clock having been set back in between", -3000, true],
  ])("two changes %s, the second one while the first is on its way: both are sent (%d ms, changed by the website too: %s)", async (_, shift, isChanged) => {
    const now = Date.now();
    const at = (ms: number) => new Date(ms).toISOString();
    const [first, second] = [at(now), at(now + shift)];
    const clock = vi.spyOn(Date.prototype, "toISOString").mockReturnValue(first);
    let held = 0;
    server.hang("sets", (request) => (request as unknown as FakeQuery).op === "update" && held++ === 0);
    await d.db.sets.findOne(ids.sets).update({ $set: { home_score: 7 } });
    await waitFor(() => server.hungCount > 0, { message: "the first change" });
    clock.mockReturnValue(second);
    await d.db.sets.findOne(ids.sets).update({ $set: { home_score: 8 } });
    clock.mockRestore();
    if (isChanged) {
      server.onWrite = () => {
        server.onWrite = null;
        server.editAsWebsite("sets", ids.sets, { away_score: 3 });
      };
    }
    server.releaseHung();
    await waitFor(() => server.row("sets", ids.sets)!.home_score === 8, { message: "the second change" });
    await d.settle(matchId);
    expect((await stored("sets")).home_score).toBe(8);
    expect(await d.pending.get("sets", ids.sets)).toBeNull();
  });

  it("edited again after the refusal: the new version goes, and the older one never comes back", async () => {
    REFUSALS["403"](server, "sets");
    await change("sets", "changed");
    await waitFor(async () => (await rejected("sets")) === 1, { message: "refused" });
    offerAgain("sets");
    await download("sets");
    allow("sets");
    await d.db.sets.findOne(ids.sets).update({ $set: { home_score: 11 } });
    await d.settle(matchId);
    expect(server.row("sets", ids.sets)).toMatchObject({ home_score: 11, away_score: 10 });
  });

  it.each(Array.from({ length: 24 }, (_, seed) => seed + 1))("refusals, reads, closings and edits in any order (%i)", async (seed) => {
    let state = seed * 7919;
    const draw = (n: number) => (state = (state * 48271) % 2147483647) % n;
    const tables = ["sets", "player_stats", "score_points", "events"] as const;
    const last = new Map<MatchCollectionName, unknown>();
    let n = 0;
    const write = async (table: (typeof tables)[number]) => {
      const edit = { sets: { home_score: 10 + ++n }, player_stats: { position: `p${++n}` }, score_points: { home_score: 10 + ++n }, events: { comment: `c${++n}` } }[table];
      await (d.db[table] as any).findOne(ids[table]).update({ $set: edit });
      last.set(table, edit);
    };
    const steps: Array<() => unknown> = [
      () => write(tables[draw(4)]),
      () => write(tables[draw(4)]),
      () => REFUSALS[Object.keys(REFUSALS)[draw(3)]](server, tables[draw(4)]),
      () => allow(tables[draw(4)]),
      () => offerAgain(tables[draw(4)]),
      () => d.platform.foreground(),
      () => (server.latencyMs = draw(12)),
      () => (server.hungCount > 0 ? server.releaseHung() : server.hang(tables[draw(4)], isDownload as any)),
      async () => {
        await d.restart();
        await d.signIn();
      },
      () => d.manager.retryRejected(matchId),
      () => (d.online ? d.goOffline() : d.goOnline()),
    ];
    for (let step = 0; step < 25; step++) {
      await steps[draw(steps.length)]();
      await sleep(draw(25));
      for (const [table, edit] of last) expect(await stored(table), `step ${step}, ${table}`).toMatchObject(edit as object);
    }
    server.releaseHung();
    server.latencyMs = 0;
    for (const table of tables) allow(table);
    d.goOnline();
    await d.scoreMatch(matchId);
    await vi.waitFor(async () => {
      await d.manager.retryRejected(matchId);
      expect(await d.pending.count({ matchId })).toBe(0);
    }, { timeout: 6000, interval: 100 });
    for (const [table, edit] of last) expect(server.row(table, ids[table]), table).toMatchObject(edit as object);
    await vi.waitFor(() => expectServerEqualsDevice(d, matchId), { timeout: 3000 });
  });
});
