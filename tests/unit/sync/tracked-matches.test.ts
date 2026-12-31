import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { filter, firstValueFrom } from "rxjs";
import type { LocalDatabase } from "@/lib/rxdb/collections";
import { mayTakeOverByItself, TrackedMatches } from "@/lib/rxdb/sync/tracked-matches";
import { createTestDb } from "../helpers/test-db";

const REPLACING = { claimedAt: "2026-12-01T10:00:00.000Z", over: { won: false, rallies: 3 } };

describe("tracked matches", () => {
  let db: LocalDatabase;
  let tracked: TrackedMatches;

  beforeEach(async () => {
    ({ db } = await createTestDb());
    tracked = new TrackedMatches(db);
  });
  afterEach(async () => {
    await db.remove();
  });

  it("tracks a match for a user", async () => {
    await tracked.track("m1", "user-1", "2026-10-07T10:00:00.000Z");
    expect(await tracked.entry("m1")).toEqual({ userId: "user-1", claim: null, lastOpenedAt: "2026-10-07T10:00:00.000Z", lostTo: null });
  });

  it("keeps the claim when the same user opens the match again", async () => {
    await tracked.track("m1", "user-1");
    await tracked.setClaim("m1", "held");
    await tracked.track("m1", "user-1", "2026-10-08T10:00:00.000Z");
    expect(await tracked.entry("m1")).toMatchObject({ claim: "held", lastOpenedAt: "2026-10-08T10:00:00.000Z" });
  });

  it("resets the claim when another user opens the match", async () => {
    await tracked.track("m1", "user-1");
    await tracked.setClaim("m1", "held");
    await tracked.track("m1", "user-2");
    expect(await tracked.entry("m1")).toMatchObject({ userId: "user-2", claim: null });
  });

  it("lets a device take scoring by itself three times over one record, and again over one that goes further", async () => {
    const record = { won: false, rallies: 10 };
    const may = async (over: { won: boolean; rallies: number }, from = "later") =>
      mayTakeOverByItself((await tracked.entry("m1"))!, over, from);
    await tracked.track("m1", "user-1");
    for (let times = 0; times < 3; times++) {
      expect(await may(record)).toBe(true);
      await tracked.takingOver("m1", record, `claim ${times}`);
      // The same claim is still there: the request never got through, and is the same one sent again.
      expect(await may(record, `claim ${times}`)).toBe(true);
      await tracked.takingOver("m1", record, `claim ${times}`);
      expect((await tracked.entry("m1"))?.tookOver?.times).toBe(times + 1);
    }
    // Holding scoring, or losing it, doesn't start the count again; nor does a lesser record.
    await tracked.setClaim("m1", "held");
    await tracked.setClaim("m1", "lost");
    expect(await may(record)).toBe(false);
    expect(await may({ won: false, rallies: 9 })).toBe(false);
    expect(await may({ won: false, rallies: 11 })).toBe(true);
    expect(await may({ won: true, rallies: 5 })).toBe(true);
  });

  it("no longer says that a record replaces another one once the claim changes", async () => {
    await tracked.track("m1", "user-1");
    await tracked.replaceRecord("m1", REPLACING);
    expect(await tracked.entry("m1")).toMatchObject({ claim: "pending-force", replacing: REPLACING });
    await tracked.setClaim("m1", "held");
    expect(await tracked.entry("m1")).not.toHaveProperty("replacing");
  });

  it("says that another record replaced this one until scoring is held again", async () => {
    await tracked.track("m1", "user-1");
    await tracked.setClaim("m1", "held");
    await tracked.recordReplaced("m1");
    await tracked.recordedWithoutServer("m1");
    // Settled in several steps, after the pull saw the points go.
    await tracked.setClaim("m1", "settling");
    await tracked.setClaim("m1", "lost");
    expect(await tracked.entry("m1")).toMatchObject({ claim: "lost", replaced: true });
    await tracked.setClaim("m1", "held");
    expect(await tracked.entry("m1")).not.toHaveProperty("replaced");
    await tracked.recordReplaced("m1", (entry) => entry.claim === "lost");
    expect(await tracked.entry("m1"), "an answer that comes after scoring was taken back").not.toHaveProperty("replaced");
  });

  it("says who else scores a match left to the person, until that is settled", async () => {
    const holder = { deviceId: "device-b", userId: null, name: "Sam", deviceLabel: "iPad", claimedAt: null, lastActivityAt: null };
    await tracked.track("m1", "user-1");
    await tracked.leftToPerson("m1", holder);
    expect((await tracked.entry("m1"))?.lostTo).toBeNull();
    await tracked.setClaim("m1", "pending-force");
    await tracked.leftToPerson("m1", holder);
    expect(await tracked.entry("m1")).toMatchObject({ claim: "pending-force", lostTo: { name: "Sam" } });
    await tracked.replaceRecord("m1", REPLACING);
    expect((await tracked.entry("m1"))?.lostTo).toBeNull();
  });

  it("removes a match only if what the caller saw of it still holds", async () => {
    await tracked.track("m1", "user-1", "2020-01-01T00:00:00.000Z");
    const isOld = (entry: { lastOpenedAt: string }) => entry.lastOpenedAt < "2021";
    await tracked.track("m1", "user-1");
    await tracked.remove("m1", isOld);
    expect(await tracked.entry("m1")).not.toBeNull();
    await tracked.track("m1", "user-1", "2020-01-01T00:00:00.000Z");
    await tracked.remove("m1", isOld);
    expect(await tracked.entry("m1")).toBeNull();
  });

  it("removes a match", async () => {
    await tracked.track("m1", "user-1");
    await tracked.remove("m1");
    expect(await tracked.entry("m1")).toBeNull();
  });

  it("emits changes", async () => {
    const next = firstValueFrom(tracked.get$().pipe(filter((map) => !!map.m2)));
    await tracked.track("m2", "user-1");
    expect((await next).m2.userId).toBe("user-1");
  });

  describe("a stored document without matches", () => {
    beforeEach(async () => {
      await db.insertLocal("tracked-matches", {});
    });

    it("reads as an empty list", async () => {
      expect(await tracked.get()).toEqual({});
      expect(await tracked.entry("m1")).toBeNull();
      expect(await firstValueFrom(tracked.get$())).toEqual({});
    });

    it("accepts changes", async () => {
      await tracked.track("m1", "user-1", "2026-10-07T10:00:00.000Z");
      expect(await tracked.get()).toEqual({
        m1: { userId: "user-1", claim: null, lastOpenedAt: "2026-10-07T10:00:00.000Z", lostTo: null },
      });
      await tracked.remove("m1");
      expect(await tracked.get()).toEqual({});
    });
  });

  it("serializes concurrent changes", async () => {
    await Promise.all(["a", "b", "c", "d", "e"].map((id) => tracked.track(id, "user-1")));
    expect(Object.keys(await tracked.get()).sort()).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("keeps both entries when two tabs create the list at the same time", async () => {
    const tabA = new TrackedMatches(db);
    const tabB = new TrackedMatches(db);
    await Promise.all([tabA.track("m1", "user-1"), tabB.track("m2", "user-1")]);
    expect(Object.keys(await tracked.get()).sort()).toEqual(["m1", "m2"]);
  });
});
