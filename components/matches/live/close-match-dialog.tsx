"use client";

import { useTranslations } from "next-intl";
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
import type { MatchState } from "@/lib/commands/command";

/** Confirms closing a match no team has won yet: the score as it stands, and what closing does. */
export function CloseMatchDialog({
  open,
  onOpenChange,
  state: { match, currentSet, score },
  homeName,
  awayName,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  state: Pick<MatchState, "match" | "currentSet" | "score">;
  homeName: string;
  awayName: string;
  onConfirm: () => void;
}) {
  const t = useTranslations("matches.live.close");
  const tc = useTranslations("common.actions");
  const setInProgress = currentSet && currentSet.status !== "completed" ? currentSet : null;
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      {/* A phone held sideways is low: the content scrolls rather than leave the screen. One column of the dialog's
          width: long team names wrap instead of widening it. */}
      <AlertDialogContent className="max-h-dvh grid-cols-1 overflow-y-auto" data-testid="close-match-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle>{t("title")}</AlertDialogTitle>
          <div data-testid="close-match-score">
            <p className="flex items-center justify-center gap-2 font-semibold sm:justify-start">
              <span className="min-w-0 break-words">{homeName}</span>
              <span className="shrink-0">
                {match?.home_score ?? 0} – {match?.away_score ?? 0}
              </span>
              <span className="min-w-0 break-words">{awayName}</span>
            </p>
            {setInProgress && (
              <p className="text-sm">
                {t("currentSet", { number: setInProgress.set_number, home: score.home, away: score.away })}
              </p>
            )}
          </div>
          <AlertDialogDescription>
            {[t("finishedSets"), setInProgress && t("unfinishedSet"), t("statistics"), t("resumeLater")]
              .filter(Boolean)
              .join(" ")}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{tc("cancel")}</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm} data-testid="close-match-confirm">
            {t("button")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
