import { describe, expect, it, vi } from "vitest";
import type { MatchState } from "@/lib/commands/command";
import { PlayerStatCommand, SetSetupCommand, SubstitutionCommand } from "@/lib/commands/match-commands";
import type { MatchRecord } from "@/lib/rxdb/sync/match-record";
import { checkCanReplace, hasMoreThan, recordToSend, replaceMatchRecord, ReplaceError } from "@/lib/rxdb/sync/replace-record";
import { getMatchScorer } from "@/lib/rxdb/sync/scorer-claim";
import { readLocalRecord, readServerRecord, seenOf } from "@/lib/rxdb/sync/settlement";
import type { Fault, FakeSupabaseServer, Row } from "../fakes/fake-supabase";
import { anEvent, aPlayerStat, aScorePoint, aSet, evenScore, HOME_TEAM_ID, PLAYER_ID, seedServerMatch, seedTeams } from "../helpers/fixtures";
import { serverRows } from "../helpers/other-device";
import { createFakeServer } from "../helpers/server";
import { setupManagerSuite } from "./manager-helpers";

const TABLES = ["sets", "player_stats", "score_points", "events"] as const;
const FUNCTION = "rpc:replace_match_record";
const live = <T extends object>(row: T) => ({ ...row, _deleted: false });
const liveIds = (rows: Row[]) => rows.filter((row) => !row._deleted).map((row) => row.id).sort();

function setup() {
  const server = createFakeServer();
  seedTeams(server);
  const matchId = seedServerMatch(server);
  server.setScorer(matchId, { deviceId: "device-a" });
  return { server, matchId, client: server.client() };
}

/** The rows of a record with this many rallies per set, and one event per set. */
function aRecord(server: FakeSupabaseServer, matchId: string, rallies: number[]): MatchRecord {
  const record: MatchRecord = { matches: [server.row("matches", matchId)!], sets: [], player_stats: [], score_points: [], events: [] };
  rallies.forEach((count, index) => {
    const set = live({ ...aSet(matchId, { set_number: index + 1 }), ...evenScore(count) });
    record.sets.push(set);
    for (let n = 1; n <= count; n++) {
      const stat = live(aPlayerStat(matchId, set.id));
      record.player_stats.push(stat);
      record.score_points.push(live(aScorePoint(matchId, set.id, n, { player_stat_id: stat.id, ...evenScore(n) })));
    }
    record.events.push(live(anEvent(matchId, set.id)));
  });
  return record;
}

function seedRecord(server: FakeSupabaseServer, record: MatchRecord): void {
  for (const table of TABLES) for (const row of record[table]) server.seed(table, row as Row);
}

/** The server has a record of [4, 2] rallies; `mine` has [5, 1, 1] and leads by a set. */
function twoRecords() {
  const { server, matchId, client } = setup();
  const theirs = aRecord(server, matchId, [4, 2]);
  seedRecord(server, theirs);
  const mine = aRecord(server, matchId, [5, 1, 1]);
  mine.matches = [{ ...mine.matches[0], home_score: 1 }];
  const read = async () => {
    const rows = serverRows(server, matchId);
    return { holder: await getMatchScorer(client, matchId, "device-a"), rows, seen: await seenOf(rows), version: "", rules: null };
  };
  const replace = async (rows: MatchRecord = mine, before = read(), deviceId = "device-a", as = client) =>
    replaceMatchRecord(as, deviceId, matchId, await before, { rows: rows as any, entries: [] });
  return { server, matchId, client, theirs, mine, read, replace };
}

const reasonOf = (request: Promise<unknown>) =>
  request.then(
    () => null,
    (error) => {
      if (!(error instanceof ReplaceError)) throw error;
      return error.reason;
    }
  );

describe("replacing the server's record", () => {
  it("leaves exactly this device's, and the time of the removed rows as it was", async () => {
    const { server, matchId, theirs, mine, replace } = twoRecords();
    const comment = server.seed("events", anEvent(matchId, null));
    expect(await replace()).toBe(true);
    const stored = serverRows(server, matchId);
    for (const table of TABLES) {
      const expected = table === "events" ? [...mine.events, comment] : mine[table];
      expect(liveIds(stored[table]), table).toEqual(liveIds(expected));
    }
    expect(server.row("matches", matchId)).toMatchObject({ home_score: 1, scorer_device_id: "device-a" });
    for (const point of theirs.score_points) {
      expect(server.row("score_points", point.id)).toMatchObject({ _deleted: true, updated_at: point.updated_at });
    }
  });

  it("sent again after a lost answer, changes nothing", async () => {
    const { server, matchId, replace } = twoRecords();
    server.loseNextResponse(FUNCTION);
    expect(await reasonOf(replace())).toEqual({ kind: "temporary", code: "network" });
    const stored = serverRows(server, matchId);
    expect(await replace()).toBe(true);
    expect(serverRows(server, matchId)).toEqual(stored);
  });

  it("is told when the match changed since it was read, by any row, removed ones and claims included", async () => {
    const { server, matchId, theirs, read, replace } = twoRecords();
    const changes = [
      () => server.editAsWebsite("matches", matchId, { location: "Gym" }),
      () => server.editAsWebsite("score_points", theirs.score_points[0].id, { _deleted: true }),
      () => server.editAsWebsite("score_points", theirs.score_points[0].id, { player_id: null }),
      () => server.setScorer(matchId, { deviceId: "device-a" }),
      () => server.seed("events", anEvent(matchId, theirs.sets[0].id)),
    ];
    for (const change of changes) {
      const before = read();
      await before;
      change();
      const stored = serverRows(server, matchId);
      expect(await replace(undefined, before)).toBe(false);
      expect(serverRows(server, matchId)).toEqual(stored);
    }
    // Kept from both sides, whoever adds one.
    const before = read();
    await before;
    server.seed("events", anEvent(matchId, null));
    expect(await replace(undefined, before)).toBe(true);
  });

  it.each([["another device scores", "device-b"], ["nobody scores", null]])("says no, having written nothing, when %s by now", async (_, scorer) => {
    const { server, matchId, read, replace } = twoRecords();
    const before = read();
    await before;
    Object.assign(server.tables.get("matches")!.get(matchId)!, { scorer_device_id: scorer });
    const stored = serverRows(server, matchId);
    expect(await replace(undefined, before)).toBe(false);
    expect(serverRows(server, matchId)).toEqual(stored);
  });

  it("asks whether the database has the function without touching anything", async () => {
    const { server, matchId, client } = twoRecords();
    const stored = serverRows(server, matchId);
    await expect(checkCanReplace(client, "device-a", matchId)).resolves.toBeUndefined();
    server.dropFunction("replace_match_record");
    expect(await reasonOf(checkCanReplace(client, "device-a", matchId))).toEqual({ kind: "permanent", code: "server_outdated" });
    expect(serverRows(server, matchId)).toEqual(stored);
  });

  it("isn't tried when a row read has no time it was written at", async () => {
    const { server, matchId, mine, client } = twoRecords();
    const rows = serverRows(server, matchId);
    rows.score_points[0]._modified = null;
    expect(await seenOf(rows)).toBeNull();
    const read = { holder: await getMatchScorer(client, matchId, "device-a"), rows, seen: null, version: "", rules: null };
    const reason = await reasonOf(replaceMatchRecord(client, "device-a", matchId, read, { rows: mine as any, entries: [] }));
    expect(reason).toMatchObject({ kind: "temporary" });
    expect(server.log.filter((entry) => entry.table === FUNCTION)).toEqual([]);
  });

  describe("refused", () => {
    const GONE = "10000000-0000-4000-8000-0000000000ff";
    type Case = [string, (setup: ReturnType<typeof twoRecords>) => void, object];
    const cases: Case[] = [
      ["a player who no longer exists", ({ mine }) => (mine.score_points[2].player_id = GONE), { kind: "permanent", code: "reference_missing", params: { table: "team_members" } }],
      ["a value the server stores otherwise", ({ server }) => server.setTrigger("score_points", (row) => ({ ...row, home_score: 0 })), { kind: "permanent", code: "not_stored" }],
      ["a value that can't be empty", ({ mine }) => mine.score_points.forEach((point) => delete point.result), { kind: "permanent", code: "invalid_data" }],
      ["a malformed id", ({ mine }) => (mine.events[0].id = "e1"), { kind: "permanent", code: "invalid_data" }],
      ["a field the server doesn't know", ({ server }) => server.dropColumn("sets", "player_roles"), { kind: "permanent", code: "invalid_data" }],
      ["a row of another match", ({ server, mine }) => server.seed("score_points", { ...mine.score_points[0], match_id: seedServerMatch(server) }), { kind: "permanent", code: "duplicate" }],
      ["rows hidden from the person", ({ server }) => server.ignoreWrites("score_points", () => true), { kind: "permanent", code: "rls" }],
      ["a match hidden from the person", ({ server }) => server.hideFromUpdates("matches", () => true), { kind: "permanent", code: "rls" }],
      ["a policy", ({ server }) => server.denyWrites("sets", () => true), { kind: "permanent", code: "rls" }],
      ["a match that is gone", ({ server, matchId }) => server.hardDelete("matches", matchId), { kind: "permanent", code: "deleted_on_server" }],
      ["no function yet", ({ server }) => server.dropFunction("replace_match_record"), { kind: "permanent", code: "server_outdated" }],
    ];
    it.each(cases)("%s: nothing is written, and the reason is told", async (_, prepare, reason) => {
      const scene = twoRecords();
      const before = scene.read();
      await before;
      prepare(scene);
      const stored = serverRows(scene.server, scene.matchId);
      expect(await reasonOf(scene.replace(undefined, before))).toMatchObject(reason);
      expect(serverRows(scene.server, scene.matchId)).toEqual(stored);
    });

    // As PostgREST passes them on: 400 for what the data is refused for, 500 for a transaction undone.
    it.each([
      ["22P02", 400, "permanent", "invalid_data"],
      ["22003", 400, "permanent", "invalid_data"],
      ["23001", 400, "permanent", "invalid_data"],
      ["23P01", 400, "permanent", "invalid_data"],
      ["40P01", 500, "temporary", "server"],
    ])("a raw %s", async (code, status, kind, reason) => {
      const { mine, read } = twoRecords();
      const answer = { data: null, error: { code, message: "", details: null, hint: null }, status };
      const client = { rpc: () => ({ setHeader: async () => answer }) } as any;
      const sent = replaceMatchRecord(client, "device-a", "match", await read(), { rows: mine as any, entries: [] });
      expect(await reasonOf(sent)).toEqual({ kind, code: reason });
    });

    it.each<[Fault, string]>([
      ["network", "network"],
      ["server-error", "server"],
      ["deadlock", "server"],
      ["jwt-expired", "auth"],
      ["anon-rls", "auth"],
      ["statement-timeout", "too_slow"],
      ["timeout", "too_slow"],
    ])("%s: for now only", async (fault, code) => {
      const { server, replace } = twoRecords();
      server.failNextOn(FUNCTION, fault);
      expect(await reasonOf(replace())).toEqual({ kind: "temporary", code });
      expect(await replace()).toBe(true);
    });
  });
});

describe("a live row that wasn't sent", () => {
  it("is one, even in a removed set; a comment outside the sets isn't", async () => {
    const { server, matchId, theirs, mine, replace } = twoRecords();
    await replace();
    server.seed("events", anEvent(matchId, null));
    expect(hasMoreThan(serverRows(server, matchId), mine)).toBe(false);
    for (const late of [
      () => server.seed("player_stats", aPlayerStat(matchId, theirs.sets[0].id)),
      () => server.seed("score_points", aScorePoint(matchId, mine.sets[0].id, 6)),
      () => server.seed("sets", aSet(matchId, { set_number: 4 })),
    ]) {
      late();
      expect(hasMoreThan(serverRows(server, matchId), mine)).toBe(true);
      await replace();
      expect(hasMoreThan(serverRows(server, matchId), mine)).toBe(false);
    }
  });
});

describe("the record of a match recorded with the app's commands", () => {
  const suite = setupManagerSuite();

  it("is taken whole: points, a statistic, a timeout, a substitution, a comment, an undo and a redo", async () => {
    vi.spyOn(console, "table").mockImplementation(() => undefined);
    const server = suite.server();
    const matchId = suite.matchId();
    const d = await suite.device();
    await d.signIn();
    await d.scoreMatch(matchId);
    d.goOffline();
    let state: MatchState = await d.screen(matchId);
    const run = async (command: { execute(): Promise<MatchState> }) => {
      state = await d.manager.record(matchId, state, () => command.execute());
    };
    const db = d.db as any;
    const set = aSet(matchId) as any;
    await run(new SetSetupCommand(state, set, db));
    for (const result of ["success", "error", "good"]) {
      await run(new PlayerStatCommand(state, aPlayerStat(matchId, set.id, { result }) as any, db));
    }
    // As the events panel writes them (event-form.tsx).
    const event = async (event_type: string, set_id: string | null) => {
      const { comment: _unset, ...row } = anEvent(matchId, set_id, { event_type, details: { event_type, comment: "note" } });
      await d.manager.record(matchId, state, () => d.db.events.insert(row as any));
    };
    await event("timeout", set.id);
    await event("comment", set.id);
    await event("comment", null);
    const time = new Date().toISOString();
    const substitution = { id: crypto.randomUUID(), match_id: matchId, team_id: HOME_TEAM_ID, set_id: set.id, player_out_id: PLAYER_ID, player_in_id: PLAYER_ID, position: "p1", comments: "", timestamp: time };
    await run(new SubstitutionCommand(state, substitution as any, db));
    const undone = new PlayerStatCommand(state, aPlayerStat(matchId, set.id) as any, db);
    await run(undone);
    state = await d.manager.record(matchId, state, () => undone.undo());
    const redone = new PlayerStatCommand(state, aPlayerStat(matchId, set.id) as any, db);
    await run(redone);
    state = await d.manager.record(matchId, state, () => redone.undo());
    await run(redone);
    // An undone set, whose timeout was left behind.
    const second = aSet(matchId, { set_number: 2 }) as any;
    await d.db.sets.insert(second);
    await d.db.events.insert(anEvent(matchId, second.id) as any);
    await d.db.sets.findOne(second.id).remove();

    const client = server.client();
    const read = await readServerRecord(d.db, client, "device-a", matchId);
    const local = await readLocalRecord(d.db, d.pending, matchId);
    const sent = recordToSend(read.rows, local);
    expect(Object.fromEntries(TABLES.map((table) => [table, sent[table].length]))).toEqual({ sets: 1, player_stats: 4, score_points: 3, events: 3 });
    for (const table of TABLES) {
      const fields = Object.keys(sent[table][0]);
      for (const row of sent[table]) expect(Object.keys(row)).toEqual(fields);
      expect(fields.filter((field) => field.startsWith("_"))).toEqual([]);
    }
    expect(await replaceMatchRecord(client, "device-a", matchId, read, local)).toBe(true);
    expect(liveIds(server.rows("events"))).toEqual(liveIds(sent.events as Row[]));
  });

  it("fills what an older version left out of a set, never with an empty value the server refuses", async () => {
    const { server, matchId, mine, replace } = twoRecords();
    for (const field of ["home_score", "first_lineup", "player_roles"]) delete mine.sets[1][field];
    expect(await replace()).toBe(true);
    expect(server.row("sets", mine.sets[1].id)).toMatchObject({ match_id: matchId, home_score: 0, first_lineup: {}, player_roles: {} });
  });
});
