import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createEventApi } from "@/lib/api/events";
import { readLiveRows, withSetChange } from "@/lib/matches/live-rows";
import type { Set } from "@/lib/types";
import { aScorePoint, aSet, anEvent, seedServerMatch } from "../helpers/fixtures";
import { createFakeServer } from "../helpers/server";

// Makes a client when it is loaded, which needs the project's address and key.
vi.mock("@/lib/supabase/client", () => ({ supabase: null, createClient: () => null }));

const ROOT = path.resolve(__dirname, "../../..");

/** The source files of the screens and of what they read with. The sync reads removed rows on purpose. */
function sources(directory: string): string[] {
  return fs.readdirSync(path.join(ROOT, directory), { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return file === path.join("lib", "rxdb") ? [] : sources(file);
    return /\.tsx?$/.test(entry.name) ? [file] : [];
  });
}

describe("rows removed from a match", () => {
  it("are not read with the others", async () => {
    const server = createFakeServer();
    const matchId = seedServerMatch(server);
    // The record that was replaced, then the one that is kept.
    const removed = server.seed("sets", aSet(matchId, { set_number: 1, home_score: 25 }));
    server.seed("score_points", aScorePoint(matchId, removed.id, 1));
    server.editAsWebsite("sets", removed.id, { _deleted: true });
    for (const point of server.rows("score_points")) server.editAsWebsite("score_points", point.id, { _deleted: true });
    const second = server.seed("sets", aSet(matchId, { set_number: 2 }));
    const first = server.seed("sets", aSet(matchId, { set_number: 1 }));
    const point = server.seed("score_points", aScorePoint(matchId, first.id, 1));
    const client = server.client();
    expect((await readLiveRows(client, "sets", matchId, "set_number")).map((set) => set.id)).toEqual([first.id, second.id]);
    expect((await readLiveRows(client, "score_points", matchId)).map((row) => row.id)).toEqual([point.id]);
  });

  it("are not among the events of a match", async () => {
    const server = createFakeServer();
    const matchId = seedServerMatch(server);
    const kept = server.seed("events", anEvent(matchId, null));
    const removed = server.seed("events", anEvent(matchId, null));
    server.editAsWebsite("events", removed.id, { _deleted: true });
    expect((await createEventApi(server.client()).getAll()).map((event) => event.id)).toEqual([kept.id]);
  });

  it("are left out by every screen that reads them from the server", () => {
    const reads: string[] = [];
    const unfiltered: string[] = [];
    for (const file of ["app", "components", "hooks", "lib"].flatMap(sources)) {
      const source = fs.readFileSync(path.join(ROOT, file), "utf8");
      for (const read of source.matchAll(/\.from\(\s*"(?:sets|player_stats|score_points|events)"\s*\)\s*\.select\([\s\S]{0,250}/g)) {
        // Up to the next request of the file.
        const [request] = read[0].slice(1).split(".from(");
        reads.push(file);
        if (!request.includes('.eq("_deleted", false)')) unfiltered.push(`${file}: ${request.slice(0, 80)}`);
      }
    }
    expect(reads.length).toBeGreaterThan(0);
    expect(unfiltered).toEqual([]);
  });
});

describe("a set that changes while the score is on screen", () => {
  const set = (overrides: Record<string, unknown>) => aSet("match", overrides) as unknown as Set;

  it("takes its place, and goes away when it is removed", () => {
    const one = set({ set_number: 1 });
    const two = set({ set_number: 2 });
    const scored = { ...one, home_score: 3 };
    expect(withSetChange([one, two], scored)).toEqual([scored, two]);
    expect(withSetChange([two], one)).toEqual([one, two]);
    expect(withSetChange([one, two], { ...two, _deleted: true })).toEqual([one]);
  });

  it("stays beside the one of the record that was replaced only until that one is removed", () => {
    const theirs = set({ set_number: 1, home_score: 3 });
    const kept = set({ set_number: 1, home_score: 5 });
    expect(withSetChange(withSetChange([theirs], { ...theirs, _deleted: true }), kept)).toEqual([kept]);
  });

  it("changes nothing when the message says nothing about a set", () => {
    const one = set({});
    expect(withSetChange([one], {})).toEqual([one]);
  });
});
