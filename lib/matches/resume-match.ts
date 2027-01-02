import type { RecordWrite } from "@/lib/commands/command";
import type { LocalDatabase } from "@/lib/rxdb/collections";
import type { MatchFormat } from "@/lib/types";
import { isInterruptedMatch } from "./interrupted";
import { readMatchState } from "./live-score-state";

/**
 * Puts an interrupted match back in progress; its sets, points and scores are not touched. Decided on the match as this
 * device has it now, which may be further than what the screen shows: one that is not interrupted any more is left as it
 * is. `record` refuses when this device may not score the match.
 * Not a command: undoing the first action after a resume must not close the match again.
 */
export async function resumeInterruptedMatch(db: LocalDatabase, matchId: string, record: RecordWrite): Promise<void> {
  const stored = await readMatchState(db, matchId);
  const format = stored && (await db.match_formats.findOne(stored.match.match_format_id).exec());
  if (!format) throw new Error("the match or its format isn't on this device");
  if (!isInterruptedMatch({ ...stored.match, match_formats: format.toMutableJSON() as MatchFormat })) return;
  await record(stored, async () => {
    await (await db.matches.findOne(matchId).exec(true)).incrementalPatch({ status: "live" });
  });
}
