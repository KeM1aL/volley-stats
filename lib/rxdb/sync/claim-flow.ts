import type { ScorerInfo } from "./scorer-claim";
import type { ClaimState } from "./tracked-matches";

/** What the live page asks before scoring (components/sync/scorer-claim-dialog.tsx). */
export type ClaimPrompt = { kind: "taken"; holder: ScorerInfo } | { kind: "offline" } | { kind: "forbidden" };

/** What came of asking the server for scoring, without forcing it. `personDecides`: see ClaimResult. */
export type ClaimAnswer =
  | { kind: "taken"; holder: ScorerInfo; personDecides?: true }
  | { kind: "forbidden" }
  | { kind: "claimed" }
  | { kind: "unreachable" };

/** What the live page does after it took scoring from another device. */
export type ClaimFollowUp =
  /** The server named another device: scoring stays where it is. */
  | "not-claimed"
  /** Scoring is ours but the server's match couldn't be read: scoring stays blocked. */
  | "refresh-failed"
  /** Scoring is ours and the match on this device is the one to go on with: show it. */
  | "reload";

/**
 * What confirming the "score on this device" prompt amounts to. A lost claim is only taken back online, and an
 * interrupted settlement only finished there: both need the server's record.
 */
export function offlineConfirmFollowUp(claim: ClaimState | null | undefined): "needs-connection" | "scoring-offline" {
  return claim === "lost" || claim === "settling" ? "needs-connection" : "scoring-offline";
}

/**
 * The prompt once the server answered. The page may have stopped waiting for it (it opened as if offline). `claim`: this
 * device's claim now. Another device holding the match is only a question for a device that has no claim: a lost one
 * shows a banner, and any other means that the person already chose to score here. Unless this device no longer takes
 * scoring by itself for the record it made without the server (`personDecides`).
 */
export function promptAfterClaim(
  answer: ClaimAnswer,
  current: ClaimPrompt | null,
  claim: ClaimState | null
): ClaimPrompt | null {
  switch (answer.kind) {
    case "unreachable":
      return current;
    case "claimed":
      return current?.kind === "offline" ? null : current;
    case "forbidden":
      return answer;
    case "taken":
      if (claim && !(answer.personDecides && claim === "pending-force")) return current;
      return { kind: "taken", holder: answer.holder };
  }
}
