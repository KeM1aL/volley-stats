import type { BothScores, SyncManager } from "@/lib/rxdb/sync/manager";
import type { Side } from "@/lib/rxdb/sync/match-record";
import { ReplaceError } from "@/lib/rxdb/sync/replace-record";
import { isClaimForbidden } from "@/lib/rxdb/sync/scorer-claim";

type Chooser = Pick<SyncManager, "readBothScores" | "keepScore">;

/** What the score choice dialog shows. */
export interface ChoiceView {
  /** null: the server can't be read, so nothing can be chosen. */
  scores: BothScores | null;
  /** One of the scores is not what was shown before: nothing was kept, and these are the new numbers. */
  changed: boolean;
  /** Why the last try failed (a key of the "sync" texts). Nothing changed then, on either side. */
  error: string | null;
}

/** `over`: nothing is left to choose. */
export type ChoiceStep = { kind: "view"; view: ChoiceView } | { kind: "over"; kept: Side | null };

const show = (scores: BothScores | null, changed: boolean): ChoiceStep =>
  scores ? { kind: "view", view: { scores, changed, error: null } } : { kind: "over", kept: null };

/** The reasons that say more than "it needs a connection". */
const EXPLAINED = ["server_outdated", "too_slow", "not_stored", "deleted_on_server", "reference_missing", "invalid_data", "duplicate", "rls"];

function explain(error: unknown): string {
  if (isClaimForbidden(error)) return "claim.forbiddenBody";
  if (error instanceof ReplaceError && EXPLAINED.includes(error.reason.code)) return `errors.${error.reason.code}`;
  return "choice.needsConnection";
}

export async function readChoice(chooser: Chooser, matchId: string): Promise<ChoiceStep> {
  try {
    return show(await chooser.readBothScores(matchId), false);
  } catch (error) {
    console.warn("Reading the two scores failed:", error);
    return { kind: "view", view: { scores: null, changed: false, error: explain(error) } };
  }
}

/** Keeps the score of this side, if both are still what `shown` says. */
export async function keepChoice(chooser: Chooser, matchId: string, side: Side, shown: BothScores): Promise<ChoiceStep> {
  try {
    const result = await chooser.keepScore(matchId, side, shown.seen);
    return result.kind === "kept" ? { kind: "over", kept: side } : show(result.scores, true);
  } catch (error) {
    console.warn("Keeping a score failed:", error);
    // A refusal that stays leaves the other score to keep; after any other one, both are read again first.
    const refused = isClaimForbidden(error) || (error instanceof ReplaceError && error.reason.kind === "permanent");
    return { kind: "view", view: { scores: refused ? shown : null, changed: false, error: explain(error) } };
  }
}
