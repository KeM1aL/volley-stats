"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { useOnlineStatus } from "@/hooks/use-online-status";
import type { SyncManager } from "@/lib/rxdb/sync/manager";
import type { Side } from "@/lib/rxdb/sync/match-record";
import { keepChoice, putGoneAside, readChoice, type ChoiceStep, type ChoiceView, type Chosen } from "./score-choice";
import { ScoreCards, ScoreChoiceSummary } from "./score-choice-cards";

const OFFLINE: ChoiceView = { scores: null, changed: false, error: "choice.needsConnection" };

/** What it shows once the connection is lost: a choice that was made, and isn't finished, stays made. */
export const withoutConnection = (view: ChoiceView | null): ChoiceView =>
  view?.unfinished ? { ...view, error: "choice.unfinished" } : OFFLINE;

/** The dialog as it is at one moment. */
export function ScoreChoicePanel({
  view,
  confirming,
  keeping,
  onKeep,
  onBack,
  onConfirm,
  onRetry,
  onPutAside,
  onLater,
}: {
  /** null: being read. */
  view: ChoiceView | null;
  confirming: Side | null;
  keeping: boolean;
  onKeep: (side: Side) => void;
  onBack: () => void;
  onConfirm: () => void;
  /** null: offline, there is nothing to try. */
  onRetry: (() => void) | null;
  /** For a match that is gone from the server. */
  onPutAside: () => void;
  onLater: () => void;
}) {
  const t = useTranslations("sync");
  const content = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  // What it says above the cards is read first, even after a choice made at the bottom.
  useEffect(() => {
    scroller.current?.scrollTo({ top: 0 });
  }, [view, confirming]);

  const scores = view?.scores ?? null;
  const isConfirming = confirming !== null && scores !== null;
  const body = view?.unfinished ? "choice.unfinishedBody" : "choice.body";
  return (
    <AlertDialogContent
      ref={content}
      data-testid="score-choice"
      tabIndex={-1}
      className="flex max-h-[calc(100dvh-1rem)] w-[calc(100%-1rem)] max-w-2xl flex-col gap-3 rounded-lg p-4 outline-hidden"
      // On the dialog itself: no button is the one expected.
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        content.current?.focus();
      }}
    >
      <AlertDialogHeader className="shrink-0 space-y-1 text-left">
        <AlertDialogTitle>{t(isConfirming ? "choice.confirmTitle" : "choice.title")}</AlertDialogTitle>
        <AlertDialogDescription>{t(isConfirming ? "choice.confirmBody" : body)}</AlertDialogDescription>
      </AlertDialogHeader>

      <div ref={scroller} className="min-h-0 flex-1 space-y-3 overflow-y-auto">
        {!view && (
          <div className="flex justify-center py-6" role="status" aria-busy="true">
            <LoadingSpinner />
          </div>
        )}
        {view?.changed && !isConfirming && (
          <p className="text-sm font-medium" role="status" data-testid="score-choice-changed">
            {t("choice.changed")}
          </p>
        )}
        {view?.error && !isConfirming && (
          <p className="text-sm text-destructive" role="alert" data-testid="score-choice-error">
            {t(view.error, { table: t("tables.unknown") })}
          </p>
        )}
        {isConfirming && <ScoreChoiceSummary scores={scores} side={confirming} />}
        {scores && !isConfirming && <ScoreCards scores={scores} onKeep={onKeep} />}
      </div>

      <div className="flex shrink-0 flex-wrap justify-end gap-2">
        {isConfirming ? (
          <>
            <Button variant="outline" disabled={keeping} onClick={onBack} data-testid="score-choice-back">
              {t("choice.back")}
            </Button>
            <Button disabled={keeping} onClick={onConfirm} data-testid="score-choice-confirm">
              {keeping && <LoadingSpinner size="sm" className="mr-2" />}
              {t("choice.keep")}
            </Button>
          </>
        ) : (
          <>
            {view?.gone && (
              <Button disabled={keeping} onClick={onPutAside} data-testid="score-choice-put-aside">
                {keeping && <LoadingSpinner size="sm" className="mr-2" />}
                {t("choice.putAside")}
              </Button>
            )}
            {view && !scores && !view.gone && onRetry && (
              <Button variant="outline" onClick={onRetry} data-testid="score-choice-retry">
                {t("badge.retry")}
              </Button>
            )}
            <Button variant="ghost" disabled={keeping} onClick={onLater} data-testid="score-choice-later">
              {t("choice.later")}
            </Button>
          </>
        )}
      </div>
    </AlertDialogContent>
  );
}

/**
 * A match scored on two devices: shows both scores, and one person chooses. Nothing is kept or put aside before the
 * confirmation, and closing the dialog changes nothing.
 */
export function ScoreChoiceDialog({
  matchId,
  manager,
  byItself,
  onLater,
  onOver,
}: {
  matchId: string;
  manager: SyncManager;
  /** Nobody asked for it: it shows nothing before the scores are read, as there may be nothing to choose after all. */
  byItself: boolean;
  /** Closed without choosing. */
  onLater: () => void;
  /** Nothing is left to choose. `chosen`: what this person just did (null: it settled otherwise). */
  onOver: (chosen: Chosen | null) => void;
}) {
  const { isOnline } = useOnlineStatus();
  // null: being read.
  const [view, setView] = useState<ChoiceView | null>(null);
  const [confirming, setConfirming] = useState<Side | null>(null);
  const [keeping, setKeeping] = useState(false);
  const [reads, setReads] = useState(0);
  const [open, setOpen] = useState(!byItself);
  if (!open && (!byItself || view || !isOnline)) setOpen(true);
  // Always the caller's latest one, without reading the scores again when it changes.
  const over = useRef(onOver);
  useEffect(() => {
    over.current = onOver;
  }, [onOver]);

  const follow = useCallback((step: ChoiceStep) => {
    setConfirming(null);
    if (step.kind === "over") over.current(step.chosen);
    else setView(step.view);
  }, []);

  useEffect(() => {
    if (!isOnline) return;
    let current = true;
    void readChoice(manager, matchId).then((step) => {
      if (current) follow(step);
    });
    return () => {
      current = false;
      // Read again; a choice that was made, and isn't finished, stays on screen without a connection.
      setView((shown) => (shown?.unfinished ? shown : null));
    };
  }, [manager, matchId, isOnline, reads, follow]);

  const run = async (choosing: Promise<ChoiceStep>) => {
    setKeeping(true);
    try {
      follow(await choosing);
    } finally {
      setKeeping(false);
    }
  };
  const retry = () => {
    setView(null);
    setReads((count) => count + 1);
  };
  const keep = () => {
    if (confirming && view?.scores) void run(keepChoice(manager, matchId, confirming, view.scores));
  };

  return (
    <AlertDialog open={open} onOpenChange={(stays) => !stays && !keeping && onLater()}>
      <ScoreChoicePanel
        view={isOnline ? view : withoutConnection(view)}
        confirming={isOnline ? confirming : null}
        keeping={keeping}
        onKeep={setConfirming}
        onBack={() => setConfirming(null)}
        onConfirm={keep}
        onPutAside={() => void run(putGoneAside(manager, matchId))}
        onRetry={isOnline ? retry : null}
        onLater={onLater}
      />
    </AlertDialog>
  );
}
