import type { ScorerInfo } from "./scorer-claim";
import type { ClaimState } from "./tracked-matches";

/** What the live page asks before scoring (components/sync/scorer-claim-dialog.tsx). */
export type ClaimPrompt = { kind: "taken"; holder: ScorerInfo } | { kind: "offline" } | { kind: "forbidden" };

/** What came of asking the server for scoring, without forcing it. */
export type ClaimAnswer = Exclude<ClaimPrompt, { kind: "offline" }> | { kind: "claimed" } | { kind: "unreachable" };

/** What the live page does after it asked for scoring (a forced claim or a take-back). */
export type ClaimFollowUp =
  /** The server named another device: scoring stays where it is. */
  | "not-claimed"
  /** Scoring is ours but the match couldn't be pulled again: the screen is stale, scoring stays blocked. */
  | "refresh-failed"
  /** Scoring is ours and the match is up to date: load it. */
  | "reload";

export function claimFollowUp(claimed: boolean, refreshed: boolean): ClaimFollowUp {
  if (!claimed) return "not-claimed";
  return refreshed ? "reload" : "refresh-failed";
}

/**
 * What confirming the "score on this device" prompt amounts to. A lost claim is only taken back
 * online (the take-back discards the superseded changes first), so offline it stays lost.
 */
export function offlineConfirmFollowUp(claim: ClaimState | null | undefined): "needs-connection" | "scoring-offline" {
  return claim === "lost" ? "needs-connection" : "scoring-offline";
}

/** The claim went from lost to held: an interrupted take-back was completed in the background. */
export function claimBecameHeld(previous: ClaimState | null | undefined, next: ClaimState | null | undefined): boolean {
  return previous === "lost" && next === "held";
}

/**
 * The prompt once the server answers a claim the page stopped waiting for (it opened as if offline). `claim`: this
 * device's claim when it asked, and now. Another device holding the match is only news if the person hasn't chosen
 * to score here meanwhile (`pending-force`, or already `held` because of it) and the match isn't known to be lost.
 */
export function promptAfterLateClaim(
  answer: ClaimAnswer,
  current: ClaimPrompt | null,
  claim: { asked: ClaimState | null | undefined; now: ClaimState | null | undefined }
): ClaimPrompt | null {
  switch (answer.kind) {
    case "unreachable":
      return current;
    case "claimed":
      return current?.kind === "offline" ? null : current;
    case "forbidden":
      return answer;
    case "taken": {
      const chosenHere = claim.now === "pending-force" || (claim.now === "held" && claim.asked !== "held");
      return chosenHere || claim.now === "lost" ? current : answer;
    }
  }
}
