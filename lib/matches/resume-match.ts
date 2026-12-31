import type { MatchFormat } from "@/lib/types";
import type { LocalDatabase } from "@/lib/rxdb/collections";
import { isInterruptedMatch } from "./interrupted";

/**
 * Puts an interrupted match back in progress; its sets, points and scores were never touched. Returns false, and
 * writes nothing, when the match on this device is not interrupted (another device resumed or finished it).
 * Not a command: undoing the first action after a resume must not close the match again.
 */
export async function resumeInterruptedMatch(db: LocalDatabase, matchId: string): Promise<boolean> {
  const match = await db.matches.findOne(matchId).exec();
  const format = match && (await db.match_formats.findOne(match.match_format_id).exec());
  if (!format) return false;
  const match_formats = format.toMutableJSON() as MatchFormat;
  if (!isInterruptedMatch({ ...match.toMutableJSON(), match_formats })) return false;
  await match.incrementalPatch({ status: "live" });
  return true;
}
