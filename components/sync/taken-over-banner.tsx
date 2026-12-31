"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { exhaustMap, first, take, timer } from "rxjs";
import { useLocalDb } from "@/components/providers/local-database-provider";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import type { ScorerInfo } from "@/lib/rxdb/sync/scorer-claim";
import { formatTime } from "./format";

const REPLACED_CHECK_MS = 5_000;
const REPLACED_CHECKS = 12;

/**
 * Shown instead of the scoring controls once another device took the match over. Scoring can be
 * taken back after a confirmation: the more complete of the two records is then kept.
 */
export function TakenOverBanner({
  matchId,
  holder,
  onTakeBack,
}: {
  matchId: string;
  holder: ScorerInfo | null;
  onTakeBack: () => void;
}) {
  const t = useTranslations("sync");
  const { localDb } = useLocalDb();
  const [confirming, setConfirming] = useState(false);
  const [replaced, setReplaced] = useState(false);
  // The other device first takes scoring, then uploads its record over this one: asked again for a minute.
  useEffect(() => {
    if (!localDb) return;
    const subscription = timer(0, REPLACED_CHECK_MS)
      .pipe(
        take(REPLACED_CHECKS),
        exhaustMap(() => localDb.syncManager.wasReplaced(matchId).catch(() => false)),
        first(Boolean, false)
      )
      .subscribe(setReplaced);
    return () => subscription.unsubscribe();
  }, [localDb, matchId]);
  const name = holder?.name ?? t("badge.unknownScorer");
  return (
    <Alert data-testid="taken-over-banner" className="m-2 w-auto">
      <AlertDescription className="flex flex-col items-start gap-2">
        <span>
          {t(replaced ? "claim.replacedBanner" : "claim.takenOverBanner", {
            name,
            device: holder?.deviceLabel ?? "—",
            time: formatTime(holder?.claimedAt) ?? "—",
          })}
        </span>
        <Button
          size="sm"
          variant="outline"
          onClick={() => setConfirming(true)}
          data-testid="take-back-scoring"
        >
          {t("claim.takeOver")}
        </Button>
      </AlertDescription>
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent data-testid="take-back-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>{t("claim.takeBackTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("claim.takeBackBody", { name })}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("claim.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirming(false);
                onTakeBack();
              }}
            >
              {t("claim.takeBackConfirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Alert>
  );
}
