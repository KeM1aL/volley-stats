import { describe, expect, it } from "vitest";
import type { PendingChange } from "@/lib/rxdb/sync/pending-changes";
import type { SetAsideEntry } from "@/lib/rxdb/sync/set-aside";
import { deriveSyncStatus, reasonKeys, type SyncStatusInput } from "@/lib/rxdb/sync/status";
import type { TrackedMatchMap } from "@/lib/rxdb/sync/tracked-matches";

let counter = 0;
const entry = (overrides: Partial<PendingChange> = {}): PendingChange => ({
  id: `sets:${++counter}`,
  table_name: "sets",
  doc_id: `doc-${counter}`,
  match_id: "m1",
  status: "pending",
  attempts: 0,
  error_code: null,
  error_params: null,
  never_uploaded: false,
  is_insert: true,
  doc_updated_at: "2026-10-07T10:00:00.000Z",
  created_at: "2026-10-07T10:00:00.000Z",
  updated_at: "2026-10-07T10:00:00.000Z",
  ...overrides,
});

const tracked: TrackedMatchMap = {
  m1: { userId: "u1", claim: "held", lastOpenedAt: "2026-10-07T10:00:00.000Z", lostTo: null },
  m2: { userId: "u2", claim: null, lastOpenedAt: "2026-10-07T10:00:00.000Z", lostTo: null },
};

const aScore = (user_id: string): SetAsideEntry => ({
  id: `score-${++counter}`,
  match_id: "m1",
  user_id,
  side: "here",
  at: "2026-10-07T12:00:00.000Z",
  summary: { sets: [], points: 0, statistics: 0, events: 0, lastActionAt: null },
});

const statusOf = (input: Partial<SyncStatusInput>) =>
  deriveSyncStatus({ entries: [], tracked, setAside: [], userId: "u1", online: true, ...input });

describe("deriveSyncStatus", () => {
  it("is saved when nothing is unsent", () => {
    expect(statusOf({})).toMatchObject({
      state: "saved",
      pendingCount: 0,
      matches: [],
    });
  });

  it("is uploading online and waiting offline while changes are pending", () => {
    const entries = [entry(), entry()];
    expect(statusOf({ entries, online: true })).toMatchObject({ state: "uploading", pendingCount: 2 });
    expect(statusOf({ entries, online: false })).toMatchObject({ state: "waiting", pendingCount: 2 });
  });

  it("is a problem when a change was rejected, and lists each reason once", () => {
    const rejected = { status: "rejected" as const, error_code: "rls" };
    const status = statusOf({ entries: [entry(rejected), entry(rejected), entry()] });
    expect(status).toMatchObject({ state: "problem", rejectedCount: 2, pendingCount: 1 });
    expect(status.matches[0].reasons).toEqual([{ code: "rls", params: {} }]);
  });

  // Older versions left such changes when another device took scoring, and said "all saved" and "not uploaded" at once.
  it("counts the superseded changes of an older version as unsent", () => {
    const superseded = entry({ status: "superseded", error_code: "scorer_mismatch" });
    expect(statusOf({ entries: [superseded] })).toMatchObject({ state: "uploading", pendingCount: 1, onlyHereCount: 1 });
    expect(statusOf({ entries: [{ ...superseded, match_id: "m2" }] })).toMatchObject({ state: "other-account", onlyHereCount: 1 });
  });

  it("asks for a choice before anything else, even when nothing is listed as unsent", () => {
    const twoScores: TrackedMatchMap = { ...tracked, m1: { ...tracked.m1, claim: "two-scores" } };
    const status = statusOf({ tracked: twoScores });
    expect(status).toMatchObject({ state: "choice", onlyHereCount: 1 });
    expect(status.matches).toMatchObject([{ matchId: "m1", choice: true }]);
    const rejected = entry({ match_id: "m3", status: "rejected" });
    expect(statusOf({ tracked: twoScores, entries: [entry(), rejected] })).toMatchObject({ state: "choice", onlyHereCount: 2 });
  });

  it("leaves the choice of another account to that account", () => {
    const twoScores: TrackedMatchMap = { ...tracked, m2: { ...tracked.m2, claim: "two-scores" } };
    const status = statusOf({ tracked: twoScores });
    expect(status).toMatchObject({ state: "other-account", onlyHereCount: 1 });
    expect(status.matches).toMatchObject([{ matchId: "m2", choice: false, otherAccount: true }]);
  });

  it("never says that all is saved while a score put aside is on this device only", () => {
    const mine = aScore("u1");
    const status = statusOf({ setAside: [mine, aScore("u2")] });
    expect(status).toMatchObject({ state: "set-aside", onlyHereCount: 2 });
    expect(status.setAside).toEqual([mine]);
    expect(statusOf({ setAside: [aScore("u2")] })).toMatchObject({ state: "set-aside", setAside: [] });
    expect(statusOf({ setAside: [mine], entries: [entry()] })).toMatchObject({ state: "uploading", onlyHereCount: 2 });
  });

  it("flags changes recorded by another account", () => {
    const status = statusOf({ entries: [entry({ match_id: "m2" })] });
    expect(status).toMatchObject({ state: "other-account", onlyHereCount: 1, pendingCount: 0 });
    expect(status.matches[0].otherAccount).toBe(true);
  });

  it("counts a signed-out device's changes as its own", () => {
    expect(statusOf({ entries: [entry({ match_id: "m2" })], userId: null })).toMatchObject({
      state: "uploading",
      pendingCount: 1,
    });
  });
});

describe("reasonKeys", () => {
  const has = (keys: string[]) => (key: string) => keys.includes(key);

  it("uses the reason's own message and table when both are translated", () => {
    expect(reasonKeys({ code: "reference_missing", params: { table: "sets" } }, has(["errors.reference_missing", "tables.sets"]))).toEqual({
      message: "errors.reference_missing",
      table: "tables.sets",
    });
  });

  it("falls back to the unknown table when the table has no translation", () => {
    expect(reasonKeys({ code: "parent_rejected", params: { table: "clubs" } }, has(["errors.parent_rejected", "tables.unknown"]))).toEqual({
      message: "errors.parent_rejected",
      table: "tables.unknown",
    });
    expect(reasonKeys({ code: "parent_rejected", params: {} }, has(["errors.parent_rejected"]))).toMatchObject({ table: "tables.unknown" });
  });

  it("falls back to the unknown error when the code has no translation", () => {
    expect(reasonKeys({ code: "something_new", params: {} }, has(["errors.unknown"]))).toMatchObject({ message: "errors.unknown" });
  });
});
