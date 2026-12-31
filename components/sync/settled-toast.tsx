"use client";

import { useEffect } from "react";
import { useTranslations } from "next-intl";
import { useToast } from "@/hooks/use-toast";
import type { SyncManager } from "@/lib/rxdb/sync/manager";

/**
 * Renders nothing: says which score was kept when two devices recorded the same match. It lives in `SyncStatusProvider`,
 * because a match is settled whatever screen is open.
 */
export function SettledToast({ manager }: { manager: SyncManager | null }) {
  const t = useTranslations("sync");
  const { toast } = useToast();

  useEffect(() => {
    const subscription = manager?.settled$.subscribe(({ kept }) => {
      if (kept) toast({ title: t(kept === "here" ? "claim.keptHere" : "claim.keptServer") });
    });
    return () => subscription?.unsubscribe();
  }, [manager, t, toast]);

  return null;
}
