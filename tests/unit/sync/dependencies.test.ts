import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LocalDatabase } from "@/lib/rxdb/collections";
import { createPushGate, createRowFollower, parentRefs, type ClaimCheck } from "@/lib/rxdb/sync/dependencies";
import type { PendingChanges } from "@/lib/rxdb/sync/pending-changes";
import { toDocState } from "@/lib/rxdb/sync/replication-meta";
import { createTestDb } from "../helpers/test-db";
import { aScorePoint, aSet } from "../helpers/fixtures";

const MATCH = "20000000-0000-4000-8000-000000000001";
const ok: ClaimCheck = async () => true;

describe("parentRefs", () => {
  it("lists the in-match parents of a point, not its stat (no foreign key there)", () => {
    expect(parentRefs("score_points", { match_id: "m", set_id: "s", player_stat_id: "p" })).toEqual([
      { table: "matches", docId: "m" },
      { table: "sets", docId: "s" },
    ]);
  });

  it("skips parents that are not set", () => {
    expect(parentRefs("events", { match_id: "m", set_id: null })).toEqual([{ table: "matches", docId: "m" }]);
  });
});

describe("push gate", () => {
  let db: LocalDatabase;
  let pending: PendingChanges;

  beforeEach(async () => {
    ({ db, pending } = await createTestDb());
  });
  afterEach(async () => {
    await db.remove();
  });

  it("sends a row whose parents are on the server", async () => {
    const gate = createPushGate({ table: "sets", matchId: MATCH, pending, claim: ok });
    expect(await gate.check(aSet(MATCH) as any)).toEqual({ kind: "send" });
  });

  it("does not wait for a parent whose pending change is only an update", async () => {
    const set = aSet(MATCH);
    await db.sets.insert(set as any);
    await pending.onSent("sets", (await db.sets.findOne(set.id).exec())!.toJSON() as any);
    await db.sets.findOne(set.id).update({ $set: { home_score: 1 } });
    const gate = createPushGate({ table: "score_points", matchId: MATCH, pending, claim: ok, waitMs: 50 });
    expect(await gate.check(aScorePoint(MATCH, set.id, 1) as any)).toEqual({ kind: "send" });
  });

  it("waits for a parent insert that uploads in the meantime", async () => {
    const set = aSet(MATCH);
    await db.sets.insert(set as any);
    const gate = createPushGate({ table: "score_points", matchId: MATCH, pending, claim: ok, waitMs: 2000 });
    const sent = (await db.sets.findOne(set.id).exec())!.toJSON(true) as any;
    setTimeout(() => void pending.onSent("sets", toDocState(sent)), 50);
    expect(await gate.check(aScorePoint(MATCH, set.id, 1) as any)).toEqual({ kind: "send" });
  });

  it("asks again whether the match's rows may go once the parents are uploaded", async () => {
    const set = aSet(MATCH);
    await db.sets.insert(set as any);
    const sent = (await db.sets.findOne(set.id).exec())!.toJSON(true) as any;
    let mayGo = true;
    const gate = createPushGate({ table: "score_points", matchId: MATCH, pending, claim: async () => mayGo, waitMs: 2000 });
    setTimeout(() => {
      // Another device took scoring while the parent was on its way.
      mayGo = false;
      void pending.onSent("sets", toDocState(sent));
    }, 50);
    expect(await gate.check(aScorePoint(MATCH, set.id, 1) as any)).toEqual({ kind: "wait", reason: "claim" });
  });

  it("asks for a retry while the parent insert is still pending", async () => {
    const set = aSet(MATCH);
    await db.sets.insert(set as any);
    const gate = createPushGate({ table: "score_points", matchId: MATCH, pending, claim: ok, waitMs: 50 });
    expect(await gate.check(aScorePoint(MATCH, set.id, 1) as any)).toEqual({ kind: "wait", reason: "parents" });
  });

  it("rejects a row whose parent was rejected before reaching the server", async () => {
    const set = aSet(MATCH);
    await db.sets.insert(set as any);
    await pending.reject("sets", set, { kind: "permanent", code: "rls" }, { neverUploaded: true });
    const gate = createPushGate({ table: "score_points", matchId: MATCH, pending, claim: ok });
    expect(await gate.check(aScorePoint(MATCH, set.id, 1) as any)).toEqual({
      kind: "reject",
      error: { kind: "permanent", code: "parent_rejected", params: { table: "sets" } },
    });
  });

  it("waits, whatever the row, until this device may send the match", async () => {
    const gate = createPushGate({ table: "sets", matchId: MATCH, pending, claim: async () => false });
    expect(await gate.check(aSet(MATCH) as any)).toEqual({ kind: "wait", reason: "claim" });
  });
});

describe("a row that was allowed to leave, just before it does", () => {
  let db: LocalDatabase;
  let pending: PendingChanges;
  let isStopped: boolean;
  let holds: boolean;
  let asked: number;
  const point = aScorePoint(MATCH, "set", 1);
  const doc = { ...point, _deleted: false } as any;
  const follow = () => createRowFollower({
      table: "score_points",
      matchId: MATCH,
      collection: db.score_points as any,
      pending,
      claim: async () => {
        asked += 1;
        return true;
      },
      stillHolds: async () => holds,
      isStopped: () => isStopped,
    })([doc]);
  const forget = () => pending.collection.find().remove();

  beforeEach(async () => {
    ({ db, pending } = await createTestDb());
    isStopped = false;
    holds = true;
    asked = 0;
    await db.score_points.insert(point as any);
    Object.assign(doc, (await db.score_points.findOne(point.id).exec())!.toJSON());
  });
  afterEach(async () => {
    await db.remove();
  });

  it("goes while it is unsent, also when a later version was recorded", async () => {
    const stillGoes = await follow();
    expect(await stillGoes(doc)).toBe("send");
    await db.score_points.findOne(point.id).update({ $set: { home_score: 9 } });
    expect(await stillGoes(doc)).toBe("send");
  });

  it("has the gate asked again, once, when its answer doesn't hold any more", async () => {
    const stillGoes = await follow();
    holds = false;
    expect(await stillGoes(doc)).toBe("wait");
    expect(asked).toBe(1);
    await forget();
    expect(await (await follow())(doc), "a copy too").toBe("wait");
  });

  it("is a copy of the server's without an entry, when it is what is stored here", async () => {
    await forget();
    expect(await (await follow())(doc)).toBe("copy");
  });

  it("waits once the match's replications were stopped", async () => {
    const stillGoes = await follow();
    isStopped = true;
    expect(await stillGoes(doc)).toBe("wait");
  });

  it("waits while it is being given up: its entry is gone, the row not yet", async () => {
    const stillGoes = await follow();
    await forget();
    expect(await stillGoes(doc)).toBe("wait");
  });

  it("is given up once another version is here without an entry, before the batch began or since", async () => {
    const stillGoes = await follow();
    await db.score_points.findOne(point.id).remove();
    await forget();
    expect(await stillGoes(doc)).toBe("given-up");
    expect(await (await follow())(doc)).toBe("given-up");
  });
});
