import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { filter, firstValueFrom } from "rxjs";
import type { LocalDatabase } from "@/lib/rxdb/collections";
import { TrackedMatches } from "@/lib/rxdb/sync/tracked-matches";
import { createTestDb } from "../helpers/test-db";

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

  it("says who scored the other score until one is kept", async () => {
    const holder = { deviceId: "device-b", userId: null, name: "Sam", deviceLabel: "iPad", claimedAt: null, lastActivityAt: null };
    await tracked.track("m1", "user-1");
    await tracked.setClaim("m1", "two-scores", holder);
    await tracked.recordedWithoutServer("m1", [null, "held"]);
    expect(await tracked.entry("m1")).toMatchObject({ claim: "two-scores", lostTo: { name: "Sam" } });
    await tracked.setClaim("m1", "held");
    expect((await tracked.entry("m1"))?.lostTo).toBeNull();
  });

  it("writes nothing, so wakes nobody, when nothing changes", async () => {
    await tracked.track("m1", "user-1");
    await tracked.setClaim("m1", "held");
    let writes = -1;
    const watching = tracked.get$().subscribe(() => (writes += 1));
    await tracked.setClaim("m1", "held");
    await tracked.remove("m2");
    await new Promise((resolve) => setTimeout(resolve, 20));
    watching.unsubscribe();
    expect(writes).toBe(0);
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
