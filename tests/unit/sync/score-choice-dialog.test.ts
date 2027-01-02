import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScoreChoiceDialog } from "@/components/sync/score-choice-dialog";
import type { SyncManager } from "@/lib/rxdb/sync/manager";
import { browser, mount, shown } from "../helpers/mount";
import { holdsFor, waitFor } from "../helpers/wait";

vi.mock("@/components/ui/alert-dialog", async () => {
  const { stub } = await import("../helpers/mount");
  return Object.fromEntries(
    ["", "Content", "Description", "Header", "Title"].map((part) => [`AlertDialog${part}`, stub(`dialog${part}`)])
  );
});

describe("the choice between two scores, while they are read", () => {
  let answer: { resolve: (scores: null) => void; reject: (error: Error) => void };
  let mounted: Awaited<ReturnType<typeof mount>>;
  const onOver = vi.fn();
  const isOpen = () => shown.get("dialog")!.open as boolean;

  async function show(byItself: boolean) {
    const readBothScores = () => new Promise<null>((resolve, reject) => (answer = { resolve, reject }));
    const manager = { readBothScores, isSettling: async () => false } as unknown as SyncManager;
    mounted = await mount(createElement(ScoreChoiceDialog, { matchId: "m", manager, byItself, onLater: vi.fn(), onOver }));
    await waitFor(() => shown.has("dialog"));
  }
  beforeEach(() => {
    browser.navigator.onLine = true;
    onOver.mockClear();
  });
  afterEach(() => {
    mounted.unmount();
    shown.clear();
  });

  it("opened by itself, with nothing to choose after all: never shown", async () => {
    await show(true);
    await holdsFor(async () => !isOpen(), 100, "nothing on screen");
    answer.resolve(null);
    await waitFor(() => onOver.mock.calls.length === 1);
    expect(onOver).toHaveBeenCalledWith(null);
    expect(isOpen()).toBe(false);
  });

  it("opened by itself: shown once the answer is there, even when the server can't be read", async () => {
    await show(true);
    answer.reject(new Error("no answer"));
    await waitFor(isOpen);
  });

  it("opened by itself without a connection: shown, to say so", async () => {
    browser.navigator.onLine = false;
    await show(true);
    await waitFor(isOpen);
  });

  it("asked for by the person: shown at once", async () => {
    await show(false);
    expect(isOpen()).toBe(true);
  });
});
