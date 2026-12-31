import { describe, expect, it } from "vitest";
import { wholeRecord, type MatchRecord } from "@/lib/rxdb/sync/match-record";
import { UploadError, uploadRows, type Upload } from "@/lib/rxdb/sync/record-upload";
import { recordToUpload, uploadsFor } from "@/lib/rxdb/sync/settlement";
import type { FakeSupabaseServer, Row } from "../fakes/fake-supabase";
import { aFormat, anEvent, aPlayerStat, aScorePoint, aSet, evenScore, seedServerMatch, seedTeams } from "../helpers/fixtures";
import { serverRows } from "../helpers/other-device";
import { createFakeServer } from "../helpers/server";

const live = <T extends object>(row: T) => ({ ...row, _deleted: false });
const ids = (rows: Row[]) => rows.map((row) => row.id).sort();
const liveIds = (rows: Row[]) => ids(rows.filter((row) => !row._deleted));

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
  for (const table of ["sets", "player_stats", "score_points", "events"] as const) {
    for (const row of record[table]) server.seed(table, row as Row);
  }
}

describe("replacing the server's record", () => {
  function replacement() {
    const { server, matchId, client } = setup();
    const theirs = aRecord(server, matchId, [4, 2]);
    seedRecord(server, theirs);
    const mine = aRecord(server, matchId, [5, 1, 1]);
    mine.matches = [{ ...mine.matches[0], home_score: 1 }];
    const rows = serverRows(server, matchId);
    const uploads = uploadsFor(rows, recordToUpload(rows, { rows: mine, entries: [] }));
    const send = (some: Upload[]) => some.reduce((sent, upload) => sent.then(() => uploadRows(client, "device-a", upload)), Promise.resolve());
    return { server, matchId, theirs, mine, uploads, send };
  }

  it("sends each kind of row together, the points in the middle", () => {
    const { uploads } = replacement();
    expect(uploads.map(({ table, rows }) => `${table} ${rows.length}`)).toEqual([
      "sets 3", // new ones, hidden
      "player_stats 7",
      "events 3",
      "score_points 13",
      "matches 1",
      "sets 5",
      "player_stats 6",
      "events 2",
    ]);
    expect(uploads[0]).toMatchObject({ create: true });
    expect(uploads[0].rows.every((set) => set._deleted)).toBe(true);
  });

  it.each([0, 1, 2, 3, 4, 5, 6, 7, 8])("stopped after %i requests, the server's rows make one of the two records whole", async (count) => {
    const { server, matchId, theirs, mine, uploads, send } = replacement();
    await send(uploads.slice(0, count));
    const record = wholeRecord(serverRows(server, matchId), aFormat());
    const expected = count < 4 ? theirs : mine;
    expect(liveIds(record.score_points as Row[])).toEqual(liveIds(expected.score_points as Row[]));
    expect(liveIds(record.sets as Row[])).toEqual(liveIds(expected.sets as Row[]));
    for (const set of record.sets.filter((row) => !row._deleted)) {
      const { home_score, away_score } = expected.sets.find((row) => row.id === set.id)!;
      expect(set).toMatchObject({ home_score, away_score });
    }
    for (const table of ["player_stats", "events"] as const) {
      expect(liveIds(record[table] as Row[])).toEqual(liveIds(expected[table] as Row[]));
    }
  });

  it("sends only what is missing when it goes on", async () => {
    const { server, matchId, mine, uploads, send } = replacement();
    await send(uploads.slice(0, 5));
    const rows = serverRows(server, matchId);
    const rest = uploadsFor(rows, recordToUpload(rows, { rows: mine, entries: [] }));
    expect(rest.map(({ table }) => table)).toEqual(["sets", "player_stats", "events"]);
    await send(rest);
    const done = serverRows(server, matchId);
    expect(uploadsFor(done, recordToUpload(done, { rows: mine, entries: [] }))).toEqual([]);
    expect(wholeRecord(done, aFormat())).toBe(done);
  });

  it("leaves the time of the rows it removes as it was", async () => {
    const { server, theirs, uploads, send } = replacement();
    await send(uploads);
    for (const point of theirs.score_points) {
      expect(server.row("score_points", point.id)).toMatchObject({ _deleted: true, updated_at: point.updated_at });
    }
  });
});

describe("the record that the server's rows make", () => {
  it("is the rows themselves when nothing stopped midway: a set undone with its points, a set without any", async () => {
    const { server, matchId, client } = setup();
    seedRecord(server, aRecord(server, matchId, [3]));
    // What a set holds is undone first, then the set.
    const undone = aRecord(server, matchId, [2]);
    undone.sets[0].set_number = 2;
    seedRecord(server, undone);
    for (const table of ["score_points", "player_stats", "events"]) {
      await client.from(table).update({ _deleted: true }).eq("set_id", undone.sets[0].id);
    }
    await client.from("sets").update({ _deleted: true }).eq("id", undone.sets[0].id);
    server.seed("sets", live(aSet(matchId, { set_number: 2 })));
    const rows = serverRows(server, matchId);
    expect(wholeRecord(rows, aFormat())).toBe(rows);
  });

  it("keeps an old set that only has a score", () => {
    const { server, matchId } = setup();
    server.seed("sets", live({ ...aSet(matchId), home_score: 25, away_score: 20 }));
    const rows = serverRows(server, matchId);
    expect(wholeRecord(rows, aFormat())).toBe(rows);
  });

  it("doesn't take a set removed while a point of it was on its way for one of a new record", async () => {
    const { server, matchId, client } = setup();
    const record = aRecord(server, matchId, [2]);
    seedRecord(server, record);
    await client.from("sets").update({ _deleted: true }).eq("id", record.sets[0].id);
    const rows = serverRows(server, matchId);
    const whole = wholeRecord(rows, aFormat());
    expect(whole.sets).toEqual(rows.sets);
    expect(whole.matches).toEqual(rows.matches);
    for (const table of ["player_stats", "score_points", "events"] as const) expect(liveIds(whole[table] as Row[])).toEqual([]);
  });
});

describe("sending rows in one request", () => {
  const rejection = (request: Promise<void>) => request.then(() => null, (error: UploadError) => error.reason);

  it("fails when the server returns fewer rows than it was sent", async () => {
    const { server, matchId, client } = setup();
    const { sets } = aRecord(server, matchId, [1, 1]);
    server.ignoreWrites("sets", (row) => row.set_number === 2);
    expect(await rejection(uploadRows(client, "device-a", { table: "sets", rows: sets }))).toEqual({ kind: "permanent", code: "rls" });
    const signedOut = server.client({ signedIn: () => false });
    server.ignoreWrites("sets", () => true);
    expect(await rejection(uploadRows(signedOut, "device-a", { table: "sets", rows: sets }))).toMatchObject({ kind: "temporary" });
  });

  it("writes nothing when one row is refused, or when another device scores the match", async () => {
    const { server, matchId, client } = setup();
    const { sets } = aRecord(server, matchId, [1, 1]);
    server.denyWrites("sets", (row) => row.set_number === 2);
    expect(await rejection(uploadRows(client, "device-a", { table: "sets", rows: sets }))).toMatchObject({ kind: "permanent", code: "rls" });
    server.allowWrites("sets");
    expect(await rejection(uploadRows(client, "device-b", { table: "sets", rows: sets }))).toMatchObject({ kind: "superseded" });
    expect(server.rows("sets")).toEqual([]);
  });

  it("doesn't write over rows it meant to create", async () => {
    const { server, matchId, client } = setup();
    const { sets } = aRecord(server, matchId, [1]);
    server.seed("sets", sets[0] as Row);
    const reason = await rejection(uploadRows(client, "device-a", { table: "sets", rows: [{ ...sets[0], _deleted: true }], create: true }));
    expect(reason).toMatchObject({ kind: "temporary", code: "duplicate" });
    expect(server.row("sets", sets[0].id)).toMatchObject({ _deleted: false });
  });
});
