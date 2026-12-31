import type { MatchState } from "@/lib/commands/command";
import type { MatchFormat } from "@/lib/types";
import type { LocalDatabase } from "@/lib/rxdb/collections";
import { isInterruptedMatch } from "./interrupted";
import { readMatchAndSets, readMatchState } from "./local-match-state";

/**
 * Puts an interrupted match back in progress; its sets, points and scores are not touched. Returns the match as this
 * device has it now, which may be further than what the screen shows: another device may have resumed it since it was
 * opened. One that is not interrupted any more is returned as it is, without writing anything. Null, and nothing
 * written, when `mayWrite`, asked last, says no (the person left, or scoring was lost meanwhile), or when the match isn't on this device.
 * Not a command: undoing the first action after a resume must not close the match again.
 */
export async function resumeInterruptedMatch(
  db: LocalDatabase,
  matchId: string,
  mayWrite: () => boolean | Promise<boolean> = () => true
): Promise<MatchState | null> {
  const { match, sets } = await readMatchAndSets(db, matchId);
  const format = match && (await db.match_formats.findOne(match.match_format_id).exec());
  if (!format) return null;
  match.match_formats = format.toMutableJSON() as MatchFormat;
  const state = await readMatchState(db, match, sets);
  if (!(await mayWrite())) return null;
  if (!isInterruptedMatch(match)) return state;
  await (await db.matches.findOne(matchId).exec(true)).incrementalPatch({ status: "live" });
  return { ...state, match: { ...match, status: "live" } };
}
