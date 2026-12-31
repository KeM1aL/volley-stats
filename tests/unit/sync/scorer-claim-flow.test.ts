import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeSupabaseServer } from "../fakes/fake-supabase";
import { createFakeServer } from "../helpers/server";
import { aScorePoint, aSet, anEvent, seedServerMatch, seedTeams } from "../helpers/fixtures";
import { TestDevice, expectServerEqualsDevice } from "../helpers/test-device";
import { holdsFor, sleep, waitFor } from "../helpers/wait";

describe("scoring device claim", () => {
  let server: FakeSupabaseServer;
  let matchId: string;
  const devices: TestDevice[] = [];

  beforeEach(() => {
    server = createFakeServer();
    seedTeams(server);
    matchId = seedServerMatch(server);
  });
  afterEach(async () => {
    await Promise.all(devices.splice(0).map((device) => device.dispose()));
  });

  async function device(options: { deviceId?: string; userName?: string } = {}) {
    const created = await TestDevice.create(server, options);
    devices.push(created);
    await created.signIn();
    return created;
  }

  /** Another device takes the match over while `write`'s rows are on their way: the server refuses them. */
  async function takenOverDuringUpload<T>(a: TestDevice, write: () => Promise<T>): Promise<T> {
    for (const table of ["sets", "player_stats", "score_points", "events"]) server.hang(table, (query) => query.op !== "select");
    const written = await write();
    server.setScorer(matchId, { deviceId: "device-b", name: "Sam" });
    server.releaseHung();
    await waitFor(async () => (await a.manager.tracked.entry(matchId))?.claim === "two-scores", { message: "A sees the takeover" });
    return written;
  }

  it("claims a free match silently", async () => {
    const a = await device();
    await a.openMatch(matchId);
    expect((await a.manager.claimMatch(matchId)).claimed).toBe(true);
    expect((await a.manager.tracked.entry(matchId))?.claim).toBe("held");
    expect(server.row("matches", matchId)!.scorer_device_id).toBe("device-a");
  });

  it("reports the device holding the match and takes over when forced", async () => {
    server.setScorer(matchId, { deviceId: "device-b", name: "Sam", label: "iPad" });
    const a = await device();
    await a.openMatch(matchId);
    expect(await a.manager.claimMatch(matchId)).toMatchObject({
      claimed: false,
      holder: { deviceId: "device-b", name: "Sam", deviceLabel: "iPad" },
    });
    expect(await a.manager.takeScoring(matchId)).toBe("reload");
    expect(server.row("matches", matchId)!.scorer_device_id).toBe("device-a");
  });

  it("leaves the match to the device holding it when an unforced claim is answered late", async () => {
    server.setScorer(matchId, { deviceId: "device-b", name: "Sam" });
    const a = await device();
    await a.openMatch(matchId);
    server.hang("rpc:get_match_scorer");
    const claim = a.manager.claimMatch(matchId);
    await waitFor(() => server.hungCount > 0, { message: "asked, not answered" });
    expect((await a.manager.tracked.entry(matchId))?.claim).toBeNull();
    server.releaseHung();
    expect(await claim).toMatchObject({ claimed: false, holder: { deviceId: "device-b" } });
    expect((await a.manager.tracked.entry(matchId))?.claim).toBeNull();
    expect(server.row("matches", matchId)!.scorer_device_id).toBe("device-b");
  });

  it("confirms an offline claim before any row of the match uploads", async () => {
    const a = await device();
    await a.openMatch(matchId);
    a.goOffline();
    await a.manager.claimMatchOffline(matchId);
    const set = await a.startSet(matchId);
    await a.recordPoint(matchId, set.id, 1);
    a.goOnline();
    await a.settle(matchId);
    expect(server.row("matches", matchId)!.scorer_device_id).toBe("device-a");
    const claimIndex = server.log.findIndex((entry) => entry.table === "rpc:claim_match_scorer" && entry.status === 200);
    const firstSetWrite = server.log.findIndex((entry) => entry.table === "sets" && entry.op !== "select" && entry.status < 300);
    expect(claimIndex).toBeGreaterThanOrEqual(0);
    expect(claimIndex).toBeLessThan(firstSetWrite);
    await expectServerEqualsDevice(a, matchId);
  });

  it("holds the rows of an offline-scored match back while the claim can't be confirmed, and uploads them once it can", async () => {
    const a = await device();
    await a.openMatch(matchId);
    a.goOffline();
    await a.manager.claimMatchOffline(matchId);
    const set = await a.startSet(matchId);
    const { point } = await a.recordPoint(matchId, set.id, 1);
    // Online again, but the claim RPC is unreachable (everything else answers).
    server.failNextOn("rpc:claim_match_scorer", ...Array(500).fill("network"));
    a.goOnline();
    await waitFor(
      () => server.log.filter((entry) => entry.table === "rpc:claim_match_scorer" && entry.status !== 200).length >= 3,
      { message: "the claim tried and failed repeatedly" }
    );
    expect(server.row("sets", set.id)).toBeUndefined();
    expect(server.row("score_points", point.id)).toBeUndefined();
    expect(server.row("matches", matchId)!.scorer_device_id ?? null).toBeNull();
    expect((await a.manager.tracked.entry(matchId))?.claim).toBe("pending-force");
    expect(await a.pending.count({ matchId, statuses: ["pending"] })).toBe(3); // set, stat and point: waiting, not rejected
    expect(await a.pending.count({ matchId, statuses: ["rejected"] })).toBe(0);

    server.clearFaults();
    await a.settle(matchId);
    expect(server.row("matches", matchId)!.scorer_device_id).toBe("device-a");
    expect(server.row("score_points", point.id)).toBeDefined();
    expect((await a.manager.tracked.entry(matchId))?.claim).toBe("held");
    await expectServerEqualsDevice(a, matchId);
  });

  it("asks for an offline claim once for the rows of all five tables", async () => {
    const a = await device();
    await a.openMatch(matchId);
    a.goOffline();
    await a.manager.claimMatchOffline(matchId);
    await a.db.matches.findOne(matchId).update({ $set: { home_score: 1 } });
    const set = await a.startSet(matchId);
    await a.recordPoint(matchId, set.id, 1);
    await a.db.events.insert(anEvent(matchId, set.id) as any);
    // The first read of the entry is slow (IndexedDB) and returns "pending-force" long after the other
    // replications' claim has landed: it must not look for a claim in flight only to force a second one.
    const entry = a.manager.tracked.entry.bind(a.manager.tracked);
    let reads = 0;
    vi.spyOn(a.manager.tracked, "entry").mockImplementation(async (id) => {
      const read = await entry(id);
      await sleep(++reads === 1 ? 300 : 5);
      return read;
    });
    try {
      const logStart = server.log.length; // offline, each retry tried (and failed) one claim
      a.goOnline();
      await a.settle(matchId);
      const forcedClaims = server.log.slice(logStart).filter((log) => log.table === "rpc:claim_match_scorer");
      expect(forcedClaims).toHaveLength(1);
      expect((await a.manager.tracked.entry(matchId))?.claim).toBe("held");
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("does not ask for the claim again after a stale read of a claim that just landed", async () => {
    const a = await device();
    await a.openMatch(matchId);
    a.goOffline();
    await a.manager.claimMatchOffline(matchId);
    const set = await a.startSet(matchId);
    await a.recordPoint(matchId, set.id, 1);
    // One replication's read of the entry ("pending-force") is held back until another replication's
    // claim has landed, and only then answers: it must not ask a second time.
    const entry = a.manager.tracked.entry.bind(a.manager.tracked);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let held = false;
    vi.spyOn(a.manager.tracked, "entry").mockImplementation(async (id) => {
      const read = await entry(id);
      if (!held && read?.claim === "pending-force") {
        held = true;
        await gate;
      }
      return read;
    });
    try {
      await waitFor(() => held, { message: "a replication reads the entry" });
      const logStart = server.log.length;
      a.goOnline();
      await waitFor(async () => (await entry(matchId))?.claim === "held", { message: "the claim landed" });
      release();
      await a.settle(matchId);
      const forced = server.log.slice(logStart).filter((log) => log.table === "rpc:claim_match_scorer" && log.status === 200);
      expect(forced).toHaveLength(1);
    } finally {
      release();
      vi.restoreAllMocks();
    }
    await expectServerEqualsDevice(a, matchId);
  });

  it("logs, instead of hiding, a claim check that fails locally", async () => {
    const a = await device();
    await a.openMatch(matchId);
    await a.manager.claimMatch(matchId);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      // The tracked list can't be read.
      vi.spyOn(a.manager.tracked, "get").mockRejectedValueOnce(new Error("storage unavailable"));
      a.platform.foreground();
      await waitFor(() => warn.mock.calls.some(([message]) => String(message).includes("checking the claims failed")), {
        message: "failed check logged",
      });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("keeps the previous device's unsent changes on that device after a takeover", async () => {
    const a = await device({ deviceId: "device-a", userName: "Alex" });
    await a.openMatch(matchId);
    await a.manager.claimMatch(matchId);
    // Device B takes the match over and scores a set. It is played on the server directly: RxDB's free
    // edition caps the open collections of a process at 13, so a second full device database cannot exist.
    const setA = await takenOverDuringUpload(a, async () => {
      const set = await a.startSet(matchId);
      await a.recordPoint(matchId, set.id, 1);
      return set;
    });
    const setB = server.seed("sets", aSet(matchId, { set_number: 2 }));

    expect(await a.pending.count({ matchId, statuses: ["rejected"] })).toBe(0);
    expect(await a.pending.count({ matchId, statuses: ["pending"] })).toBeGreaterThan(0);
    expect((await a.manager.tracked.entry(matchId))?.lostTo).toMatchObject({ deviceId: "device-b", name: "Sam" });
    expect(server.row("sets", setA.id)).toBeUndefined();
    expect(server.row("sets", setB.id)).toBeDefined();
  });

  it("asks the server who holds the match a few times at most for a burst of refused rows", async () => {
    const a = await device();
    await a.openMatch(matchId);
    await a.manager.claimMatch(matchId);
    const set = await a.startSet(matchId);
    await a.settle(matchId);
    const holderRequests = () => server.log.filter((entry) => entry.table === "rpc:get_match_scorer").length;
    const before = holderRequests();
    await takenOverDuringUpload(a, async () => {
      for (let n = 1; n <= 8; n++) await a.recordPoint(matchId, set.id, n);
      await a.db.events.insert(anEvent(matchId, set.id) as any);
    });
    await sleep(200);
    // Once for the refusal, once to read both scores.
    expect(holderRequests() - before).toBeLessThanOrEqual(4);
  });

  it("does not keep tracking a match whose claim the server refuses", async () => {
    const a = await device();
    const unknownMatchId = "20000000-0000-4000-8000-0000000000ee"; // not on the server for this user: P0002
    await expect(a.manager.claimMatch(unknownMatchId)).rejects.toMatchObject({ code: "P0002" });
    expect(await a.manager.tracked.entry(unknownMatchId)).toBeNull();
    // A match tracked before the refusal stays tracked.
    await a.openMatch(matchId);
    server.hardDelete("matches", matchId);
    await expect(a.manager.claimMatch(matchId)).rejects.toMatchObject({ code: "P0002" });
    expect(await a.manager.tracked.entry(matchId)).not.toBeNull();
  });

  it("notices a takeover when the app comes back to the foreground", async () => {
    const a = await device();
    await a.openMatch(matchId);
    await a.manager.claimMatch(matchId);
    server.setScorer(matchId, { deviceId: "device-b", name: "Sam" });
    a.platform.foreground();
    await waitFor(async () => (await a.manager.tracked.entry(matchId))?.claim === "lost", { message: "takeover noticed" });
    await waitFor(() => !a.manager.isTracking(matchId), { message: "replication stopped" });
  });

  it("replicates the match again after taking scoring back", async () => {
    const a = await device();
    await a.openMatch(matchId);
    await a.manager.claimMatch(matchId);
    server.setScorer(matchId, { deviceId: "device-b", name: "Sam" });
    a.platform.foreground();
    await waitFor(() => !a.manager.isTracking(matchId), { message: "replication stopped after the takeover" });
    expect(await a.manager.takeScoring(matchId)).toBe("reload");
    expect((await a.manager.tracked.entry(matchId))?.claim).toBe("held");
    await waitFor(() => a.manager.isTracking(matchId), { message: "replication restarted" });
    const set = await a.startSet(matchId);
    await a.settle(matchId);
    expect(server.row("sets", set.id)).toBeDefined();
  });

  it("does not give the match up when the server says this device holds it", async () => {
    const a = await device({ deviceId: "device-a" });
    await a.openMatch(matchId);
    await a.manager.claimMatch(matchId);
    server.hang("sets", (query) => query.op !== "select");
    const set = await a.startSet(matchId);
    // Refused at a moment when another device had scoring, given back since.
    server.setScorer(matchId, { deviceId: "device-b" });
    server.hang("rpc:get_match_scorer");
    server.releaseHung();
    server.setScorer(matchId, { deviceId: "device-a" });
    await a.settle(matchId);
    expect(server.row("sets", set.id)).toBeDefined();
    expect((await a.manager.tracked.entry(matchId))?.claim).toBe("held");
  });

  it("keeps a lost claim lost when asked to score offline (taking back needs the server)", async () => {
    const a = await device();
    await a.openMatch(matchId);
    await a.manager.claimMatch(matchId);
    server.setScorer(matchId, { deviceId: "device-b", name: "Sam" });
    a.platform.foreground();
    await waitFor(async () => (await a.manager.tracked.entry(matchId))?.claim === "lost", { message: "takeover noticed" });
    a.goOffline();
    await expect(a.manager.takeScoring(matchId)).rejects.toThrow();
    await a.manager.claimMatchOffline(matchId);
    expect((await a.manager.tracked.entry(matchId))?.claim).toBe("lost");
    expect(a.manager.isTracking(matchId)).toBe(false);
  });

  it("finishes a take-back whose read failed after the forced claim, on the next resume", async () => {
    const a = await device();
    await a.openMatch(matchId);
    await a.manager.claimMatch(matchId);
    const set = await a.startSet(matchId);
    await a.settle(matchId);
    server.setScorer(matchId, { deviceId: "device-b", name: "Sam" });
    server.seed("score_points", aScorePoint(matchId, set.id, 1));
    a.platform.foreground();
    await waitFor(() => !a.manager.isTracking(matchId), { message: "replication stopped after the takeover" });

    // The forced claim goes through, reading the server's rows doesn't.
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    server.failNextOn("sets", "network");
    expect(await a.manager.takeScoring(matchId)).toBe("refresh-failed");
    vi.restoreAllMocks();
    expect(server.row("matches", matchId)!.scorer_device_id).toBe("device-a");
    expect((await a.manager.tracked.entry(matchId))?.claim).toBe("settling");

    a.platform.foreground();
    await waitFor(async () => (await a.manager.tracked.entry(matchId))?.claim === "held", { message: "take-back finished" });
    await waitFor(() => a.manager.isTracking(matchId), { message: "replication restarted" });
    await a.settle(matchId);
    await expectServerEqualsDevice(a, matchId);
  });

  it("goes on from the server's score, once the person kept it over this device's unsent rows", async () => {
    const a = await device({ deviceId: "device-a", userName: "Alex" });
    await a.openMatch(matchId);
    await a.manager.claimMatch(matchId);
    const set1 = await a.startSet(matchId);
    await a.settle(matchId);

    // Refused: a point in the uploaded set (the set row changes too) and a new set with a point.
    const { refused1, set2, refused2 } = await takenOverDuringUpload(a, async () => {
      const refused1 = await a.recordPoint(matchId, set1.id, 1);
      const set2 = await a.startSet(matchId, { set_number: 2 });
      return { refused1, set2, refused2: await a.recordPoint(matchId, set2.id, 1) };
    });
    const neverUploaded = [
      ["player_stats", refused1.stat.id],
      ["score_points", refused1.point.id],
      ["sets", set2.id],
      ["player_stats", refused2.stat.id],
      ["score_points", refused2.point.id],
    ] as const;
    const setB = server.seed("sets", { ...aSet(matchId, { set_number: 2 }), home_score: 4 });

    const logBefore = server.log.length;
    expect(await a.manager.takeScoring(matchId)).toBe("two-scores");
    const { seen } = (await a.manager.readBothScores(matchId))!;
    expect(await a.manager.keepScore(matchId, "server", seen)).toEqual({ kind: "kept" });
    expect(await a.manager.takeScoring(matchId)).toBe("reload");
    expect(a.manager.isTracking(matchId)).toBe(true);
    expect(await a.pending.count({ matchId })).toBe(0);
    expect(server.row("matches", matchId)!.scorer_device_id).toBe("device-a");

    await expectServerEqualsDevice(a, matchId);
    expect((await a.db.sets.findOne(set1.id).exec())?.home_score).toBe(0);
    expect(await a.db.sets.findOne(setB.id).exec()).not.toBeNull();
    for (const [table, id] of neverUploaded) {
      expect(server.row(table, id), `${table} ${id} not on the server`).toBeUndefined();
      expect(await (a.db[table] as any).findOne(id).exec(), `${table} ${id} removed locally`).toBeNull();
    }
    // Nothing of the score put aside was sent: no insert, no tombstone.
    const asideIds = new Set<string>(neverUploaded.map(([, id]) => id));
    const writesAfter = server.log
      .slice(logBefore)
      .filter((entry) => entry.op !== "select" && entry.op !== "rpc" && entry.ids.some((id) => asideIds.has(id)));
    expect(writesAfter).toEqual([]);

    // The claim stays held and a new point uploads.
    const next = await a.recordPoint(matchId, setB.id, 5);
    await a.settle(matchId);
    expect((await a.manager.tracked.entry(matchId))?.claim).toBe("held");
    expect(server.row("score_points", next.point.id)).toBeDefined();
    expect(server.row("sets", setB.id)!.home_score).toBe(5);
    await expectServerEqualsDevice(a, matchId);
  });
});
