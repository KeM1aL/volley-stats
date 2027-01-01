"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Archive, Check, CloudOff, GitCompareArrows, LoaderCircle, TriangleAlert, UserX } from "lucide-react";
import { GuardedLink } from "@/components/guarded-link";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useLocalDb } from "@/components/providers/local-database-provider";
import { useSyncStatus } from "@/hooks/use-sync-status";
import { useAuth } from "@/contexts/auth-context";
import { isLivePageOf } from "@/lib/matches/last-live-match";
import { routes } from "@/lib/routes";
import { cn } from "@/lib/utils";
import type { SyncBadgeState } from "@/lib/rxdb/sync/status";
import { SaveScoreButton, SetAsideList } from "./set-aside-list";
import { SyncReason } from "./sync-reason";
import { useMatchLabels, type MatchLabel } from "./use-match-labels";

const ICONS: Record<SyncBadgeState, typeof Check> = {
  saved: Check,
  "set-aside": Archive,
  uploading: LoaderCircle,
  waiting: CloudOff,
  problem: TriangleAlert,
  choice: GitCompareArrows,
  "other-account": UserX,
};

/** To the live page of the match, which asks. Nothing on that page itself: its banner has the button. */
function ChoiceLink({ matchId, label }: { matchId: string; label?: MatchLabel }) {
  const t = useTranslations("sync");
  const { user } = useAuth();
  if (!label || isLivePageOf(matchId)) return null;
  const own = new Set(user?.teamMembers?.map((member) => member.team_id));
  const team = label.teamIds.find((id) => own.has(id)) ?? label.teamIds[0];
  return (
    <GuardedLink href={routes.matchLive(matchId, { team })} className="font-medium underline underline-offset-4" data-testid="score-choice-link">
      {t("badge.openChoice")}
    </GuardedLink>
  );
}

/**
 * Whether this device's match data is on the server (spec section 8).
 * `compact` (live match header) shows the icon only. The "All saved" toast is not here: `SyncToasts` (in `SyncStatusProvider`) fires it. `fullLabel` (the app's Profile page) always shows the status text, on any width.
 */
export function SyncBadge({ compact = false, fullLabel = false }: { compact?: boolean; fullLabel?: boolean }) {
  const t = useTranslations("sync");
  const { localDb } = useLocalDb();
  const { user } = useAuth();
  const status = useSyncStatus();
  const [showSavedLabel, setShowSavedLabel] = useState(false);
  const previousState = useRef<SyncBadgeState | null>(null);
  const state = status?.state ?? null;

  useEffect(() => {
    if (!state) return;
    const previous = previousState.current;
    previousState.current = state;
    if (!["saved", "set-aside"].includes(state) || !previous || previous === state) return;
    setShowSavedLabel(true);
  }, [state]);

  // The "All saved" label fades after a moment. Its own effect: whatever re-runs the one above
  // (a new `t`, `toast`...) must neither cancel the fade nor leave the label up for good.
  useEffect(() => {
    if (!showSavedLabel) return;
    const timer = setTimeout(() => setShowSavedLabel(false), 3000);
    return () => clearTimeout(timer);
  }, [showSavedLabel]);

  const labels = useMatchLabels([
    ...(status?.matches.map((match) => match.matchId) ?? []),
    ...(status?.setAside.map((score) => score.match_id) ?? []),
  ]);
  if (!status || !localDb) return null;

  const Icon = ICONS[status.state];
  const label = {
    saved: t("badge.saved"),
    "set-aside": t("badge.setAside"),
    uploading: t("badge.uploading", { count: status.pendingCount }),
    waiting: t("badge.waiting", { count: status.pendingCount }),
    problem: t("badge.problem", { count: status.rejectedCount }),
    choice: t("badge.choice"),
    "other-account": t("badge.otherAccount"),
  }[status.state];
  const showLabel = fullLabel || (!compact && (!["saved", "set-aside"].includes(status.state) || showSavedLabel));

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          data-testid="sync-badge"
          data-state={status.state}
          aria-label={label}
          className={cn(
            "gap-1.5 px-2 text-xs",
            status.state === "problem" && "text-destructive",
            (status.state === "other-account" || status.state === "choice") && "text-amber-600",
            status.state === "waiting" && "text-muted-foreground"
          )}
        >
          <Icon className={cn("h-4 w-4", status.state === "uploading" && "animate-spin")} />
          {showLabel && <span className={cn("max-w-56 truncate", !fullLabel && "hidden sm:inline")}>{label}</span>}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="max-h-(--radix-popover-content-available-height) w-80 space-y-3 overflow-y-auto" data-testid="sync-details">
        <p className="text-sm font-medium">{label}</p>
        {status.state === "saved" && <p className="text-sm text-muted-foreground">{t("badge.noIssues")}</p>}
        {status.matches.length > 0 && (
          <ul className="space-y-2">
            {status.matches.map((match) => (
              <li key={match.matchId} className="space-y-1 text-sm">
                <p className="truncate font-medium">{labels.get(match.matchId)?.text ?? match.matchId}</p>
                {(match.pending > 0 || match.rejected > 0) && (
                  <p className="text-muted-foreground">
                    {t("badge.matchLine", { pending: match.pending, rejected: match.rejected })}
                  </p>
                )}
                {match.reasons.map((reason) => (
                  <SyncReason key={`${reason.code}:${JSON.stringify(reason.params)}`} reason={reason} />
                ))}
                {user && match.rejected > 0 && (
                  <SaveScoreButton read={() => localDb.syncManager.refusedScore(match.matchId)} testId="refused-save" />
                )}
                {match.choice && <ChoiceLink matchId={match.matchId} label={labels.get(match.matchId)} />}
              </li>
            ))}
          </ul>
        )}
        {status.rejectedCount > 0 && (
          <Button size="sm" className="w-full" onClick={() => void localDb.syncManager.retryRejected()}>
            {t("badge.retry")}
          </Button>
        )}
        {status.setAside.length > 0 && (
          <SetAsideList entries={status.setAside} scores={localDb.syncManager.setAside} labels={labels} />
        )}
      </PopoverContent>
    </Popover>
  );
}
