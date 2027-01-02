import { useEffect } from "react";
import { concat, exhaustMap, first, take, timer, type Observable } from "rxjs";
import { useLocalDb } from "@/components/providers/local-database-provider";

const CHECK_MS = 5_000;
const CHECKS = 12;
const LATER_CHECK_MS = 30_000;

/** Asks until the answer is yes: every few seconds for a minute, then less often. A failure is asked again. */
export function askUntilReplaced(ask: () => Promise<boolean>): Observable<boolean> {
  return concat(timer(0, CHECK_MS).pipe(take(CHECKS)), timer(LATER_CHECK_MS, LATER_CHECK_MS)).pipe(
    exhaustMap(() => ask().catch(() => false)),
    first(Boolean, false)
  );
}

/**
 * While a match lost by this device is open, asks whether the other device's record replaced the one recorded here:
 * that device first takes scoring, then uploads, at once or whenever its network lets it. The answer is noted on the
 * tracked match (`replaced`), as it is when the app comes back to the foreground.
 */
export function useAskIfReplaced(matchId: string, asking: boolean): void {
  const { localDb } = useLocalDb();
  useEffect(() => {
    if (!localDb || !asking) return;
    const subscription = askUntilReplaced(() => localDb.syncManager.wasReplaced(matchId)).subscribe();
    return () => subscription.unsubscribe();
  }, [localDb, matchId, asking]);
}
