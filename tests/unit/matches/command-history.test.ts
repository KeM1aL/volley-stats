import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandHistory, type Command, type MatchState, type RecordWrite } from "@/lib/commands/command";

function aState(home: number): MatchState {
  return {
    match: null,
    currentSet: null,
    setPoints: [],
    points: [],
    sets: [],
    setStats: [],
    stats: [],
    setEvents: [],
    events: [],
    score: { home, away: 0 },
  };
}

function aCommand(before: MatchState, after: MatchState) {
  return {
    execute: vi.fn<Command["execute"]>().mockResolvedValue(after),
    undo: vi.fn<Command["undo"]>().mockResolvedValue(before),
  };
}

/** What the page passes: SyncManager.record, which let every write of these tests through. */
const record: RecordWrite = (_displayed, write) => write();

describe("undo history of a live match", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("has nothing to undo at first", async () => {
    const history = new CommandHistory();
    const displayed = aState(0);
    expect(history.canUndo(displayed)).toBe(false);
    await expect(history.undo(displayed, record)).rejects.toThrow("noUndo");
  });

  it("undoes the actions one by one while the screen shows the state they produced", async () => {
    const history = new CommandHistory();
    const loaded = aState(0);
    const first = await history.executeCommand(aCommand(loaded, aState(1)), loaded, record);
    const second = await history.executeCommand(aCommand(first, aState(2)), first, record);
    expect(history.canUndo(second)).toBe(true);

    const afterOneUndo = await history.undo(second, record);
    expect(afterOneUndo).toBe(first);
    expect(history.canUndo(afterOneUndo)).toBe(true);

    const afterTwoUndos = await history.undo(afterOneUndo, record);
    expect(afterTwoUndos).toBe(loaded);
    expect(history.canUndo(afterTwoUndos)).toBe(false);
  });

  it("can't undo an action once the match was loaded again", async () => {
    const history = new CommandHistory();
    const loaded = aState(0);
    const command = aCommand(loaded, aState(1));
    await history.executeCommand(command, loaded, record);

    const reloaded = aState(1);
    expect(history.canUndo(reloaded)).toBe(false);
    await expect(history.undo(reloaded, record)).rejects.toThrow("noUndo");
    expect(command.undo).not.toHaveBeenCalled();
  });

  it("only undoes what was recorded since the match was loaded again", async () => {
    const history = new CommandHistory();
    const loaded = aState(0);
    const beforeReload = aCommand(loaded, aState(1));
    await history.executeCommand(beforeReload, loaded, record);

    const reloaded = aState(5);
    const scored = await history.executeCommand(aCommand(reloaded, aState(6)), reloaded, record);
    const undone = await history.undo(scored, record);

    expect(undone).toBe(reloaded);
    expect(history.canUndo(undone)).toBe(false);
    expect(beforeReload.undo).not.toHaveBeenCalled();
  });

  it("keeps an action whose undo failed for another try", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const history = new CommandHistory();
    const loaded = aState(0);
    const command = aCommand(loaded, aState(1));
    command.undo.mockRejectedValueOnce(new Error("storage closed"));
    const scored = await history.executeCommand(command, loaded, record);

    await expect(history.undo(scored, record)).rejects.toThrow("storage closed");
    expect(history.canUndo(scored)).toBe(true);
    expect(await history.undo(scored, record)).toBe(loaded);
  });

  it("redoes an undone action, unless the match was loaded again", async () => {
    const history = new CommandHistory();
    const loaded = aState(0);
    const scored = await history.executeCommand(aCommand(loaded, aState(1)), loaded, record);
    const undone = await history.undo(scored, record);

    const reloaded = aState(0);
    expect(history.canRedo(reloaded)).toBe(false);
    await expect(history.redo(reloaded, record)).rejects.toThrow("noRedo");

    expect(await history.redo(undone, record)).toBe(scored);
    expect(history.canUndo(scored)).toBe(true);
  });

  it("is busy while an action or its undo is being written, even when it fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const history = new CommandHistory();
    const loaded = aState(0);
    const command = aCommand(loaded, aState(1));
    expect(history.isBusy()).toBe(false);

    const recording = history.executeCommand(command, loaded, record);
    expect(history.isBusy()).toBe(true);
    const scored = await recording;
    expect(history.isBusy()).toBe(false);

    command.undo.mockRejectedValueOnce(new Error("storage closed"));
    const undoing = history.undo(scored, record);
    expect(history.isBusy()).toBe(true);
    await expect(undoing).rejects.toThrow("storage closed");
    expect(history.isBusy()).toBe(false);
  });

  it("hands the state on screen with each write, and changes nothing when the write is refused", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const history = new CommandHistory();
    const loaded = aState(0);
    const command = aCommand(loaded, aState(1));
    const refuse = vi.fn(() => Promise.reject(new Error("refused"))) as unknown as RecordWrite;

    await expect(history.executeCommand(command, loaded, refuse)).rejects.toThrow("refused");
    expect(refuse).toHaveBeenLastCalledWith(loaded, expect.any(Function));
    expect(command.execute).not.toHaveBeenCalled();
    expect(history.canUndo(loaded)).toBe(false);

    const scored = await history.executeCommand(command, loaded, record);
    await expect(history.undo(scored, refuse)).rejects.toThrow("refused");
    expect(refuse).toHaveBeenLastCalledWith(scored, expect.any(Function));
    expect(command.undo).not.toHaveBeenCalled();
    expect(history.canUndo(scored)).toBe(true);
  });

  it("is busy while the write waits to be let through (a second tap starts nothing)", async () => {
    const history = new CommandHistory();
    const loaded = aState(0);
    let letThrough!: () => void;
    const waiting: RecordWrite = async (_displayed, write) => {
      await new Promise<void>((resolve) => (letThrough = resolve));
      return write();
    };
    const recording = history.executeCommand(aCommand(loaded, aState(1)), loaded, waiting);
    expect(history.isBusy()).toBe(true);
    letThrough();
    await recording;
    expect(history.isBusy()).toBe(false);
  });
});
