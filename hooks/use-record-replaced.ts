import { useEffect, useState } from "react";
import { exhaustMap, first, take, timer } from "rxjs";
import { useLocalDb } from "@/components/providers/local-database-provider";

const CHECK_MS = 5_000;
const CHECKS = 12;

/**
 * Whether another device's record replaced the one of a match lost by this device. The other device first takes
 * scoring, then uploads its record over this one: asked again for a minute.
 */
export function useRecordReplaced(matchId: string, lost: boolean): boolean {
  const { localDb } = useLocalDb();
  const [replaced, setReplaced] = useState(false);
  useEffect(() => {
    if (!localDb || !lost) return;
    const subscription = timer(0, CHECK_MS)
      .pipe(
        take(CHECKS),
        exhaustMap(() => localDb.syncManager.wasReplaced(matchId).catch(() => false)),
        first(Boolean, false)
      )
      .subscribe(setReplaced);
    return () => {
      subscription.unsubscribe();
      setReplaced(false);
    };
  }, [localDb, matchId, lost]);
  return replaced;
}
