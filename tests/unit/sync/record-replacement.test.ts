import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { wholeRecord } from "@/lib/rxdb/sync/match-record";
import type { Settlement } from "@/lib/rxdb/sync/manager";
import type { FakeSupabaseServer } from "../fakes/fake-supabase";
import { aFormat, anEvent } from "../helpers/fixtures";
import { OtherDevice, serverRows } from "../helpers/other-device";
import { expectServerEqualsDevice, type TestDevice } from "../helpers/test-device";
import { holdsFor, sleep, waitFor } from "../helpers/wait";
import { setupManagerSuite } from "./manager-helpers";

/**
 * This device's record replaces the one of another device: uploaded in a few whole requests, by the settlement. The
 * device under test is a real one; the other one is played by OtherDevice.
 */
describe("uploading a record over another one", () => {
  const suite = setupManagerSuite();
  let server: FakeSupabaseServer;
  let matchId: string;
  let d: TestDevice;
  let settled: Settlement[];

  beforeEach(async () => {
    server = suite.server();
    matchId = suite.matchId();
    server.seed("match_formats", aFormat());
    d = await suite.device();
    settled = [];
    d.manager.settled$.subscribe((settlement) => settled.push(settlement));
    await d.signIn();
    vi.spyOn(console, "debug").mockImplementation(() => undefined);
  });
  afterEach(() => {
    server.onWrite = null;
    server.releaseHung();
    vi.restoreAllMocks();
  });

  const claimOf = async () => (await d.manager.tracked.entry(matchId))?.claim;
  const until = (claim: string) => waitFor(async () => (await claimOf()) === claim, { message: `claim ${claim}` });
  const holder = () => server.row("matches", matchId)!.scorer_device_id;
  const live = (table: string) => server.rows(table, (row) => row.match_id === matchId && !row._deleted);
  const writes = (deviceId = "device-a") =>
    server.log.filter((entry) => !["select", "rpc"].includes(entry.op) && entry.headers["x-device-id"] === deviceId);
  const claims = () => server.log.filter((entry) => entry.table === "rpc:claim_match_scorer" && entry.status === 200).length;
  const pointIds = (rows: { id: string; _deleted?: boolean }[]) => rows.filter((row) => !row._deleted).map((row) => row.id).sort();
  /** The points of the record that the server's rows make, whatever request an upload stopped after. */
  const recordOnServer = () => pointIds(wholeRecord(serverRows(server, matchId), aFormat()).score_points as any);
  const pointsHere = async () => pointIds((await d.db.score_points.find({ selector: { match_id: matchId } }).exec()) as any);

  /** Every set number and point number once, every row in a live set, set scores that follow from the points. */
  function expectOneWholeRecord(rallies: number[]): void {
    const sets = live("sets").sort((a, b) => a.set_number - b.set_number);
    expect(sets.map((set) => set.set_number)).toEqual(rallies.map((_, index) => index + 1));
    for (const [index, set] of sets.entries()) {
      const numbers = live("score_points").filter((point) => point.set_id === set.id).map((point) => point.point_number);
      expect(numbers.sort((a, b) => a - b), `points of set ${index + 1}`).toEqual(Array.from({ length: rallies[index] }, (_, n) => n + 1));
      expect(set.home_score + set.away_score, `score of set ${index + 1}`).toBe(rallies[index]);
    }
    const setIds = new Set(sets.map((set) => set.id));
    for (const table of ["score_points", "player_stats", "events"]) {
      for (const row of live(table)) if (row.set_id) expect(setIds.has(row.set_id), `${table} of a live set`).toBe(true);
    }
    expect(live("player_stats"), "one statistic per rally").toHaveLength(live("score_points").length);
  }

  /** The other device's record is on the server, whole. */
  async function otherRecord(rallies: number[]): Promise<OtherDevice> {
    const other = new OtherDevice(server, matchId).recordSets(rallies);
    await other.takeScoring();
    await other.send(other.replacement());
    return other;
  }

  async function recordOffline(rallies: number[]): Promise<string[]> {
    await d.openMatch(matchId);
    d.goOffline();
    await d.manager.claimMatchOffline(matchId);
    return d.recordSets(matchId, rallies);
  }

  /** Both devices recorded a first set together, then this one went on without network, and so did the other one. */
  async function partInTheMiddle(mine: number, theirs: number): Promise<OtherDevice> {
    await d.scoreMatch(matchId);
    const [setId] = await d.recordSets(matchId, [4]);
    const event = anEvent(matchId, setId);
    await d.db.events.insert(event as any);
    await d.settle(matchId);
    const other = new OtherDevice(server, matchId);
    d.goOffline();
    for (let n = 5; n < 5 + mine; n++) await d.recordRally(matchId, setId, n);
    await d.db.events.findOne(event.id).remove();
    const second = await d.startSet(matchId, { set_number: 2 });
    await d.recordRally(matchId, second.id, 1);
    await d.db.events.insert(anEvent(matchId, second.id) as any);
    await d.db.matches.findOne(matchId).update({ $set: { home_score: 1 } });
    await until("pending-force");
    await other.takeScoring();
    for (let n = 0; n < theirs; n++) await other.scoreOnline();
    other.recordSets([2]);
    await other.send(other.replacement());
    return other;
  }

  it("takes one request per kind of row, whatever their number, and the points change hands in one of them", async () => {
    await recordOffline([30, 6]);
    await otherRecord([30, 5]);
    const seen: { table: string; points: string[] }[] = [];
    const before = recordOnServer();
    server.onWrite = (_, query) => seen.push({ table: query.table, points: recordOnServer() });
    d.goOnline();
    await until("held");
    server.onWrite = null;
    expect(seen.map(({ table }) => table)).toEqual(["sets", "player_stats", "score_points", "sets", "player_stats"]);
    const mine = await pointsHere();
    expect(seen.map(({ points }) => JSON.stringify(points))).toEqual([before, before, mine, mine, mine].map((ids) => JSON.stringify(ids)));
    await d.settle(matchId);
    expectOneWholeRecord([30, 6]);
    await expectServerEqualsDevice(d, matchId);
    expect(claims() - 1, "scoring taken once").toBe(1);
    expect(settled).toEqual([{ matchId, kept: "here", rewritten: false }]);
  });

  describe("cut after one of its requests", () => {
    // New set, statistics, event, points, match row, sets, removed statistics, removed event.
    const REQUESTS = [1, 2, 3, 4, 5, 6, 7, 8];

    async function cutAfter(request: number): Promise<{ theirs: string[]; mine: string[]; other: OtherDevice }> {
      const other = await partInTheMiddle(6, 1);
      const theirs = recordOnServer();
      const mine = await pointsHere();
      let sent = 0;
      server.onWrite = () => {
        sent += 1;
        if (sent === request) d.goOffline();
      };
      d.goOnline();
      await waitFor(() => sent === request, { message: `request ${request} sent` });
      server.onWrite = null;
      return { theirs, mine, other };
    }

    it.each(REQUESTS)("request %i: the server has one whole record, and this device goes on scoring, then finishes", async (request) => {
      const { theirs, mine } = await cutAfter(request);
      expect(recordOnServer()).toEqual(request < 4 ? theirs : mine);
      await holdsFor(async () => (await claimOf()) === "pending-force", 150, "the match can be scored without network");
      const set = live("sets").length && (await d.db.sets.findOne({ selector: { match_id: matchId, set_number: 2 } }).exec())!;
      await d.recordRally(matchId, (set as any).id, 2);
      expect(await pointsHere()).toHaveLength(mine.length + 1);
      d.goOnline();
      await until("held");
      await d.settle(matchId);
      expectOneWholeRecord([10, 2]);
      expect(server.row("matches", matchId)).toMatchObject({ home_score: 1, scorer_device_id: "device-a" });
      expect(live("events")).toHaveLength(1);
      await expectServerEqualsDevice(d, matchId);
    });

    it.each(REQUESTS)("request %i: the other device takes scoring and goes on, and no record is mixed or lost", async (request) => {
      const { theirs, mine, other } = await cutAfter(request);
      await other.takeScoring();
      await other.adopt();
      const base = request < 4 ? theirs : mine;
      expect(pointIds(live("score_points") as any), "what the other device finds").toEqual(base);
      const numbers = live("sets").map((set) => set.set_number).sort();
      expect(numbers, "its sets").toEqual([1, 2]);
      await other.scoreOnline();
      d.goOnline();
      // It goes on either from its own record, which goes less far than this device's, or from this device's.
      await until(request < 4 ? "held" : "lost");
      if (request < 4) await d.settle(matchId);
      const final = pointIds(live("score_points") as any);
      expect(final).toEqual(expect.arrayContaining(mine));
      expect(final).toHaveLength(mine.length + (request < 4 ? 0 : 1));
      expect(holder()).toBe(request < 4 ? "device-a" : "device-b");
      expect(await pointsHere()).toEqual(final);
    });

    it("whose answer was lost: nothing is sent twice wrong", async () => {
      await recordOffline([5, 1]);
      await otherRecord([3]);
      for (const table of ["sets", "score_points", "player_stats"]) server.loseNextResponse(table);
      d.goOnline();
      await until("held");
      await d.settle(matchId);
      expectOneWholeRecord([5, 1]);
      await expectServerEqualsDevice(d, matchId);
    });

    it("and closed: started again, the device finishes before anything else", async () => {
      const { mine } = await cutAfter(4);
      await d.restart();
      d.goOnline();
      await d.signIn();
      await until("held");
      await d.settle(matchId);
      expect(pointIds(live("score_points") as any)).toEqual(mine);
      expectOneWholeRecord([10, 1]);
    });
  });

  // 60 of the 90 points uploaded row by row, then the other record beside them, would make a mix that looks like 95.
  describe("90 rallies here, 85 on the other device", () => {
    const MINE = [40, 40, 10];
    const THEIRS = [25, 25, 35];

    it("the other record arrives after a part of this one", async () => {
      await d.scoreMatch(matchId);
      d.goOffline();
      await d.recordSets(matchId, MINE);
      await until("pending-force");
      const other = new OtherDevice(server, matchId).recordSets(THEIRS);
      server.onWrite = () => live("score_points").length >= 60 && d.goOffline();
      d.goOnline(); // alone so far: row by row
      await waitFor(() => !d.online, { message: "the upload cut" });
      server.onWrite = null;
      await other.takeScoring();
      await other.send(other.replacement());
      expectOneWholeRecord(THEIRS);
      d.goOnline();
      await waitFor(async () => holder() === "device-a" && (await claimOf()) === "held", { message: "scoring taken back" });
      await d.settle(matchId);
      expectOneWholeRecord(MINE);
      await expectServerEqualsDevice(d, matchId);
    });

    it("this device compares between two requests of the other one", async () => {
      await recordOffline(MINE);
      const other = new OtherDevice(server, matchId).recordSets(THEIRS);
      await other.takeScoring();
      const requests = other.replacement();
      for (const request of requests) {
        await other.send([request]);
        const { score_points } = wholeRecord(serverRows(server, matchId), aFormat());
        expect([0, 85]).toContain(score_points.filter((point) => !point._deleted).length);
      }
      d.goOnline();
      await until("held");
      await d.settle(matchId);
      expectOneWholeRecord(MINE);
    });
  });

  describe("scoring while it runs", () => {
    it("is recorded at once, and uploaded after it", async () => {
      const [setId] = await recordOffline([5]);
      await otherRecord([3]);
      server.hang("score_points", (query) => query.op !== "select");
      d.goOnline();
      await waitFor(() => server.hungCount > 0, { message: "the points on their way" });
      await d.recordRally(matchId, setId, 6);
      await d.db.score_points.findOne({ selector: { match_id: matchId, point_number: 5 } }).remove(); // and one undone
      server.releaseHung();
      await until("held");
      await d.settle(matchId);
      expect(live("score_points").map((point) => point.point_number).sort()).toEqual([1, 2, 3, 4, 6]);
      await expectServerEqualsDevice(d, matchId);
    });

    it("is possible as soon as the person took scoring back, before the upload ends", async () => {
      await recordOffline([5]);
      await d.manager.tracked.setClaim(matchId, "lost", null);
      await d.pending.supersedeMatch(matchId);
      await otherRecord([3]);
      server.hang("score_points", (query) => query.op !== "select");
      d.online = true;
      expect(await d.manager.takeScoring(matchId)).toBe("reload");
      expect(await claimOf()).toBe("pending-force");
      expect(await d.pending.count({ matchId, statuses: ["superseded"] })).toBe(0);
      const set = (await d.db.sets.findOne({ selector: { match_id: matchId } }).exec())!;
      await d.recordRally(matchId, set.id, 6);
      server.releaseHung();
      await until("held");
      await d.settle(matchId);
      expectOneWholeRecord([6]);
    });
  });

  describe("refused by the server", () => {
    it.each(["sets", "player_stats", "score_points", "matches"])(
      "without an error (%s: 200, fewer rows): the record stays here with the reason, and the server is left alone",
      async (table) => {
        const [setId] = await recordOffline([5]);
        await otherRecord([3]);
        await d.db.matches.findOne(matchId).update({ $set: { home_score: 2 } });
        const mine = await pointsHere();
        let skipped = 0;
        server.ignoreWrites(table, () => ++skipped % 2 === 1);
        d.goOnline();
        await waitFor(async () => (await d.pending.count({ matchId, statuses: ["rejected"] })) > 0, { message: "refused" });
        expect(await d.pending.count({ matchId, statuses: ["pending"] })).toBe(0);
        expect((await d.pending.ofMatch(matchId))[0].error_code).toBe("rls");
        expect(await claimOf()).toBe("pending-force");
        await sleep(50);
        const asked = server.log.length;
        await sleep(300);
        // The replications' own reads wait for the match to be settled; nothing is written, claimed or compared.
        const since = server.log.slice(asked);
        expect(since.filter((entry) => entry.op !== "select" || entry.table === "score_points")).toEqual([]);
        expect(await pointsHere()).toEqual(mine);
        expect(settled).toEqual([]);
        // The person goes on scoring; once the server accepts, everything goes.
        server.heedWrites(table);
        await d.recordRally(matchId, setId, 6);
        await until("held");
        await d.settle(matchId);
        expectOneWholeRecord([6]);
        expect(await d.pending.count({ matchId })).toBe(0);
      }
    );

    it("with an error: Retry sends the whole of it again", async () => {
      await recordOffline([5]);
      await otherRecord([3]);
      server.denyWrites("score_points", () => true);
      d.goOnline();
      await waitFor(async () => (await d.pending.count({ matchId, statuses: ["rejected"] })) > 0, { message: "refused" });
      server.allowWrites("score_points");
      await d.manager.retryRejected(matchId);
      await until("held");
      await d.settle(matchId);
      expectOneWholeRecord([5]);
    });

    it.each(["player_stats", "sets"])("then discarded by the person (%s): the match is the server's again, whole", async (table) => {
      await recordOffline([5]);
      await otherRecord([3]);
      const theirs = recordOnServer();
      // The sets are refused on their second request, once the points have changed hands.
      const mine = await pointsHere();
      server.denyWrites(table, () => table !== "sets" || recordOnServer().join() === mine.join());
      d.goOnline();
      await waitFor(async () => (await d.pending.count({ matchId, statuses: ["rejected"] })) > 0, { message: "refused" });
      server.allowWrites(table);
      await d.manager.discardRejected(matchId);
      await until("held");
      await d.settle(matchId);
      expectOneWholeRecord([table === "sets" ? 5 : 3]);
      expect(recordOnServer()).toEqual(table === "sets" ? mine : theirs);
      expect(await d.pending.count({ matchId })).toBe(0);
      await expectServerEqualsDevice(d, matchId);
    });

    it("for want of a session: it waits for one, nothing is refused", async () => {
      await recordOffline([5]);
      await otherRecord([3]);
      server.ignoreWrites("score_points", () => true);
      server.onWrite = (_, query) => {
        if (query.table === "player_stats") d.signedIn = false;
      };
      d.goOnline();
      await waitFor(() => writes().some((entry) => entry.table === "score_points"), { message: "the points sent" });
      await holdsFor(async () => (await d.pending.count({ matchId, statuses: ["rejected"] })) === 0, 200, "nothing is refused");
      server.onWrite = null;
      server.heedWrites("score_points");
      d.signedIn = true;
      await until("held");
      expectOneWholeRecord([5]);
    });
  });

  describe("crossing another device", () => {
    it("that takes scoring during a request: nothing of this record passes after it, and it is kept whole here", async () => {
      await recordOffline([5]);
      const other = await otherRecord([3]);
      const mine = await pointsHere();
      server.hang("score_points", (query) => query.op !== "select");
      d.goOnline();
      await waitFor(() => server.hungCount > 0, { message: "the points on their way" });
      const theirs = recordOnServer();
      await other.takeScoring();
      server.releaseHung();
      await waitFor(() => server.responseCodes().includes("P0001"), { message: "the request refused" });
      expect(recordOnServer()).toEqual(theirs);
      expect(await pointsHere()).toEqual(mine);
      await until("held");
      await d.settle(matchId);
      expectOneWholeRecord([5]);
    });

    // A device alone uploads row by row, so its record is seen growing.
    it("in the middle of its row by row upload: the longer record is whole in the end", async () => {
      await recordOffline([5]);
      const mine = await pointsHere();
      const other = new OtherDevice(server, matchId).recordSets([12]);
      await other.takeScoring();
      const { sets, player_stats, score_points } = other.rows;
      await other.send([{ table: "sets", rows: sets as any }]);
      for (let n = 0; n < 3; n++) {
        await other.send([{ table: "player_stats", rows: [player_stats[n]] }, { table: "score_points", rows: [score_points[n]] }]);
      }
      d.goOnline();
      await until("held");
      expect(recordOnServer()).toEqual(mine);
      await expect(other.send([{ table: "score_points", rows: [score_points[3]] }])).rejects.toMatchObject({ reason: { kind: "superseded" } });
      // Refused, it compares in turn: its record goes further.
      await other.takeScoring();
      await other.send(other.replacement());
      d.platform.foreground();
      await until("lost");
      await holdsFor(() => holder() === "device-b", 200, "it stays so");
      expectOneWholeRecord([12]);
      // Its own was all uploaded: as for any device online that loses scoring, it stays on screen, with a banner saying so.
      expect(await pointsHere()).toEqual(mine);
      expect(await d.manager.wasReplaced(matchId)).toBe(true);
    });

    it("whose last request is written after this device took scoring", async () => {
      await recordOffline([5]);
      const other = await otherRecord([3]);
      const late = { ...other.rows.score_points[0], id: "30000000-0000-4000-8000-000000000001", point_number: 4 };
      server.onWrite = (_, query) => {
        if (query.table !== "score_points") return;
        server.onWrite = null;
        server.seed("score_points", late);
      };
      d.goOnline();
      await until("held");
      await d.settle(matchId);
      expect(server.row("score_points", late.id)).toMatchObject({ _deleted: true });
      expectOneWholeRecord([5]);
    });

    it("that puts a record going further in its place: this one gives way, once", async () => {
      await recordOffline([5]);
      await otherRecord([3]);
      const third = new OtherDevice(server, matchId, "device-c", "Robin").recordSets([]);
      third.rows.sets = [];
      third.rows.score_points = [];
      third.rows.player_stats = [];
      third.recordSets([8]);
      server.hang("score_points", (query) => query.op !== "select" && query.headers["x-device-id"] === "device-a");
      d.goOnline();
      await waitFor(() => server.hungCount > 0, { message: "the points on their way" });
      await third.takeScoring();
      await third.send(third.replacement());
      server.releaseHung();
      await until("lost");
      expect(holder()).toBe("device-c");
      expectOneWholeRecord([8]);
      await expectServerEqualsDevice(d, matchId);
      const asked = claims();
      d.platform.foreground();
      await holdsFor(() => holder() === "device-c" && claims() === asked, 300, "it stays so");
    });
  });

  describe("two devices that both take scoring", () => {
    it("can't do it for ever: after a few times over one record, the person decides", async () => {
      await recordOffline([5]);
      const other = await otherRecord([3]);
      const before = claims();
      // The other one takes it back each time, and never uploads anything.
      const takingBack = setInterval(() => holder() === "device-a" && void other.takeScoring(), 5);
      server.hang("player_stats", (query) => query.op !== "select" && query.headers["x-device-id"] === "device-a");
      const release = setInterval(() => {
        server.releaseHung();
        server.hang("player_stats", (query) => query.op !== "select" && query.headers["x-device-id"] === "device-a");
      }, 40);
      const mine = () => server.log.filter((entry) => entry.table === "rpc:claim_match_scorer" && entry.headers["x-device-id"] === "device-a" && entry.status === 200).length;
      d.goOnline();
      await waitFor(async () => (await d.manager.tracked.entry(matchId))?.tookOver?.times === 3, { message: "three times" });
      await waitFor(() => holder() === "device-b", { message: "taken back again" });
      await holdsFor(() => mine() === 3, 500, "it stops there");
      clearInterval(takingBack);
      clearInterval(release);
      server.releaseHung();
      expect(claims() - before).toBeLessThanOrEqual(6);
      expect(await claimOf()).toBe("pending-force");
      expect(await pointsHere()).toHaveLength(5);

      // Opening the match asks the person, whose answer settles it.
      expect(await d.manager.claimMatch(matchId)).toMatchObject({ claimed: false, personDecides: true, holder: { name: "Sam" } });
      expect(await d.manager.takeScoring(matchId)).toBe("reload");
      await until("held");
      await d.settle(matchId);
      expectOneWholeRecord([5]);
    });

    it("may do it again once the other record went further", async () => {
      await recordOffline([5]);
      const other = await otherRecord([3]);
      for (let times = 1; times <= 3; times++) await d.manager.tracked.tookOver(matchId, { won: false, rallies: 3 });
      d.goOnline();
      await holdsFor(() => holder() === "device-b", 300, "left to the person");
      await other.scoreOnline();
      await until("held");
      await d.settle(matchId);
      expectOneWholeRecord([5]);
      expect((await d.manager.tracked.entry(matchId))?.tookOver).toEqual({ record: { won: false, rallies: 4 }, times: 1 });
    });

    it("the other one stopped before its points: this one goes on from the record that is there", async () => {
      await recordOffline([5]);
      await otherRecord([3]);
      const third = new OtherDevice(server, matchId, "device-c", "Robin").recordSets([]);
      Object.assign(third.rows, { sets: [], score_points: [], player_stats: [] });
      third.recordSets([4]);
      await third.takeScoring();
      await third.send(third.replacement().slice(0, 2));
      d.goOnline();
      await until("held");
      await d.settle(matchId);
      expectOneWholeRecord([5]);
    });
  });

  describe("comparing with a match that is being written", () => {
    it("reads it again when a write crossed the reading", async () => {
      await recordOffline([5]);
      const other = await otherRecord([4]);
      server.hang("score_points", (query) => query.op === "select");
      d.goOnline();
      await waitFor(() => server.hungCount > 0, { message: "the points being read" });
      await other.scoreOnline();
      await other.scoreOnline();
      server.releaseHung();
      await until("lost");
      expect(holder()).toBe("device-b");
      expect(writes()).toEqual([]);
      expectOneWholeRecord([6]);
      await expectServerEqualsDevice(d, matchId);
    });

    it("doesn't wait for the other device to stop scoring", async () => {
      await recordOffline([50]);
      const other = await otherRecord([1]);
      d.goOnline();
      let rallies = 1;
      while (holder() === "device-b" && rallies < 40) {
        await sleep(40); // a point every few seconds, at the scale of the retries here (50 ms for 5 s)
        await other.scoreOnline().then(() => (rallies += 1), () => undefined);
      }
      expect(rallies).toBeLessThan(40);
      await until("held");
      await d.settle(matchId);
      expectOneWholeRecord([50]);
    });

    it.each([5, 15, 60])("settles on a network that answers in %i ms (retries every 50 ms)", async (latency) => {
      await recordOffline([12, 9]);
      await otherRecord([12, 8]);
      server.latencyMs = latency;
      d.goOnline();
      await until("held");
      await d.settle(matchId);
      server.latencyMs = 0;
      expectOneWholeRecord([12, 9]);
      expect(claims() - 1).toBe(1);
    });
  });

  it("is left to the tab that replicates: another one only lets the person score", async () => {
    const [setId] = await recordOffline([5]);
    await otherRecord([3]);
    const leads = vi.spyOn(d.manager as any, "leads", "get").mockReturnValue(false);
    d.goOnline();
    await waitFor(() => holder() === "device-a", { message: "scoring taken" });
    await holdsFor(() => writes().length === 0, 200, "nothing uploaded");
    expect(await claimOf()).toBe("pending-force");
    await d.recordRally(matchId, setId, 6);
    leads.mockReturnValue(true);
    await until("held");
    await d.settle(matchId);
    expectOneWholeRecord([6]);
  });

  it("doesn't happen for a device alone: its rows go one by one, and a cut loses nothing", async () => {
    await d.scoreMatch(matchId);
    d.goOffline();
    await d.recordSets(matchId, [20, 15]);
    await until("pending-force");
    const mine = await pointsHere();
    let sent = 0;
    server.onWrite = () => ++sent % 25 === 0 && d.goOffline();
    for (let tries = 0; tries < 10 && (await d.pending.count({ matchId })) > 0; tries++) {
      d.goOnline();
      await waitFor(async () => !d.online || (await d.pending.count({ matchId })) === 0, { message: "cut or done" });
    }
    server.onWrite = null;
    d.goOnline();
    await d.settle(matchId);
    expect(writes().every((entry) => entry.ids.length === 1 && entry.op !== "upsert"), "row by row").toBe(true);
    expect(pointIds(live("score_points") as any)).toEqual(mine);
    expectOneWholeRecord([20, 15]);
    expect(settled.every(({ kept }) => kept === null)).toBe(true);
    expect((await d.manager.tracked.entry(matchId))?.tookOver).toBeUndefined();
  });

  it("is not done for changes that don't go further, when the other device recorded nothing: they are put aside", async () => {
    await d.scoreMatch(matchId);
    const [setId] = await d.recordSets(matchId, [3]);
    await d.settle(matchId);
    d.goOffline();
    const event = anEvent(matchId, setId);
    await d.db.events.insert(event as any);
    await until("pending-force");
    server.setScorer(matchId, { deviceId: "device-b", name: "Sam" });
    d.goOnline();
    await until("lost");
    expect(holder()).toBe("device-b");
    expect(await d.pending.get("events", event.id)).toMatchObject({ status: "superseded" });
    expect(await d.db.events.findOne(event.id).exec()).not.toBeNull();
  });
});
