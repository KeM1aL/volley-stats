import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_RECORD_ATTEMPTS } from "@/lib/rxdb/sync/errors";
import { REFUSED_RECORD_RETRY_MS, type Settlement } from "@/lib/rxdb/sync/manager";
import type { FakeSupabaseServer, Fault, Row } from "../fakes/fake-supabase";
import { aFormat, anEvent, aPlayerStat, aScorePoint } from "../helpers/fixtures";
import { OtherDevice } from "../helpers/other-device";
import { expectServerEqualsDevice, type TestDevice } from "../helpers/test-device";
import { holdsFor, sleep, waitFor } from "../helpers/wait";
import { setupManagerSuite } from "./manager-helpers";

const FUNCTION = "rpc:replace_match_record";
const GONE_PLAYER = "10000000-0000-4000-8000-0000000000ff";

/**
 * This device's record replaces the one of another device, through the database function. The device under test is a
 * real one; the other one is played by OtherDevice.
 */
describe("a record that replaces another one", () => {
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
    await signIn();
    vi.spyOn(console, "debug").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    server.onWrite = null;
    server.onRpc = null;
    server.releaseHung();
    vi.restoreAllMocks();
  });

  async function signIn(): Promise<void> {
    d.manager.settled$.subscribe((settlement) => settled.push(settlement));
    await d.signIn();
  }

  const claimOf = async () => (await d.manager.tracked.entry(matchId))?.claim;
  const until = (claim: string) => waitFor(async () => (await claimOf()) === claim, { message: `claim ${claim}` });
  const holder = () => server.row("matches", matchId)!.scorer_device_id;
  const live = (table: string) => server.rows(table, (row) => row.match_id === matchId && !row._deleted);
  const ids = (rows: { id: string }[]) => rows.map((row) => row.id).sort();
  const onServer = () => ids(live("score_points") as any);
  const pointsHere = async () => ids((await d.db.score_points.find({ selector: { match_id: matchId } }).exec()) as any);
  const by = (deviceId: string) => server.log.filter((entry) => entry.headers["x-device-id"] === deviceId);
  /** Rows sent one by one, as a device alone does. */
  const writes = () => by("device-a").filter((entry) => ["insert", "update"].includes(entry.op));
  const calls = () => by("device-a").filter((entry) => entry.table === FUNCTION);
  const claims = () => by("device-a").filter((entry) => entry.table === "rpc:claim_match_scorer" && entry.status === 200).length;
  const count = (status: "pending" | "rejected" | "superseded") => d.pending.count({ matchId, statuses: [status] });
  const refused = () => waitFor(async () => (await count("rejected")) > 0, { message: "refused" });
  const reasons = async () => [...new Set((await d.pending.list({ matchId, statuses: ["rejected"] })).map((entry) => entry.error_code))];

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

  async function finishes(rallies: number[]): Promise<void> {
    await until("held");
    await d.settle(matchId);
    expectOneWholeRecord(rallies);
    await expectServerEqualsDevice(d, matchId);
    expect(await d.pending.count({ matchId }), "nothing unsent").toBe(0);
  }

  /** The other device's record is on the server, whole. */
  async function otherRecord(rallies: number[]): Promise<OtherDevice> {
    const other = new OtherDevice(server, matchId).recordSets(rallies);
    await other.takeScoring();
    await other.replace();
    return other;
  }

  async function recordOffline(rallies: number[]): Promise<string[]> {
    await d.openMatch(matchId);
    d.goOffline();
    await d.manager.claimMatchOffline(matchId);
    return d.recordSets(matchId, rallies);
  }

  /** Both devices recorded a first set together, then this one went on without network, and so did the other one. */
  async function partInTheMiddle(): Promise<OtherDevice> {
    await d.scoreMatch(matchId);
    const [setId] = await d.recordSets(matchId, [4]);
    const event = anEvent(matchId, setId);
    await d.db.events.insert(event as any);
    await d.settle(matchId);
    const other = new OtherDevice(server, matchId);
    d.goOffline();
    for (let n = 5; n <= 10; n++) await d.recordRally(matchId, setId, n);
    await d.db.events.findOne(event.id).remove();
    const second = await d.startSet(matchId, { set_number: 2 });
    await d.recordRally(matchId, second.id, 1);
    await d.db.events.insert(anEvent(matchId, second.id) as any);
    await d.db.matches.findOne(matchId).update({ $set: { home_score: 1 } });
    await until("pending-force");
    await other.takeScoring();
    await other.scoreOnline();
    await other.recordSets([2]).replace();
    // What this device did while it was alone.
    server.log.length = 0;
    settled.length = 0;
    return other;
  }

  const lastSet = async () => (await d.db.sets.find({ selector: { match_id: matchId }, sort: [{ set_number: "desc" }] } as any).exec())[0];

  it("goes in one request, and the server never shows anything but one of the two", async () => {
    await recordOffline([30, 6]);
    await otherRecord([30, 5]);
    d.goOnline();
    await finishes([30, 6]);
    expect(calls().map((call) => call.status)).toEqual([200]);
    expect(writes()).toEqual([]);
    expect(claims(), "scoring taken once").toBe(1);
    expect(settled).toEqual([{ matchId, kept: "here", rewritten: false }]);
  });

  it("180 rallies against 160, on a slow network", async () => {
    await recordOffline([45, 45, 45, 45]);
    await otherRecord([40, 40, 40, 40]);
    server.latencyMs = 60;
    d.goOnline();
    await until("held");
    server.latencyMs = 0;
    await finishes([45, 45, 45, 45]);
    expect(calls()).toHaveLength(1);
  }, 40_000);

  it("shared by the two devices until they parted: what each removed or added follows the record", async () => {
    await partInTheMiddle();
    d.goOnline();
    await finishes([10, 1]);
    expect(server.row("matches", matchId)).toMatchObject({ home_score: 1, scorer_device_id: "device-a" });
    expect(live("events")).toHaveLength(1);
    expect(writes()).toEqual([]);
  });

  describe("stopped", () => {
    type Stop = [string, () => void];
    const stops: Stop[] = [
      ["before the call", () => server.failNextOn(FUNCTION, "network")],
      ["after the call, its answer lost", () => server.loseNextResponse(FUNCTION)],
    ];

    /** The device is cut at that moment. */
    async function stopped(stop: () => void): Promise<{ theirs: string[]; mine: string[]; other: OtherDevice }> {
      const other = await partInTheMiddle();
      const theirs = onServer();
      const mine = await pointsHere();
      stop();
      server.onRpc = (name) => name === "replace_match_record" && d.goOffline();
      d.goOnline();
      await waitFor(() => !d.online, { message: "the call cut" });
      server.onRpc = null;
      return { theirs, mine, other };
    }

    it.each(stops)("%s: one whole record on the server, and this device goes on scoring, then finishes", async (when, stop) => {
      const { theirs, mine } = await stopped(stop);
      expect(onServer()).toEqual(when.startsWith("before") ? theirs : mine);
      await holdsFor(async () => (await claimOf()) === "pending-force", 150, "the match can be scored without network");
      await d.recordRally(matchId, (await lastSet()).id, 2);
      d.goOnline();
      await finishes([10, 2]);
      expect(live("events")).toHaveLength(1);
      expect(writes(), "whole, not row by row").toEqual([]);
      expect(settled).toEqual([{ matchId, kept: "here", rewritten: false }]);
    });

    it.each(stops)("%s, then undone here: the undo is part of it", async (_, stop) => {
      const [setId] = await recordOffline([6]);
      await otherRecord([3]);
      stop();
      server.onRpc = (name) => name === "replace_match_record" && d.goOffline();
      d.goOnline();
      await waitFor(() => !d.online, { message: "the call cut" });
      server.onRpc = null;
      const point = (await d.db.score_points.findOne({ selector: { match_id: matchId, point_number: 6 } }).exec())!;
      await d.db.player_stats.findOne(point.player_stat_id!).remove();
      await point.remove();
      await d.db.sets.findOne(setId).update({ $set: { home_score: 3, away_score: 2 } });
      d.goOnline();
      await finishes([5]);
    });

    it.each(stops)("%s, then undone here until the other record goes further", async (when, stop) => {
      await recordOffline([5]);
      await otherRecord([4]);
      stop();
      server.onRpc = (name) => name === "replace_match_record" && d.goOffline();
      d.goOnline();
      await waitFor(() => !d.online, { message: "the call cut" });
      server.onRpc = null;
      for (const number of [5, 4]) {
        const point = (await d.db.score_points.findOne({ selector: { match_id: matchId, point_number: number } }).exec())!;
        await d.db.player_stats.findOne(point.player_stat_id!).remove();
        await point.remove();
      }
      await (await lastSet()).incrementalPatch({ home_score: 2, away_score: 1 });
      d.goOnline();
      // Kept, unless this device's was already the only one left.
      const isBefore = when.startsWith("before");
      await finishes([isBefore ? 4 : 3]);
      expect(settled).toEqual([isBefore ? { matchId, kept: "server", rewritten: true } : { matchId, kept: "here", rewritten: false }]);
    });

    it.each(stops)("%s, and the app closed: opened again, it finishes by itself", async (_, stop) => {
      const { mine } = await stopped(stop);
      await d.restart();
      d.goOnline();
      await signIn();
      await finishes([10, 1]);
      expect(onServer()).toEqual(mine);
    });

    it("between the answer and the last reading, and the app closed: it finishes by itself", async () => {
      await recordOffline([5]);
      await otherRecord([3]);
      server.onRpc = (name, { status }) => name === "replace_match_record" && status === 200 && server.hang("rpc:get_match_scorer");
      d.goOnline();
      await waitFor(() => server.hungCount > 0, { message: "the last reading" });
      server.onRpc = null;
      await d.restart();
      server.releaseHung();
      await signIn();
      await finishes([5]);
    });

    it.each(stops)("%s: the other device takes scoring and goes on, and no record is mixed or lost", async (when, stop) => {
      const { theirs, mine, other } = await stopped(stop);
      const isBefore = when.startsWith("before");
      await other.takeScoring();
      other.adopt();
      expect(onServer(), "what the other device finds").toEqual(isBefore ? theirs : mine);
      await other.scoreOnline();
      d.goOnline();
      // It goes on either from its own record, which goes less far than this device's, or from this device's.
      await until(isBefore ? "held" : "lost");
      if (isBefore) await d.settle(matchId);
      expect(onServer()).toEqual(expect.arrayContaining(mine));
      expect(onServer()).toHaveLength(mine.length + (isBefore ? 0 : 1));
      expect(holder()).toBe(isBefore ? "device-a" : "device-b");
      expect(await pointsHere()).toEqual(onServer());
    });

    it("while signing out: it stays whole here, and goes when the same person signs in again", async () => {
      await recordOffline([5]);
      await otherRecord([3]);
      const mine = await pointsHere();
      server.failNextOn(FUNCTION, ...Array<Fault>(50).fill("network"));
      d.goOnline();
      await waitFor(() => calls().length > 0, { message: "the call" });
      await d.manager.setUser(null);
      server.clearFaults();
      expect(await pointsHere()).toEqual(mine);
      await d.signIn();
      await finishes([5]);
    });

    it("while signing out, as the server is read: nothing is sent for a person who left", async () => {
      await recordOffline([5]);
      await otherRecord([3]);
      server.onRpc = (name, { status }) => name === "claim_match_scorer" && status === 200 && server.hang("events", (query) => query.op === "select");
      d.goOnline();
      await waitFor(() => holder() === "device-a" && server.hungCount > 0, { message: "scoring taken, the match being read" });
      server.onRpc = null;
      await waitFor(async () => !!(await d.manager.tracked.entry(matchId))?.tookOver, { message: "noted" });
      const signedOut = d.manager.setUser(null);
      server.releaseHung();
      await signedOut;
      await sleep(100);
      expect(calls()).toEqual([]);
      await d.signIn();
      await finishes([5]);
    });
  });

  // 60 of the 90 points uploaded row by row, then the other record beside them, would make a mix that looks like 95.
  it("90 rallies here, a part of them uploaded row by row when the other device's 85 arrive", async () => {
    await d.scoreMatch(matchId);
    d.goOffline();
    await d.recordSets(matchId, [40, 40, 10]);
    await until("pending-force");
    const other = new OtherDevice(server, matchId).recordSets([25, 25, 35]);
    server.onWrite = () => live("score_points").length >= 60 && d.goOffline();
    d.goOnline(); // alone so far: row by row
    await waitFor(() => !d.online, { message: "the upload cut" });
    server.onWrite = null;
    expect(calls()).toEqual([]);
    await other.takeScoring();
    await other.replace();
    expectOneWholeRecord([25, 25, 35]);
    d.goOnline();
    await waitFor(async () => holder() === "device-a" && (await claimOf()) === "held", { message: "scoring taken back" });
    await finishes([40, 40, 10]);
  }, 40_000);

  describe("scoring while it runs", () => {
    it("is recorded at once, and uploaded after it", async () => {
      const [setId] = await recordOffline([5]);
      await otherRecord([3]);
      server.hang(FUNCTION);
      d.goOnline();
      await waitFor(() => server.hungCount > 0, { message: "the record on its way" });
      await d.recordRally(matchId, setId, 6);
      await d.db.score_points.findOne({ selector: { match_id: matchId, point_number: 5 } }).remove(); // and one undone
      server.releaseHung();
      await until("held");
      await d.settle(matchId);
      expect(live("score_points").map((point) => point.point_number).sort()).toEqual([1, 2, 3, 4, 6]);
      await expectServerEqualsDevice(d, matchId);
      expect(calls()).toHaveLength(1);
    });

    it("is possible as soon as the person took scoring back, before it ends", async () => {
      await recordOffline([5]);
      await d.manager.tracked.setClaim(matchId, "lost", null);
      await d.pending.supersedeMatch(matchId);
      await otherRecord([3]);
      server.hang(FUNCTION);
      d.online = true;
      expect(await d.manager.takeScoring(matchId)).toBe("reload");
      expect(await claimOf()).toBe("pending-force");
      expect(await count("superseded")).toBe(0);
      await d.recordRally(matchId, (await lastSet()).id, 6);
      server.releaseHung();
      await finishes([6]);
    });
  });

  describe("refused for good", () => {
    type Refusal = [string, () => void, () => void];
    const refusals: Refusal[] = [
      ["rls", () => server.ignoreWrites("score_points", () => true), () => server.heedWrites("score_points")],
      ["not_stored", () => server.setTrigger("sets", (row) => ({ ...row, home_score: 0 })), () => server.dropTrigger("sets")],
      ["server_outdated", () => server.dropFunction("replace_match_record"), () => server.createFunction("replace_match_record")],
    ];

    it.each(refusals)("%s: it stays whole here with the reason, the server is left alone, and Retry sends it", async (code, refuse, accept) => {
      await recordOffline([5]);
      await otherRecord([3]);
      const mine = await pointsHere();
      const theirs = onServer();
      refuse();
      d.goOnline();
      await refused();
      expect(await reasons()).toEqual([code]);
      expect(await count("pending")).toBe(0);
      expect(await claimOf()).toBe("pending-force");
      await sleep(50);
      const asked = server.log.length;
      await sleep(300);
      // The replications' own reads wait for the match to be settled; nothing is sent, claimed or compared.
      const since = server.log.slice(asked);
      expect(since.filter((entry) => entry.op !== "select" || entry.table === "score_points")).toEqual([]);
      expect(calls()).toHaveLength(1);
      expect(writes(), "never row by row").toEqual([]);
      expect(await pointsHere()).toEqual(mine);
      expect(onServer()).toEqual(theirs);
      expect(settled).toEqual([]);
      accept();
      await d.manager.retryRejected(matchId);
      await finishes([5]);
    });

    it("goes again at the next start of the app", async () => {
      await recordOffline([5]);
      await otherRecord([3]);
      server.dropFunction("replace_match_record");
      d.goOnline();
      await refused();
      server.createFunction("replace_match_record");
      await d.restart();
      await signIn();
      await finishes([5]);
    });

    it("for one row, whose player no longer exists: Retry works once the cause is gone", async () => {
      const [setId] = await recordOffline([5]);
      await d.db.events.insert(anEvent(matchId, setId, { player_id: GONE_PLAYER }) as any);
      await otherRecord([3]);
      d.goOnline();
      await refused();
      expect(await reasons()).toEqual(["reference_missing"]);
      expect(await count("pending")).toBe(0);
      // Too early: refused again, nothing changes.
      await d.manager.retryRejected(matchId);
      await waitFor(() => calls().length === 2, { message: "sent again" });
      await refused();
      expect(live("score_points")).toHaveLength(3);
      server.seed("team_members", { id: GONE_PLAYER, name: "Back" });
      await d.manager.retryRejected(matchId);
      await finishes([5]);
    });

    it("scoring goes on, offline too, and what is recorded goes with it, a while later", async () => {
      const [setId] = await recordOffline([5]);
      await otherRecord([3]);
      server.denyWrites("score_points", () => true);
      d.goOnline();
      await refused();
      await d.recordRally(matchId, setId, 6);
      await holdsFor(() => calls().length === 1, 200, "not sent again for each point");
      d.goOffline();
      await d.recordRally(matchId, setId, 7);
      server.allowWrites("score_points");
      d.goOnline();
      await holdsFor(() => calls().length === 1, 200, "nor for a connection that comes back");
      const now = Date.now();
      vi.spyOn(Date, "now").mockImplementation(() => now + REFUSED_RECORD_RETRY_MS);
      await finishes([7]);
      expect(calls()).toHaveLength(2);
    });

    it("then discarded by the person: this device shows the server's match, and nothing stays unsent", async () => {
      await recordOffline([5]);
      await otherRecord([3]);
      const theirs = onServer();
      server.denyWrites("score_points", () => true);
      d.goOnline();
      await refused();
      // What the account settings look at before offering it.
      expect(await count("pending")).toBe(0);
      await d.manager.discardRejected();
      await until("held");
      await d.settle(matchId);
      expect(await d.pending.count({ matchId })).toBe(0);
      expect(onServer()).toEqual(theirs);
      expect(await pointsHere()).toEqual(theirs);
      expectOneWholeRecord([3]);
      expect(calls()).toHaveLength(1);
      await expectServerEqualsDevice(d, matchId);
    });
  });

  describe("failed for now", () => {
    it.each<Fault>(["network", "server-error", "deadlock", "jwt-expired", "anon-rls"])("%s: sent again as long as it takes, without a word", async (fault) => {
      await recordOffline([5]);
      await otherRecord([3]);
      const failures = MAX_RECORD_ATTEMPTS + 3;
      server.failNextOn(FUNCTION, ...Array<Fault>(failures).fill(fault));
      d.goOnline();
      await finishes([5]);
      expect(calls()).toHaveLength(failures + 1);
    });

    it.each<Fault>(["statement-timeout", "timeout"])("%s: too slow several times in a row, it ends with a reason", async (fault) => {
      await recordOffline([5]);
      await otherRecord([3]);
      server.failNextOn(FUNCTION, ...Array<Fault>(MAX_RECORD_ATTEMPTS).fill(fault));
      d.goOnline();
      await refused();
      expect(await reasons()).toEqual(["too_slow"]);
      await holdsFor(() => calls().length === MAX_RECORD_ATTEMPTS, 300, "not sent any more");
      await d.manager.retryRejected(matchId);
      await finishes([5]);
    });

    it("a match that keeps changing: read again a few times, then left for later, then told", async () => {
      await recordOffline([5]);
      await otherRecord([3]);
      server.onRpc = null;
      // Edited on the website each time it has just been read.
      const run = server.execute.bind(server);
      let reads = 0;
      vi.spyOn(server, "execute").mockImplementation((query) => {
        const answer = run(query);
        if (query.table === "matches" && query.op === "select" && holder() === "device-a") {
          reads += 1;
          server.editAsWebsite("matches", matchId, { location: `Gym ${reads}` });
        }
        return answer;
      });
      d.goOnline();
      await refused();
      expect(await reasons()).toEqual(["too_many_attempts"]);
      const sent = calls().length;
      await holdsFor(() => calls().length === sent, 300, "not sent any more");
      expect(await pointsHere()).toHaveLength(5);
      vi.mocked(server.execute).mockRestore();
      await d.manager.retryRejected(matchId);
      await finishes([5]);
      expect(server.row("matches", matchId)!.location, "the website's edit").toBe(`Gym ${reads}`);
    });

    it("a match edited on the website while it was compared: compared again at once", async () => {
      await recordOffline([5]);
      await otherRecord([3]);
      server.onRpc = (name, _, deviceId) => {
        if (name !== "claim_match_scorer" || deviceId !== "device-a") return;
        server.onRpc = null;
        server.hang(FUNCTION);
      };
      d.goOnline();
      await waitFor(() => server.hungCount > 0, { message: "the record on its way" });
      server.editAsWebsite("matches", matchId, { location: "Gym" });
      server.releaseHung();
      await finishes([5]);
      expect(calls().map((call) => call.code)).toEqual(["P0001", null]);
      expect((await d.db.matches.findOne(matchId).exec())!.location).toBe("Gym");
    });
  });

  describe("a row the other device was still inserting, written after it", () => {
    /** Written right after the first replacement. */
    function late(row: () => [string, Row]): () => Row {
      let id: [string, string];
      server.onRpc = (name, { status }) => {
        if (name !== "replace_match_record" || status !== 200) return;
        server.onRpc = null;
        const [table, values] = row();
        server.seed(table, values);
        id = [table, values.id];
      };
      return () => server.row(...id)!;
    }

    it.each(["a point of the set that was removed", "a statistic of the set that was removed", "a point of the set both have"])("%s: removed by a second call", async (kind) => {
      const other = await partInTheMiddle();
      const [shared, theirs] = other.rows.sets;
      const row = late(() => {
        if (kind.startsWith("a statistic")) return ["player_stats", aPlayerStat(matchId, theirs.id)];
        return ["score_points", aScorePoint(matchId, (kind.endsWith("removed") ? theirs : shared).id, 11)];
      });
      d.goOnline();
      await finishes([10, 1]);
      expect(row()).toMatchObject({ _deleted: true });
      expect(calls().map((call) => call.status)).toEqual([200, 200]);
    });

    describe.each([
      ["whose answer was lost", () => server.loseNextResponse(FUNCTION)],
      ["whose answer came", () => undefined],
    ])("after a call %s, cut before the last reading", (_, stop) => {
      it.each(["at once", "after one more cut", "in the app opened again"])("is removed %s, by a call that sends the record again", async (when) => {
        await recordOffline([5]);
        const other = await otherRecord([3]);
        const row = late(() => {
          d.goOffline();
          return ["player_stats", aPlayerStat(matchId, other.rows.sets[0].id)];
        });
        stop();
        d.goOnline();
        await waitFor(() => !d.online, { message: "cut" });
        await holdsFor(async () => (await claimOf()) === "pending-force", 100, "can be scored");
        if (when === "after one more cut") {
          server.failNextOn(FUNCTION, "network");
          d.goOnline();
          await waitFor(() => calls().length === 2, { message: "sent again" });
        }
        if (when === "in the app opened again") await d.restart();
        d.goOnline();
        if (when === "in the app opened again") await signIn();
        await finishes([5]);
        expect(row()).toMatchObject({ _deleted: true });
      });
    });

    it("isn't one in the app opened again, when another device scored in between", async () => {
      await recordOffline([5]);
      const other = await otherRecord([3]);
      server.onRpc = (name, { status }) => name === "replace_match_record" && status === 200 && d.goOffline();
      d.goOnline();
      await waitFor(() => !d.online, { message: "cut" });
      server.onRpc = null;
      await other.takeScoring();
      await other.adopt().scoreOnline();
      server.setScorer(matchId, { deviceId: "device-a" });
      await d.restart();
      d.goOnline();
      await signIn();
      await finishes([6]);
    });

    it("a comment outside the sets stays, without a second call", async () => {
      await recordOffline([5]);
      await otherRecord([3]);
      const row = late(() => ["events", anEvent(matchId, null)]);
      d.goOnline();
      await finishes([5]);
      expect(row()).toMatchObject({ _deleted: false });
      expect(calls()).toHaveLength(1);
    });

    it("but recorded by a device that took scoring in between: it is that device's work, and stays", async () => {
      await recordOffline([5]);
      const other = await otherRecord([3]);
      server.onRpc = (name, { status }) => {
        if (name !== "replace_match_record" || status !== 200) return;
        server.onRpc = null;
        server.hang("rpc:get_match_scorer");
      };
      d.goOnline();
      await waitFor(() => server.hungCount > 0, { message: "the last reading" });
      await other.takeScoring();
      await other.adopt().scoreOnline();
      const [added] = live("score_points").filter((point) => point.point_number === 6);
      // Given back to this device before it reads: the same holder as when it sent its record.
      server.setScorer(matchId, { deviceId: "device-a" });
      server.releaseHung();
      await finishes([6]);
      expect(onServer()).toContain(added.id);
      expect(await pointsHere()).toContain(added.id);
      expect(calls()).toHaveLength(1);
    });
  });

  describe("crossing another device", () => {
    it("that takes scoring during the call: refused, compared again, and nothing is mixed", async () => {
      await recordOffline([5]);
      const other = await otherRecord([3]);
      const mine = await pointsHere();
      server.hang(FUNCTION, (call) => call.headers["x-device-id"] === "device-a");
      d.goOnline();
      await waitFor(() => server.hungCount > 0, { message: "the record on its way" });
      const theirs = onServer();
      await other.takeScoring();
      server.releaseHung();
      await waitFor(() => server.responseCodes().includes("P0001"), { message: "the call refused" });
      expect(onServer()).toEqual(theirs);
      expect(await pointsHere()).toEqual(mine);
      await finishes([5]);
    });

    // A device alone uploads row by row, so its record is seen growing.
    it("in the middle of its row by row upload: the longer record is whole in the end", async () => {
      await recordOffline([5]);
      const mine = await pointsHere();
      const other = new OtherDevice(server, matchId).recordSets([12]);
      await other.takeScoring();
      const { sets, player_stats, score_points } = other.rows;
      await other.insert("sets", sets[0]);
      for (let n = 0; n < 3; n++) {
        await other.insert("player_stats", player_stats[n]);
        await other.insert("score_points", score_points[n]);
      }
      d.goOnline();
      await until("held");
      expect(onServer()).toEqual(mine);
      await expect(other.insert("score_points", score_points[3])).rejects.toMatchObject({ message: "scorer_mismatch" });
      // Refused, it compares in turn: its record goes further.
      await other.takeScoring();
      await other.replace();
      d.platform.foreground();
      await until("lost");
      await holdsFor(() => holder() === "device-b", 200, "it stays so");
      expectOneWholeRecord([12]);
      // Its own was all uploaded: as for any device online that loses scoring, it stays on screen, with a banner saying so.
      expect(await pointsHere()).toEqual(mine);
      expect(await d.manager.wasReplaced(matchId)).toBe(true);
    });

    it("a third one that puts a record going further in its place: this one gives way, once", async () => {
      await recordOffline([5]);
      await otherRecord([3]);
      const third = new OtherDevice(server, matchId, "device-c", "Robin").fromScratch().recordSets([8]);
      server.hang(FUNCTION, (call) => call.headers["x-device-id"] === "device-a");
      d.goOnline();
      await waitFor(() => server.hungCount > 0, { message: "the record on its way" });
      await third.takeScoring();
      await third.replace();
      server.releaseHung();
      await until("lost");
      expect(holder()).toBe("device-c");
      expectOneWholeRecord([8]);
      await expectServerEqualsDevice(d, matchId);
      const asked = claims();
      d.platform.foreground();
      await holdsFor(() => holder() === "device-c" && claims() === asked, 300, "it stays so");
    });

    it("both back at the same moment, whatever is answered first: the longer record is whole in the end", async () => {
      for (const theirs of [4, 7]) {
        const other = new OtherDevice(server, matchId).fromScratch().recordSets([theirs]);
        if (theirs === 4) await recordOffline([5]);
        await other.takeScoring();
        d.goOnline();
        await Promise.allSettled([other.replace(), sleep(5).then(() => other.replace())]);
        await waitFor(async () => ["held", "lost"].includes((await claimOf())!) && onServer().length > 0, { message: "settled" });
        // The other device, refused, compares in turn.
        if (holder() === "device-a" && theirs > 5) {
          await other.takeScoring();
          await other.replace();
        }
        await waitFor(() => onServer().length === Math.max(5, theirs), { message: "the longer one" });
        expectOneWholeRecord([Math.max(5, theirs)]);
      }
    });
  });

  describe("on the device whose record is replaced", () => {
    /** What the live page does when it opens. */
    async function openPage(): Promise<void> {
      await d.openMatch(matchId);
      await d.manager.claimMatch(matchId).catch(() => undefined);
    }

    const records: [string, () => Promise<void>][] = [
      ["recorded online", async () => {
        await d.scoreMatch(matchId);
        await d.recordSets(matchId, [3]);
        await d.settle(matchId);
      }],
      // Its own record had just replaced another one: the server is thought to have a part of it only.
      ["kept over another one before", async () => {
        await recordOffline([3]);
        await otherRecord([2]);
        d.goOnline();
        await until("held");
        await d.settle(matchId);
        await d.manager.tracked.setClaim(matchId, "held", null, { unsentRecord: true });
      }],
      ["recorded partly without network", async () => {
        await d.scoreMatch(matchId);
        const [setId] = await d.recordSets(matchId, [2]);
        await d.settle(matchId);
        d.goOffline();
        await d.recordRally(matchId, setId, 3);
        await until("pending-force");
      }],
    ];
    const returns: [string, () => Promise<void>, () => Promise<void>][] = [
      ["left open", async () => undefined, async () => d.platform.foreground()],
      ["offline", async () => d.goOffline(), async () => undefined],
      ["closed", async () => d.manager.destroy(), async () => {
        await d.restart();
        await signIn();
        await openPage();
      }],
    ];
    const moments: [string, boolean][] = [["knowing that scoring was taken", true], ["knowing nothing", false]];
    const cases = records.flatMap((record) => returns.flatMap((back) => moments.map((moment) => [record[0], back[0], moment[0], record[1], back, moment[1]] as const)));

    it.each(cases)("%s, app %s, %s: it is told that a more complete one was kept", async (_record, how, _moment, record, [, leave, comeBack], knows) => {
      await record();
      const other = new OtherDevice(server, matchId).fromScratch().recordSets([6]);
      await other.takeScoring();
      if (knows) {
        d.platform.foreground();
        await sleep(100);
      }
      await leave();
      // The replacement was cut, and goes through later.
      await other.takeScoring();
      await other.replace();
      await sleep(50);
      await comeBack();
      d.goOnline();
      await until("lost");
      const noted = async () => (await d.manager.tracked.entry(matchId))?.replaced === true;
      // Back in the foreground, it finds out without the page asking.
      if (knows && how === "left open") await waitFor(noted, { message: "noted", timeoutMs: 2000 });
      await waitFor(() => d.manager.wasReplaced(matchId), { message: "told", timeoutMs: 2000 });
      expect(await noted(), "for the page, and when the app is opened again").toBe(true);
    });
  });

  describe("on the device that gives way as it settles", () => {
    it("isn't told that its record was replaced when the other one only undid a point and went on", async () => {
      await d.scoreMatch(matchId);
      const [setId] = await d.recordSets(matchId, [3]);
      await d.settle(matchId);
      d.goOffline();
      await d.db.events.insert(anEvent(matchId, setId) as any);
      await until("pending-force");
      const other = new OtherDevice(server, matchId).adopt();
      await other.takeScoring();
      const undone = live("score_points").at(-1)!;
      server.seed("score_points", { ...undone, _deleted: true, updated_at: new Date(Date.now() + 1000).toISOString() });
      const at = other.rows.score_points.findIndex((point) => point.id === undone.id);
      other.rows.score_points.splice(at, 1);
      for (let n = 0; n < 2; n++) {
        await other.scoreOnline();
        other.adopt();
      }
      d.goOnline();
      await until("lost");
      await waitFor(async () => (await pointsHere()).length === 4, { message: "the points it shows" });
      expect(await d.manager.wasReplaced(matchId)).toBe(false);
    });

    it("is still told when the app closed as the other record was coming in", async () => {
      await d.scoreMatch(matchId);
      const [setId] = await d.recordSets(matchId, [2]);
      await d.settle(matchId);
      d.goOffline();
      await d.recordRally(matchId, setId, 3);
      await until("pending-force");
      const other = new OtherDevice(server, matchId).fromScratch().recordSets([6]);
      await other.takeScoring();
      await other.replace();
      // The points are written, and the end of the settlement never comes.
      const { tracked } = d.manager;
      const setClaim = tracked.setClaim.bind(tracked);
      const cut = vi.spyOn(tracked, "setClaim").mockImplementation(async (id, claim, ...rest) => {
        if (claim === "lost") throw new Error("closed");
        return setClaim(id, claim, ...rest);
      });
      d.goOnline();
      await waitFor(() => cut.mock.calls.some(([, claim]) => claim === "lost"), { message: "the end of the settlement cut" });
      expect(await claimOf()).toBe("settling");
      await d.restart();
      await signIn();
      await until("lost");
      expect(await d.manager.wasReplaced(matchId)).toBe(true);
    });
  });

  describe("two devices that both take scoring", () => {
    it("can't do it for ever: after a few times over one record, the person is asked", async () => {
      await recordOffline([5]);
      const other = await otherRecord([3]);
      // The other one takes it back each time, and never uploads anything.
      server.onRpc = (name, { status }, deviceId) => {
        if (name === "claim_match_scorer" && deviceId === "device-a" && status === 200) void other.takeScoring();
      };
      const before = claims();
      d.goOnline();
      await waitFor(async () => !!(await d.manager.tracked.entry(matchId))?.lostTo, { message: "left to the person" });
      await holdsFor(() => claims() - before === 3, 500, "it stops there");
      server.onRpc = null;
      expect(await d.manager.tracked.entry(matchId)).toMatchObject({ claim: "pending-force", lostTo: { name: "Sam" }, tookOver: { times: 3 } });
      expect(await pointsHere()).toHaveLength(5);
      // It can go on scoring meanwhile, and that alone doesn't settle it.
      await d.recordRally(matchId, (await lastSet()).id, 6);
      await holdsFor(async () => holder() === "device-b" && !!(await d.manager.tracked.entry(matchId))?.lostTo, 200, "still asked");

      expect(await d.manager.claimMatch(matchId)).toMatchObject({ claimed: false, personDecides: true, holder: { name: "Sam" } });
      expect(await d.manager.takeScoring(matchId)).toBe("reload");
      await finishes([6]);
      expect((await d.manager.tracked.entry(matchId))?.lostTo).toBeNull();
    });

    // The server names this device, which never heard of it; then a person takes scoring back on the other one.
    it.each([false, true])("counts the times whose answer was lost (app opened again each time: %s)", async (reopened) => {
      await recordOffline([5]);
      const other = await otherRecord([3]);
      let taken = 0;
      server.onRpc = (name, _, deviceId) => {
        if (name !== "claim_match_scorer" || deviceId !== "device-a" || holder() !== "device-a") return;
        taken += 1;
        d.goOffline();
      };
      for (let times = 1; times <= 5; times++) {
        server.loseNextResponse("rpc:claim_match_scorer");
        d.goOnline();
        await waitFor(() => !d.online, { message: `taken ${times} times`, timeoutMs: 700 }).catch(() => undefined);
        d.goOffline();
        server.clearFaults();
        await other.takeScoring();
        if (!reopened) continue;
        await d.restart();
        await signIn();
      }
      d.goOnline();
      await waitFor(async () => !!(await d.manager.tracked.entry(matchId))?.lostTo, { message: "left to the person" });
      expect(taken).toBe(3);
      expect(holder()).toBe("device-b");
      expect(await pointsHere()).toHaveLength(5);
    });

    it("doesn't count a request that never reached the server", async () => {
      await recordOffline([5]);
      await otherRecord([3]);
      server.failNextOn("rpc:claim_match_scorer", ...Array<Fault>(6).fill("network"));
      d.goOnline();
      await finishes([5]);
      expect((await d.manager.tracked.entry(matchId))?.tookOver).toMatchObject({ times: 1 });
    });

    it("may do it again once the other record went further", async () => {
      await recordOffline([5]);
      const other = await otherRecord([3]);
      for (let times = 1; times <= 3; times++) await d.manager.tracked.takingOver(matchId, { won: false, rallies: 3 }, `claim ${times}`);
      d.goOnline();
      await holdsFor(() => holder() === "device-b", 300, "left to the person");
      await other.scoreOnline();
      await finishes([5]);
      expect((await d.manager.tracked.entry(matchId))?.tookOver).toMatchObject({ record: { won: false, rallies: 4 }, times: 1 });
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
      expect([...writes(), ...calls()]).toEqual([]);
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
      await finishes([50]);
    });
  });

  it("is left to the tab that replicates: another one only lets the person score", async () => {
    const [setId] = await recordOffline([5]);
    await otherRecord([3]);
    const leads = vi.spyOn(d.manager as any, "leads", "get").mockReturnValue(false);
    d.goOnline();
    await waitFor(() => holder() === "device-a", { message: "scoring taken" });
    await holdsFor(() => calls().length === 0, 200, "nothing sent");
    expect(await claimOf()).toBe("pending-force");
    await d.recordRally(matchId, setId, 6);
    leads.mockReturnValue(true);
    await finishes([6]);
  });

  it("is never asked for by a device alone, long offline: its rows go one by one, and a cut loses nothing", async () => {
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
    expect(calls(), "the function").toEqual([]);
    expect(writes().every((entry) => entry.ids.length === 1), "row by row").toBe(true);
    expect(onServer()).toEqual(mine);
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
    // Taken back by the person, they go with the whole record.
    await d.manager.takeScoring(matchId);
    await finishes([3]);
    expect(server.row("events", event.id)).toMatchObject({ _deleted: false });
  });

  it("without a set left, it isn't one: the server's is taken", async () => {
    await d.scoreMatch(matchId);
    const set = await d.startSet(matchId);
    await d.settle(matchId);
    d.goOffline();
    await d.db.sets.findOne(set.id).remove();
    await until("pending-force");
    server.setScorer(matchId, { deviceId: "device-b", name: "Sam" });
    d.goOnline();
    await until("lost");
    expect(await d.manager.takeScoring(matchId)).toBe("reload");
    await finishes([0]);
    expect(calls()).toEqual([]);
  });
});
