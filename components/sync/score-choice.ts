import type { BothScores, SyncManager } from "@/lib/rxdb/sync/manager";
import type { Side } from "@/lib/rxdb/sync/match-record";
import { ReplaceError } from "@/lib/rxdb/sync/replace-record";
import { isClaimForbidden, ScorerRpcError } from "@/lib/rxdb/sync/scorer-claim";

type Chooser = Pick<SyncManager, "readBothScores" | "keepScore" | "putGoneAside" | "isSettling">;

/** What the score choice dialog shows. */
export interface ChoiceView {
  /** null: the server can't be read, so nothing can be chosen. */
  scores: BothScores | null;
  /** One of the scores is not what was shown before: nothing was kept, and these are the new numbers. */
  changed: boolean;
  /** Why the last try failed (a key of the "sync" texts). Nothing changed then, on either side, unless `unfinished`. */
  error: string | null;
  /** The other score was chosen and this device's is put aside, but the other one isn't stored here yet: only to try again. */
  unfinished?: boolean;
  /** The match doesn't exist on the server any more: this device's score can only be put aside. */
  gone?: boolean;
}

/** What the person did: kept a score, or put aside the one of a match that is gone. */
export type Chosen = Side | "put-aside";

/** `over`: nothing is left to choose. `chosen` null: it settled otherwise. */
export type ChoiceStep = { kind: "view"; view: ChoiceView } | { kind: "over"; chosen: Chosen | null };

const show = (scores: BothScores | null, changed: boolean): ChoiceStep =>
  scores ? { kind: "view", view: { scores, changed, error: null } } : { kind: "over", chosen: null };

/** The reasons that say more than "it needs a connection". */
const EXPLAINED = ["server_outdated", "too_slow", "not_stored", "deleted_on_server", "reference_missing", "invalid_data", "duplicate", "rls"];

/** The browser's own error, or the one the storage layers made of it. */
function isStorageFull(error: unknown): boolean {
  const { name, message, inner, cause } = Object(error);
  return /quota/i.test(`${name} ${message}`) || (!!(inner ?? cause) && isStorageFull(inner ?? cause));
}

function explain(error: unknown): string {
  if (isStorageFull(error)) return "choice.storageFull";
  if (isClaimForbidden(error)) return "claim.forbiddenBody";
  if (error instanceof ReplaceError && EXPLAINED.includes(error.reason.code)) return `errors.${error.reason.code}`;
  return "choice.needsConnection";
}

/** What a failure leaves to do once the other score was chosen; null when nothing was. */
async function unfinished(chooser: Chooser, matchId: string, error: unknown): Promise<ChoiceStep | null> {
  if (!(await chooser.isSettling(matchId))) return null;
  const reason = isStorageFull(error) ? "choice.unfinishedFull" : "choice.unfinished";
  return { kind: "view", view: { scores: null, changed: false, error: reason, unfinished: true } };
}

export async function readChoice(chooser: Chooser, matchId: string): Promise<ChoiceStep> {
  try {
    return show(await chooser.readBothScores(matchId), false);
  } catch (error) {
    console.warn("Reading the two scores failed:", error);
    const step = await unfinished(chooser, matchId, error);
    if (step) return step;
    if (error instanceof ScorerRpcError && error.code === "P0002") {
      return { kind: "view", view: { scores: null, changed: false, error: "choice.gone", gone: true } };
    }
    return { kind: "view", view: { scores: null, changed: false, error: explain(error) } };
  }
}

/** Keeps the score of this side, if both are still what `shown` says. */
export async function keepChoice(chooser: Chooser, matchId: string, side: Side, shown: BothScores): Promise<ChoiceStep> {
  try {
    const result = await chooser.keepScore(matchId, side, shown.seen);
    return result.kind === "kept" ? { kind: "over", chosen: side } : show(result.scores, true);
  } catch (error) {
    console.warn("Keeping a score failed:", error);
    const step = await unfinished(chooser, matchId, error);
    if (step) return step;
    // What stays leaves the other score to keep; after anything else, both are read again first.
    const refused =
      isClaimForbidden(error) || isStorageFull(error) || (error instanceof ReplaceError && error.reason.kind === "permanent");
    return { kind: "view", view: { scores: refused ? shown : null, changed: false, error: explain(error) } };
  }
}

/** Puts aside the score of a match that doesn't exist on the server any more. */
export async function putGoneAside(chooser: Chooser, matchId: string): Promise<ChoiceStep> {
  try {
    // False: the match is there after all.
    return (await chooser.putGoneAside(matchId)) ? { kind: "over", chosen: "put-aside" } : readChoice(chooser, matchId);
  } catch (error) {
    console.warn("Putting the score aside failed:", error);
    return { kind: "view", view: { scores: null, changed: false, error: explain(error), gone: isStorageFull(error) } };
  }
}
