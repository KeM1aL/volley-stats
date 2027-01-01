import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { keepsLocalData, signOutWarning } from "@/components/sync/what-waits";
import { deriveSyncStatus } from "@/lib/rxdb/sync/status";
import type { ClaimState, TrackedMatch } from "@/lib/rxdb/sync/tracked-matches";

const tracked = (userId: string, claim: ClaimState | null): Record<string, TrackedMatch> => ({
  m1: { userId, claim, lastOpenedAt: "2026-10-07T10:00:00.000Z", lostTo: null },
});
const entry = (status: string) => ({ id: "sets:s1", match_id: "m1", table_name: "sets", status, error_code: null, error_params: null });
const status = (entries: string[], matches: Record<string, TrackedMatch>) =>
  deriveSyncStatus({ entries: entries.map(entry) as any, tracked: matches, setAside: [], userId: "u1", online: true });

/** What signing out and clearing the local data look at before they go on. */
describe("what waits on this device", () => {
  it("a score to choose: signing out says so, and the local data stays, even with nothing unsent", () => {
    const waiting = status([], tracked("u1", "two-scores"));
    expect(signOutWarning(waiting)).toEqual({ unsent: 0, toChoose: true });
    expect(keepsLocalData(waiting)).toBe(true);
  });

  it("another account's score: the local data stays, and signing out has nothing to say about it", () => {
    const waiting = status(["pending"], tracked("u2", "two-scores"));
    expect(signOutWarning(waiting)).toBeNull();
    expect(keepsLocalData(waiting)).toBe(true);
  });

  it("unsent changes: signing out counts them, refused ones too", () => {
    expect(signOutWarning(status(["pending", "rejected"], tracked("u1", "held")))).toMatchObject({ toChoose: false });
    expect(signOutWarning(status(["pending"], tracked("u1", "held")))).toEqual({ unsent: 1, toChoose: false });
  });

  it("nothing: both go on; not known yet: the local data stays", () => {
    const nothing = status([], tracked("u1", "held"));
    expect(signOutWarning(nothing)).toBeNull();
    expect(keepsLocalData(nothing)).toBe(false);
    expect(keepsLocalData(null)).toBe(true);
  });

  // The two screens can't be rendered here: this only says they still ask.
  it("is what the two screens ask", () => {
    const read = (file: string) => fs.readFileSync(path.resolve(__dirname, "../../..", file), "utf8");
    expect(read("components/auth/sign-out-button.tsx")).toContain("const warning = signOutWarning(useSyncStatus());");
    expect(read("components/auth/sign-out-button.tsx")).toContain("if (warning) {");
    const settings = read("app/settings/page.tsx");
    expect(settings).toContain("const waits = keepsLocalData(syncStatus);");
    expect(settings.match(/ClearBlocked = .* \|\| waits;/g)).toHaveLength(2);
  });
});
