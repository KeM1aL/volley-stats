"use client";

import { useEffect, useRef } from "react";
import { useTranslations } from "next-intl";
import { useToast } from "@/hooks/use-toast";
import { INITIAL_ALL_SAVED_TRACKER, trackAllSaved } from "@/lib/rxdb/sync/all-saved";
import type { SyncManager } from "@/lib/rxdb/sync/manager";
import type { SyncBadgeState } from "@/lib/rxdb/sync/status";

/** Only one toast fits on screen: which score was kept stays this long before "all saved" may replace it. */
const KEPT_NOTICE_MS = 10_000;

/**
 * Renders nothing: one toast when the upload queue empties after a wait for a connection, and one saying which score was
 * kept when two devices recorded the same match. It lives in `SyncStatusProvider`, so it is always mounted, on the
 * website and in the app (which has no header badge), and each toast fires once.
 */
export function SyncToasts({ state, manager }: { state: SyncBadgeState | null; manager: SyncManager | null }) {
  const t = useTranslations("sync");
  const { toast } = useToast();
  const tracker = useRef(INITIAL_ALL_SAVED_TRACKER);
  const keptNoticeAt = useRef(-KEPT_NOTICE_MS);

  useEffect(() => {
    const subscription = manager?.settled$.subscribe(({ kept }) => {
      if (!kept) return;
      keptNoticeAt.current = performance.now();
      toast({ title: t(kept === "here" ? "claim.keptHere" : "claim.keptServer") });
    });
    return () => subscription?.unsubscribe();
  }, [manager, t, toast]);

  useEffect(() => {
    const result = trackAllSaved(tracker.current, state);
    tracker.current = result.tracker;
    if (result.toast && performance.now() - keptNoticeAt.current >= KEPT_NOTICE_MS) toast({ title: t("badge.allSavedToast") });
  }, [state, t, toast]);

  return null;
}
