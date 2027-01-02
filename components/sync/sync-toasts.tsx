"use client";

import { useEffect, useRef } from "react";
import { useTranslations } from "next-intl";
import { useToast } from "@/hooks/use-toast";
import { isLivePageOf } from "@/lib/matches/last-live-match";
import { INITIAL_ALL_SAVED_TRACKER, trackAllSaved } from "@/lib/rxdb/sync/all-saved";
import type { SyncManager } from "@/lib/rxdb/sync/manager";
import type { SyncBadgeState } from "@/lib/rxdb/sync/status";

/** Only one toast fits on screen: the one about a score to choose stays this long before "all saved" may replace it. */
const CHOICE_NOTICE_MS = 10_000;

/**
 * Renders nothing: one toast when the upload queue empties after a wait for a connection, and one when a match turns out
 * to be scored on two devices while its live page, which asks by itself, isn't open. It lives in `SyncStatusProvider`, so
 * it is always mounted, on the website and in the app (which has no header badge), and each toast fires once.
 */
export function SyncToasts({ state, manager }: { state: SyncBadgeState | null; manager: SyncManager | null }) {
  const t = useTranslations("sync");
  const { toast } = useToast();
  const tracker = useRef(INITIAL_ALL_SAVED_TRACKER);
  const choiceNoticeAt = useRef(-CHOICE_NOTICE_MS);

  useEffect(() => {
    const subscription = manager?.twoScores$.subscribe((matchId) => {
      if (isLivePageOf(matchId)) return;
      choiceNoticeAt.current = performance.now();
      toast({ title: t("choice.title"), description: t("choice.toast") });
    });
    return () => subscription?.unsubscribe();
  }, [manager, t, toast]);

  useEffect(() => {
    const result = trackAllSaved(tracker.current, state);
    tracker.current = result.tracker;
    if (result.toast && performance.now() - choiceNoticeAt.current >= CHOICE_NOTICE_MS) toast({ title: t("badge.allSavedToast") });
  }, [state, t, toast]);

  return null;
}
