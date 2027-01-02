import { Match, Set, PlayerStat, Substitution, ScorePoint, Event } from "@/lib/types";
import { Score } from "../enums";

export interface Command {
  execute(): Promise<MatchState>;
  undo(): Promise<MatchState>;
}

export interface MatchState {
  match: Match | null;
  currentSet: Set | null;
  setPoints: ScorePoint[];
  points: ScorePoint[];
  sets: Set[];
  setStats: PlayerStat[];
  stats: PlayerStat[];
  setEvents: Event[];
  events: Event[];
  score: Score;
}

/**
 * Runs a write computed from the state on screen, or refuses it: SyncManager.record, which checks that this device may
 * score the match and that the screen isn't behind what the device stores.
 */
export type RecordWrite = <T>(displayed: MatchState, write: () => Promise<T>) => Promise<T>;

/**
 * The actions of this page session that can be undone. A command restores the whole match state from
 * before it, so the history only applies to the state its last operation returned: once the screen shows
 * another one (match loaded again, scoring taken over or taken back from another device), undoing an
 * older command would write a stale score over the match. Its operations take the state on screen.
 */
export class CommandHistory {
  private undoStack: Command[] = [];
  private redoStack: Command[] = [];
  private maxSize: number = 50;
  private lastState: MatchState | null = null;
  private busy = false;

  async executeCommand(command: Command, displayed: MatchState, record: RecordWrite): Promise<MatchState> {
    if (displayed !== this.lastState) this.clear();

    this.busy = true;
    try {
      const state = await record(displayed, () => command.execute());
      this.undoStack.push(command);
      this.redoStack = []; // Clear redo stack after new command
      this.lastState = state;

      // Maintain max size
      if (this.undoStack.length > this.maxSize) {
        this.undoStack.shift();
      }
      return state;
    } catch (error) {
      console.error('Command execution failed:', error);
      throw error;
    } finally {
      this.busy = false;
    }
  }

  async undo(displayed: MatchState, record: RecordWrite): Promise<MatchState> {
    const command = this.canUndo(displayed) ? this.undoStack.pop() : undefined;
    // Error identifier maps to translation key: errors.commands.noUndo
    if (!command) throw new Error("noUndo");

    this.busy = true;
    try {
      const state = await record(displayed, () => command.undo());
      this.redoStack.push(command);
      this.lastState = state;
      return state;
    } catch (error) {
      console.error('Undo operation failed:', error);
      this.undoStack.push(command); // Restore command to stack
      throw error;
    } finally {
      this.busy = false;
    }
  }

  async redo(displayed: MatchState, record: RecordWrite): Promise<MatchState> {
    const command = this.canRedo(displayed) ? this.redoStack.pop() : undefined;
    // Error identifier maps to translation key: errors.commands.noRedo
    if (!command) throw new Error("noRedo");

    this.busy = true;
    try {
      const state = await record(displayed, () => command.execute());

      this.undoStack.push(command);
      this.lastState = state;
      return state;
    } catch (error) {
      console.error('Redo operation failed:', error);
      this.redoStack.push(command); // Restore command to stack
      throw error;
    } finally {
      this.busy = false;
    }
  }

  /**
   * An action or an undo is being written: the screen still shows the state from before it, so nothing
   * else may start (a command built from that state would overlap the running writes).
   */
  isBusy(): boolean {
    return this.busy;
  }

  canUndo(displayed: MatchState): boolean {
    return this.undoStack.length > 0 && displayed === this.lastState;
  }

  canRedo(displayed: MatchState): boolean {
    return this.redoStack.length > 0 && displayed === this.lastState;
  }

  private clear(): void {
    this.undoStack = [];
    this.redoStack = [];
  }
}
