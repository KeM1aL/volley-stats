"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Loader2, Play, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";

/**
 * On the end screen of a match closed before a team won it: says so, and offers the way back into it. Right after
 * closing, that is undoing (`onUndo`); once there is nothing to undo any more, resuming. `blocked` (scoring taken
 * over by another device, match being refreshed) takes the place of both.
 */
export function InterruptedMatchPanel({
  blocked,
  onUndo,
  onResume,
  resuming,
}: {
  blocked: ReactNode;
  onUndo?: () => void;
  onResume: () => void;
  resuming: boolean;
}) {
  const t = useTranslations("matches.live");
  const te = useTranslations("enums");
  // The confirmation that closed the match is gone, and the focus with it: it goes on from here.
  const panel = useRef<HTMLDivElement>(null);
  const justClosed = useRef(!!onUndo);
  useEffect(() => {
    if (justClosed.current) panel.current?.focus();
  }, []);
  return (
    <div ref={panel} tabIndex={-1} className="space-y-2 py-2 text-center outline-none" data-testid="interrupted-match">
      <p className="text-lg font-semibold">{te("matchStatus.interrupted")}</p>
      <p className="text-sm text-muted-foreground">{t("interrupted.description")}</p>
      {blocked ??
        (onUndo ? (
          <Button variant="outline" data-testid="undo-btn" onClick={onUndo}>
            <RotateCcw className="h-4 w-4 mr-2" />
            {t("cancelLastAction")}
          </Button>
        ) : (
          <Button data-testid="resume-match" disabled={resuming} aria-busy={resuming} onClick={onResume}>
            {resuming ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Play className="h-4 w-4 mr-2" />}
            {t("interrupted.resume")}
          </Button>
        ))}
    </div>
  );
}
