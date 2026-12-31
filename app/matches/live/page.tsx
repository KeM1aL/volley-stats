"use client";

import { Suspense, useEffect, useRef, useState, useCallback, useMemo } from "react";
import { notFound, useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useLocalDb } from "@/components/providers/local-database-provider";
import { LiveMatchHeader } from "@/components/matches/live/live-match-header";
import { ScoreBoard } from "@/components/matches/live/score-board";
import { StatTracker } from "@/components/matches/live/stat-tracker";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Card } from "@/components/ui/card";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import { LiveMatchSidebar } from "@/components/matches/live/live-match-sidebar";
import { PlayerPerformancePanel } from "@/components/matches/live/panels/player-performance-panel";
import { EventsPanel } from "@/components/matches/live/panels/events-panel";
import { CourtDiagramPanel } from "@/components/matches/live/panels/court-diagram-panel";
import { ScorePointsPanel } from "@/components/matches/live/panels/score-points-panel";
import type {
  Match,
  TeamMember,
  PlayerStat,
  ScorePoint,
  Set,
  Substitution,
  Team,
  MatchFormat,
  Event,
} from "@/lib/types";
import { toast } from "@/hooks/use-toast";
import { SetSetup } from "@/components/sets/set-setup";
import { useCommandHistory } from "@/hooks/use-command-history";
import { MatchState } from "@/lib/commands/command";
import {
  CloseMatchCommand,
  PlayerStatCommand,
  ScorePointCommand,
  SetSetupCommand,
  SubstitutionCommand,
} from "@/lib/commands/match-commands";
import { useOnlineStatus } from "@/hooks/use-online-status";
import { useSetLineup } from "@/hooks/use-set-lineup";
import { useMatchApi } from "@/hooks/use-match-api";
import { useAuth } from "@/contexts/auth-context";
import { MVPAnalysis } from "@/components/matches/stats/mvp-analysis";
import { cn } from "@/lib/utils";
import { settleWithin } from "@/lib/utils/settle-within";
import { BarChart3, RotateCcw, WifiOff } from "lucide-react";
import { MatchScoreDetails } from "@/components/matches/match-score-details";
import { useLandscape } from "@/hooks/use-landscape";
import { set } from "lodash";
import { SyncBadge } from "@/components/sync/sync-badge";
import { ScorerClaimDialog } from "@/components/sync/scorer-claim-dialog";
import { TakenOverBanner } from "@/components/sync/taken-over-banner";
import { CloseMatchDialog } from "@/components/matches/live/close-match-dialog";
import { InterruptedMatchPanel } from "@/components/matches/live/interrupted-match-panel";
import { LatePlayerDialog } from "@/components/matches/live/late-player-dialog";
import { isInterruptedMatch } from "@/lib/matches/interrupted";
import { resumeInterruptedMatch } from "@/lib/matches/resume-match";
import { withLatePlayer } from "@/lib/matches/late-players";
import { homeAndAwayTeams } from "@/lib/matches/match-teams";
import { clearLastLiveMatch, saveLastLiveMatch } from "@/lib/matches/last-live-match";
import { useBeforeUnloadWhenUnsent, useMatchUnsentCount } from "@/hooks/use-unsent-guard";
import { useLeaveGuard } from "@/components/providers/leave-guard-provider";
import { isClaimForbidden, type ClaimResult, type ScorerInfo } from "@/lib/rxdb/sync/scorer-claim";
import {
  claimBecameHeld,
  claimFollowUp,
  offlineConfirmFollowUp,
  promptAfterLateClaim,
  type ClaimAnswer,
  type ClaimPrompt,
} from "@/lib/rxdb/sync/claim-flow";
import type { SyncManager } from "@/lib/rxdb/sync/manager";
import type { ClaimState } from "@/lib/rxdb/sync/tracked-matches";
import { useRouteId } from "@/hooks/use-route-id";
import { routes } from "@/lib/routes";
import { LiveLoadError, liveLoadFailureReason, missingMatchReason, referenceDataWaitMs } from "@/lib/matches/live-load-failure";
import { LoadingPage } from "@/components/loading-page";
import { LandscapeHint } from "@/components/matches/live/landscape-hint";
import { useKeepAwake } from "@/hooks/use-keep-awake";
import { hapticFor } from "@/lib/matches/haptics";
import { platform } from "@/lib/platform";
import { useNativeApp } from "@/components/navigation/use-native-app";

/** How long opening a match waits in all for what only the server knows: is it archived, does another device score it. */
const SERVER_CHECK_BUDGET_MS = 5_000;

type PanelType = "stats" | "events" | "court" | "points" | null;

const initialMatchState: MatchState = {
  match: null,
  currentSet: null,
  setPoints: [],
  points: [],
  sets: [],
  setStats: [],
  stats: [],
  setEvents: [],
  events: [],
  score: { home: 0, away: 0 },
};

/**
 * What came of asking for scoring on this device: `ours` (already held, or kept offline), `acquired` (the server just
 * gave it: the match may have changed meanwhile), `prompted` (the person must answer first), `lost` (another device
 * took it over).
 */
type ClaimOutcome = "ours" | "acquired" | "prompted" | "lost";

/** Asks the server for scoring on this device. Never takes it from another device. */
async function askToScore(syncManager: SyncManager, matchId: string): Promise<ClaimAnswer> {
  try {
    const result = await syncManager.claimMatch(matchId);
    return result.claimed ? { kind: "claimed" } : { kind: "taken", holder: result.holder };
  } catch (error) {
    if (isClaimForbidden(error)) return { kind: "forbidden" };
    console.warn("Could not check who scores this match, continuing as offline:", error);
    return { kind: "unreachable" };
  }
}

function LiveMatchPage({ matchId }: { matchId: string }) {
  const t = useTranslations("matches");
  const tSync = useTranslations("sync");
  const searchParams = useSearchParams();
  const { isOnline, wasOffline } = useOnlineStatus();
  const { localDb: db } = useLocalDb();
  const matchApi = useMatchApi();
  const router = useRouter();
  const [matchState, setMatchState] = useState<MatchState>(initialMatchState);
  const [teamPlayers, setTeamPlayers] = useState<TeamMember[]>([]);
  const [teamPlayerById, setTeamPlayerById] = useState<Map<string, TeamMember>>(
    new Map()
  );
  const [homeTeam, setHomeTeam] = useState<Team>();
  const [awayTeam, setAwayTeam] = useState<Team>();
  const [managedTeam, setManagedTeam] = useState<Team>();
  const [opponentTeam, setOpponentTeam] = useState<Team>();
  const [isLoading, setIsLoading] = useState(true);
  const [loadingStep, setLoadingStep] = useState(0);
  const history = useCommandHistory();
  // On the set setup screen, the current set is the one that just ended.
  const nextSet = useSetLineup(
    matchState.currentSet,
    teamPlayerById,
    matchState.match?.match_formats?.format
  );

  // Scoring device (spec section 7): a prompt blocks scoring until answered; a lost claim makes the page read-only.
  const [claimPrompt, setClaimPrompt] = useState<ClaimPrompt | null>(null);
  const [claimBusy, setClaimBusy] = useState(false);
  const [lostClaim, setLostClaim] = useState<{ holder: ScorerInfo | null } | null>(null);
  // True from a forced claim until the match was pulled again: the claim is held but the screen is stale.
  const [refreshing, setRefreshing] = useState(false);
  // The claim is held but the match couldn't be pulled again: the screen may be stale, so scoring stays
  // blocked (with a retry) until a refresh succeeds.
  const [refreshFailed, setRefreshFailed] = useState(false);
  const scoringBlocked = !!lostClaim || !!claimPrompt || refreshing || refreshFailed;
  const undoAvailable = !scoringBlocked && history.canUndo(matchState);
  // True while this page runs its own claim flow (forced claim, take-back): the background detection
  // of a completed take-back leaves those alone. `refreshRunning` allows one refresh at a time.
  const ownClaimFlow = useRef(false);
  const refreshRunning = useRef(false);
  const previousClaim = useRef<ClaimState | null | undefined>(undefined);
  const unsentCount = useMatchUnsentCount(matchId);
  useBeforeUnloadWhenUnsent(unsentCount > 0);
  // In-app navigation asks first while a match in progress is on screen (finished matches leave freely).
  const guardActive = !isLoading && !!matchState.match && matchState.match.status !== "completed";
  useLeaveGuard({ active: guardActive, unsentCount });
  useKeepAwake(!!matchState.match && matchState.match.status !== "completed");
  // The home page and the offline screens offer the match again while it is in progress.
  const userId = useAuth().user?.id;
  const matchStatus = matchState.match?.status;
  useEffect(() => {
    if (!userId || !matchStatus) return;
    const url = window.location.pathname + window.location.search;
    if (matchStatus === "completed") clearLastLiveMatch(url);
    else saveLastLiveMatch(userId, url);
  }, [userId, matchStatus]);

  const LOADING_STEPS = useMemo(
    () => [
      { label: t("live.syncingMatchData"), description: t("live.ensuringLatestData") },
      { label: t("live.loadingMatchFormat"), description: t("live.gettingMatchRules") },
      { label: t("live.loadingTeams"), description: t("live.fetchingTeamInfo") },
    ],
    [t]
  );

  // Sidebar and panel state
  const [showDesktopPanel, setShowDesktopPanel] = useState(false); // Desktop grid panel
  const [showMobileDrawer, setShowMobileDrawer] = useState(false); // Mobile Sheet drawer
  const [activePanel, setActivePanel] = useState<PanelType>(null);
  const [navExpanded, setNavExpanded] = useState(false);
  const isLandscape = useLandscape();
  // Installed app: the layout's toolbar already shows the sync status.
  const nativeApp = useNativeApp();

  /**
   * `isCurrent`: whether the load (or the resume) that asked is still the page's latest; a late answer to another
   * one is dropped. `onLateAnswer` is told of a late answer that wasn't.
   */
  const ensureScorerClaim = useCallback(async (
    budgetMs: number,
    isCurrent: () => boolean,
    onLateAnswer?: (answer: ClaimAnswer) => void
  ): Promise<ClaimOutcome> => {
    if (!db) return "lost";
    const { tracked } = db.syncManager;
    const claim = (await tracked.entry(matchId))?.claim;
    if (claim === "lost") return "lost"; // read-only, see the effect below
    if (navigator.onLine) {
      const asking = askToScore(db.syncManager, matchId);
      const answer = await settleWithin(asking, budgetMs);
      if (answer === "timeout") {
        asking
          .then(async (lateAnswer) => {
            const now = (await tracked.entry(matchId))?.claim;
            if (!isCurrent()) return;
            setClaimPrompt((prompt) => promptAfterLateClaim(lateAnswer, prompt, { asked: claim, now }));
            onLateAnswer?.(lateAnswer);
          })
          .catch((error) => console.warn("Reading the claim after a late answer failed:", error));
      } else if (answer.kind !== "unreachable") {
        if (answer.kind === "claimed") return claim === "held" ? "ours" : "acquired";
        setClaimPrompt(answer);
        return "prompted";
      }
    }
    if (claim === "held" || claim === "pending-force") return "ours";
    setClaimPrompt({ kind: "offline" });
    return "prompted";
  }, [db, matchId]);

  // Counts the loads: only the latest one, on a page still open, may act on a late answer.
  const latestLoad = useRef(0);
  useEffect(
    () => () => {
      latestLoad.current += 1;
    },
    []
  );

  /**
   * Loads the match from the local database (after syncing it). Returns whether it worked.
   * On failure the page is left for the match list with a toast that says why, unless `leaveOnFailure`
   * is false: the caller (a refresh after a claim) then reports it and keeps scoring blocked.
   */
  const loadMatchData = useCallback(async ({ leaveOnFailure = true }: { leaveOnFailure?: boolean } = {}): Promise<boolean> => {
    if (!db) return false;
    const load = ++latestLoad.current;

    try {
      setIsLoading(true);
      const teamId = searchParams.get("team");
      if (!teamId) {
        throw new LiveLoadError("missingTeam");
      }

      setLoadingStep(0);
      // How the download went explains a match missing on this device.
      const online = navigator.onLine;
      let synced = false;
      if (!online) {
        // Offline: the sync can't finish (it would only time out), so start it in
        // the background and open the match from local data. Replication resumes
        // when the connection is back.
        db.syncManager.syncMatch(matchId).catch((e) => console.error("Sync failed", e));
        toast({
          title: t("live.offlineLocalData"),
          description: t("live.offlineLocalDataDesc"),
        });
      } else {
        try {
          synced = await db.syncManager.syncMatch(matchId);
          if (synced) {
            toast({
              title: t("live.readyForOffline"),
              description: t("live.readyForOfflineDesc"),
            });
          } else {
            toast({
              variant: "default",
              title: t("live.syncTimeout"),
              description: t("live.syncTimeoutDesc"),
            });
          }
        } catch (e) {
          console.error("Sync failed", e);
          toast({
            variant: "destructive",
            title: t("live.syncWarning"),
            description: t("live.syncWarningDesc"),
          });
        }
      }

      // The local copy carries no archive flag: ask the server whenever online. A failed or late answer is ignored.
      const askedAt = Date.now();
      const archived =
        online && (await settleWithin(matchApi.isMatchArchived(matchId).catch(() => false), SERVER_CHECK_BUDGET_MS));
      const claimBudgetMs = Math.max(0, SERVER_CHECK_BUDGET_MS - (Date.now() - askedAt));
      if (archived === true) {
        // Best effort: an archived match stops replicating on this device (a match with unsent changes is kept).
        await db.syncManager.forgetMatch(matchId).catch(() => {});
        throw new LiveLoadError("archived");
      }

      setLoadingStep(1);
      const [matchDoc, setDocs] = await Promise.all([
        db.matches.findOne(matchId).exec(),
        db.sets
          .find({
            selector: {
              match_id: matchId,
            },
            sort: [{ set_number: "asc" }],
          })
          .exec(),
      ]);

      if (!matchDoc) {
        throw new LiveLoadError(missingMatchReason({ online, synced }));
      }

      const match = matchDoc.toMutableJSON() as Match;
      // Right after sign-in the format and teams may still be downloading: wait for them (not offline).
      await db.syncManager.awaitReferenceRows(
        { match_formats: [match.match_format_id], teams: [match.home_team_id, match.away_team_id] },
        referenceDataWaitMs(online)
      );
      const formatDoc = await db.match_formats
        .findOne(match.match_format_id)
        .exec();
      if (!formatDoc) {
        throw new LiveLoadError("dataMissing");
      }
      const format = formatDoc.toMutableJSON();
      match.match_formats = format as MatchFormat;
      if (match.status !== "completed") {
        await ensureScorerClaim(claimBudgetMs, () => latestLoad.current === load);
      }

      const teamDocs = homeAndAwayTeams(
        match,
        await db.teams.findByIds([match.home_team_id, match.away_team_id]).exec()
      );
      if (!teamDocs) {
        throw new LiveLoadError("dataMissing");
      }
      const home = teamDocs.home.toJSON();
      const away = teamDocs.away.toJSON();
      if (teamId !== match.home_team_id && teamId !== match.away_team_id) {
        throw new LiveLoadError("teamNotInMatch");
      }
      setHomeTeam(home);
      setAwayTeam(away);
      setManagedTeam(teamId === home.id ? home : away);
      setOpponentTeam(teamId === home.id ? away : home);

      setLoadingStep(2);
      const playerIds =
        teamId === match.home_team_id
          ? match.home_available_players
          : match.away_available_players;
      const availablePlayerDocs = await db.team_members
        .findByIds(playerIds as string[])
        .exec();
      if (availablePlayerDocs) {
        const teamPlayers = Array.from(availablePlayerDocs.values()).map(
          (doc) => doc.toJSON()
        );
        setTeamPlayers(teamPlayers);
        const playerById: Map<string, TeamMember> = new Map();
        teamPlayers.forEach((player) => {
          playerById.set(player.id, player);
        });
        setTeamPlayerById(playerById);
      } else {
        console.warn("No available players found for team:", teamId);
      }

      const sets = setDocs.map((doc) => doc.toMutableJSON());
      const currentSet = sets[sets.length - 1];
      let [points, stats, events] = await Promise.all([
          db.score_points
            .find({
              selector: {
                match_id: matchId
              },
              sort: [{ created_at: "asc" }],
            })
            .exec()
            .then((docs) => docs.map((doc) => doc.toJSON())),
          db.player_stats
            .find({
              selector: {
                match_id: matchId
              },
              sort: [{ created_at: "asc" }],
            })
            .exec()
            .then((docs) => docs.map((doc) => doc.toJSON())),
            db.events
            .find({
              selector: {
                match_id: matchId
              },
              sort: [{ created_at: "asc" }],
            })
            .exec()
            .then((docs) => docs.map((doc) => doc.toJSON())),
        ]);
      let setPoints: ScorePoint[] = [];
      let setStats: PlayerStat[] = [];
      let setEvents: Event[] = [];
      if(currentSet) {
        setPoints = points.filter((point) => point.set_id === currentSet.id);
        setStats = stats.filter((stat) => stat.set_id === currentSet.id);
        setEvents = events.filter((event) => event.set_id === currentSet.id);

        // Recalculate current set score from points (in case of late sync)
        let setScore = setPoints.reduce((acc, point) => {
          if(point.home_score > acc.home) {
            acc.home = point.home_score;
          }
          if(point.away_score > acc.away) {
            acc.away = point.away_score;
          }
          return acc;
        }, { home: 0, away: 0 });
        if(setScore.home > currentSet.home_score || setScore.away > currentSet.away_score) {
          console.debug("Recalculating current set score from points:", setScore);
          currentSet.home_score = setScore.home;
          currentSet.away_score = setScore.away;
        }
      }

      setMatchState({
        match,
        currentSet: currentSet || null,
        setPoints,
        points,
        sets,
        setStats,
        stats,
        events,
        setEvents,
        score: currentSet
          ? { home: currentSet.home_score, away: currentSet.away_score }
          : { home: 0, away: 0 },
      });
      return true;
    } catch (error) {
      console.error("Failed to load match data:", error);
      if (leaveOnFailure) {
        const reason = liveLoadFailureReason(error);
        if (reason === "archived" || reason === "matchNotFound") {
          clearLastLiveMatch(window.location.pathname + window.location.search);
        }
        // Never back to the list without a word: say why.
        toast({
          variant: "destructive",
          title: t("live.left.title"),
          description: t(`live.left.reasons.${reason}`),
        });
        router.push(routes.matches());
      }
      return false;
    } finally {
      setIsLoading(false);
    }
  }, [db, matchId, router, t, searchParams, ensureScorerClaim, matchApi]);

  useEffect(() => {
    loadMatchData();
  }, [loadMatchData]);

  /**
   * After this device got scoring (forced claim, take-back, or a take-back completed in the background):
   * pulls the match again so rows the other device pushed meanwhile are here, then loads it. Scoring stays
   * blocked meanwhile, and after a failure (offline, timeout) until a retry succeeds. `refreshed`: the
   * pull is already done (the take-back did it). Returns whether the match was loaded.
   */
  const refreshAfterClaim = useCallback(
    async (refreshed?: boolean): Promise<boolean> => {
      // A second call while one runs is dropped: the running one ends in the same state (loaded, or
      // blocked with a retry), and a later call (the retry, or another background completion) starts a new refresh.
      if (!db || refreshRunning.current) return false;
      refreshRunning.current = true;
      setRefreshing(true);
      setRefreshFailed(false);
      let loaded = false;
      try {
        const pulled = refreshed ?? (await db.syncManager.refreshMatch(matchId));
        loaded = pulled && (await loadMatchData({ leaveOnFailure: false }));
      } catch (error) {
        console.warn("Refreshing the match after taking scoring failed:", error);
      } finally {
        refreshRunning.current = false;
        setRefreshing(false);
      }
      if (!loaded) {
        setRefreshFailed(true);
        toast({ variant: "destructive", title: tSync("claim.refreshFailed") });
      }
      return loaded;
    },
    [db, matchId, loadMatchData, tSync]
  );
  const refreshAfterClaimRef = useRef(refreshAfterClaim);
  useEffect(() => {
    refreshAfterClaimRef.current = refreshAfterClaim;
  }, [refreshAfterClaim]);

  useEffect(() => {
    if (!db) return;
    previousClaim.current = undefined; // another database or match: nothing seen yet
    const subscription = db.syncManager.tracked.get$().subscribe((matches) => {
      const entry = matches[matchId];
      setLostClaim(entry?.claim === "lost" ? { holder: entry.lostTo } : null);
      // A take-back completed without this page asking (an interrupted one finished on resume): the
      // screen still shows the match from before, so refresh it like after a forced claim.
      const became = claimBecameHeld(previousClaim.current, entry?.claim);
      previousClaim.current = entry?.claim;
      if (became && !ownClaimFlow.current) void refreshAfterClaimRef.current();
    });
    return () => subscription.unsubscribe();
  }, [db, matchId]);

  // Resuming an interrupted match. One attempt at a time; `resumeAfterPrompt`: the claim prompt on screen was opened
  // by it, so answering yes goes on with it. Cancelling the prompt gives the attempt up: its late answers are dropped.
  const [resuming, setResuming] = useState(false);
  const resumeRunning = useRef(false);
  const resumeAttempt = useRef(0);
  const resumeAfterPrompt = useRef(false);

  /**
   * Scoring is on this device: puts the match back in progress. Not undoable: undoing would close it again.
   * `justLoaded`: the match on screen was loaded again since the claim.
   */
  const reopenMatch = async (justLoaded: boolean) => {
    if (!db) return;
    if (await resumeInterruptedMatch(db, matchId)) {
      setMatchState((state) => (state.match ? { ...state, match: { ...state.match, status: "live" } } : state));
    } else if (!justLoaded) {
      // Resumed or finished meanwhile: show the match as it is.
      await refreshAfterClaim(true);
    }
  };

  /** Runs one step of a resume, saying so if it fails. */
  const runResume = async (step: () => Promise<void>) => {
    if (resumeRunning.current) return;
    resumeRunning.current = true;
    setResuming(true);
    try {
      await step();
    } catch (error) {
      console.error("Failed to resume the match:", error);
      toast({ variant: "destructive", title: t("live.interrupted.failed") });
    } finally {
      resumeRunning.current = false;
      setResuming(false);
    }
  };

  /** The Resume button: asks for scoring like opening a live match does, then puts the match back in progress. */
  const handleResume = () => {
    if (!db || scoringBlocked || history.isBusy()) return;
    void runResume(async () => {
      const attempt = ++resumeAttempt.current;
      const load = latestLoad.current;
      const outcome = await ensureScorerClaim(
        SERVER_CHECK_BUDGET_MS,
        () => resumeAttempt.current === attempt && latestLoad.current === load,
        (answer) => {
          // The server gave scoring while the offline prompt was waiting for an answer: no need for one any more.
          if (answer.kind !== "claimed" || !resumeAfterPrompt.current) return;
          resumeAfterPrompt.current = false;
          void runResume(reopenRefreshed);
        }
      );
      if (outcome === "prompted") resumeAfterPrompt.current = true;
      if (outcome === "ours") await reopenMatch(false);
      if (outcome === "acquired") await reopenRefreshed();
    });
  };

  /** Scoring just came to this device: the match may have changed on the server, so it is pulled again first. */
  const reopenRefreshed = async () => {
    if (await refreshAfterClaim()) await reopenMatch(true);
  };

  /** Cancelling the claim prompt on a closed match leaves it closed, on screen. */
  const cancelResume = () => {
    resumeAttempt.current += 1;
    resumeAfterPrompt.current = false;
    setClaimPrompt(null);
  };

  /**
   * Forces the claim (the "taken" dialog), then pulls the match
   * again so rows the other device pushed meanwhile are here before scoring resumes. Returns whether scoring
   * is on this device with the match loaded; if not, a prompt or the refresh alert says what is left to do.
   */
  const forceClaim = async (): Promise<boolean> => {
    if (!db) return false;
    ownClaimFlow.current = true;
    setRefreshing(true);
    try {
      let result: ClaimResult;
      try {
        result = await db.syncManager.claimMatch(matchId, true);
      } catch (error) {
        setRefreshing(false);
        if (isClaimForbidden(error)) {
          setClaimPrompt({ kind: "forbidden" });
          return false;
        }
        console.warn("Takeover failed, the server can't be reached:", error);
        setClaimPrompt({ kind: "offline" });
        return false;
      }
      if (!result.claimed) {
        setRefreshing(false);
        setClaimPrompt({ kind: "taken", holder: result.holder });
        toast({ variant: "destructive", title: tSync("claim.takeOverFailed") });
        return false;
      }
      setClaimPrompt(null);
      const loaded = await refreshAfterClaim();
      // Not loaded: the alert's retry only refreshes the match, which then offers to resume again.
      if (!loaded) resumeAfterPrompt.current = false;
      return loaded;
    } finally {
      ownClaimFlow.current = false;
    }
  };

  const handleClaimConfirm = async () => {
    if (!db || !claimPrompt) return;
    setClaimBusy(true);
    try {
      if (claimPrompt.kind === "taken") {
        if ((await forceClaim()) && resumeAfterPrompt.current) {
          resumeAfterPrompt.current = false;
          await runResume(() => reopenMatch(true));
        }
      } else {
        await db.syncManager.claimMatchOffline(matchId);
        setClaimPrompt(null);
        // A lost claim stays lost offline: say so instead of closing the prompt as if nothing happened.
        let claim: ClaimState | null | undefined;
        try {
          claim = (await db.syncManager.tracked.entry(matchId))?.claim;
        } catch (error) {
          // Unreadable: treated like the offline case, scoring goes on here.
          console.warn("Reading the claim after confirming offline scoring failed:", error);
        }
        if (offlineConfirmFollowUp(claim) === "needs-connection") {
          toast({ variant: "destructive", title: tSync("claim.takeBackNeedsConnection") });
        } else if (resumeAfterPrompt.current) {
          await runResume(() => reopenMatch(false));
        }
        resumeAfterPrompt.current = false;
      }
    } finally {
      setClaimBusy(false);
    }
  };

  /**
   * The banner, after its confirmation: takes scoring back, discarding this device's changes the
   * takeover superseded so it shows the match as the server has it. Scoring stays blocked until
   * the match is reset, refreshed and loaded again.
   */
  const handleTakeBack = async () => {
    if (!db) return;
    ownClaimFlow.current = true;
    setClaimBusy(true);
    setRefreshing(true);
    try {
      let outcome: Awaited<ReturnType<typeof db.syncManager.takeBackMatch>>;
      try {
        outcome = await db.syncManager.takeBackMatch(matchId);
      } catch (error) {
        setRefreshing(false);
        if (isClaimForbidden(error)) {
          setClaimPrompt({ kind: "forbidden" });
          return;
        }
        console.warn("Taking scoring back failed, the server can't be reached:", error);
        setClaimPrompt({ kind: "offline" });
        return;
      }
      const followUp = claimFollowUp(outcome.claim.claimed, outcome.refreshed);
      if (followUp === "not-claimed") {
        setRefreshing(false);
        toast({ variant: "destructive", title: tSync("claim.takeOverFailed") });
        return;
      }
      // The held claim may reach the subscription after this flow ended: it isn't a background completion.
      previousClaim.current = "held";
      // "reload": the take-back pulled the match, load it. "refresh-failed": the pull timed out; refreshAfterClaim
      // reports it and keeps scoring blocked until a retry succeeds.
      await refreshAfterClaim(followUp === "reload");
    } finally {
      ownClaimFlow.current = false;
      setClaimBusy(false);
    }
  };

  const onSetSetupComplete = useCallback(
    async (newSet: Set) => {
      if (!db || scoringBlocked || history.isBusy()) return;
      const command = new SetSetupCommand(matchState, newSet, db);

      try {
        const newMatchState = await history.executeCommand(command, matchState);
        setMatchState(newMatchState);
      } catch (error) {
        console.error("Failed to complete set setup:", error);
        toast({
          variant: "destructive",
          title: t("live.failedCompleteSetSetup"),
          description: t("live.failedCompleteSetSetup"),
        });
      }
    },
    [db, matchState, history, t, scoringBlocked]
  );

  const onSubstitutionRecorded = useCallback(
    async (substitution: Substitution) => {
      if (!db || scoringBlocked || history.isBusy()) return;
      const command = new SubstitutionCommand(matchState, substitution, db);

      try {
        const newMatchState = await history.executeCommand(command, matchState);

        setMatchState(newMatchState);

        const playerOut = teamPlayerById.get(substitution.player_out_id);
        const playerIn = teamPlayerById.get(substitution.player_in_id);

        toast({
          title: t("live.substitution"),
          description:
            playerOut && playerIn
              ? `#${playerOut.number} ${playerOut.name} replaced by #${playerIn.number} ${playerIn.name} at position ${substitution.position}`
              : t("matches.toast.substitutionRecordedDesc"),
        });
      } catch (error) {
        console.error("Failed to record substitution:", error);
        toast({
          variant: "destructive",
          title: t("live.failedRecordSubstitution"),
          description: t("live.failedRecordSubstitution"),
        });
      }
    },
    [db, matchState, history, teamPlayerById, t, scoringBlocked]
  );

  // Late players (an existing team member joins the match in progress). `requestLatePlayer` opens the
  // picker and resolves with the player added, or null when it is closed without adding anyone.
  const [latePlayerOpen, setLatePlayerOpen] = useState(false);
  const latePlayerRequest = useRef<((player: TeamMember | null) => void) | null>(null);

  const closeLatePlayer = useCallback((player: TeamMember | null) => {
    setLatePlayerOpen(false);
    const resolve = latePlayerRequest.current;
    latePlayerRequest.current = null;
    resolve?.(player);
  }, []);

  const requestLatePlayer = useCallback((): Promise<TeamMember | null> => {
    latePlayerRequest.current?.(null);
    setLatePlayerOpen(true);
    return new Promise((resolve) => {
      latePlayerRequest.current = resolve;
    });
  }, []);

  /** Adds the player to the managed team's roster of this match (RxDB; the match replication uploads it). Not undoable. */
  const addLatePlayer = useCallback(
    async (player: TeamMember) => {
      if (!db || scoringBlocked || !matchState.match || !managedTeam) return;
      const field =
        managedTeam.id === matchState.match.home_team_id ? "home_available_players" : "away_available_players";
      try {
        const doc = await db.matches.findOne(matchId).exec();
        if (!doc) throw new Error(t("live.matchNotFound"));
        await doc.incrementalModify((data) => ({ ...data, [field]: withLatePlayer(data[field], player.id) }));
        setTeamPlayers((players) => (players.some((p) => p.id === player.id) ? players : [...players, player]));
        setTeamPlayerById((byId) => new Map(byId).set(player.id, player));
        toast({ title: t("live.latePlayer.added", { name: player.name }) });
        closeLatePlayer(player);
      } catch (error) {
        console.error("Failed to add a late player:", error);
        toast({ variant: "destructive", title: t("live.latePlayer.addError") });
      }
    },
    [db, scoringBlocked, matchState.match, managedTeam, matchId, t, closeLatePlayer]
  );
  const onAddLatePlayer = scoringBlocked ? undefined : requestLatePlayer;
  // Scoring got blocked (claim lost, refresh) with the picker open: taps would silently do nothing, so close
  // it (state adjusted while rendering) and answer the pending request with nobody.
  if (scoringBlocked && latePlayerOpen) setLatePlayerOpen(false);
  useEffect(() => {
    if (!scoringBlocked) return;
    const resolve = latePlayerRequest.current;
    latePlayerRequest.current = null;
    resolve?.(null);
  }, [scoringBlocked]);

  const onPlayerStatRecorded = useCallback(
    async (stat: PlayerStat) => {
      if (!db || scoringBlocked || history.isBusy()) return;

      const command = new PlayerStatCommand(matchState, stat, db);
      try {
        const newMatchState = await history.executeCommand(command, matchState);
        void platform.haptics[hapticFor(matchState, newMatchState)]().catch(() => {});
        setMatchState(newMatchState);
        if (newMatchState.match!.status === "completed") {
          onMatchCompleted();
        }
      } catch (error) {
        console.error("Failed to record stat:", error);
        toast({
          variant: "destructive",
          title: t("live.failedRecordStat"),
          description: t("live.failedRecordStat"),
        });
      }
    },
    [db, matchState, history, t, scoringBlocked]
  );

  const onPointRecorded = useCallback(
    async (point: ScorePoint) => {
      if (!db || scoringBlocked || history.isBusy()) return;
      if (!matchState.currentSet || !matchState.match) return;

      const myTeam = managedTeam!.id === point.scoring_team_id;
      const command = new ScorePointCommand(matchState, point, myTeam, db);
      try {
        const newMatchState = await history.executeCommand(command, matchState);
        void platform.haptics[hapticFor(matchState, newMatchState)]().catch(() => {});
        setMatchState(newMatchState);
        if (newMatchState.match!.status === "completed") {
          onMatchCompleted();
        }
      } catch (error) {
        console.error("Failed to record point:", error);
        toast({
          variant: "destructive",
          title: t("live.failedRecordPoint"),
          description: t("live.failedRecordPoint"),
        });
      }
    },
    [db, matchState, managedTeam?.id, history, t, scoringBlocked]
  );

  const onMatchCompleted = () => {
    if (isOnline) {
      toast({
        title: t("live.matchFinished"),
        description: t("live.matchFinished"),
      });
      // router.push(routes.matchStats(matchState.match!.id, { team: managedTeam!.id }));
    } else {
      toast({
        title: t("live.matchFinished"),
        description: t("live.mustBeOnlineToViewStats"),
      });
    }
  };

  // Closing a match no team has won yet: the confirmation is kept here, so it survives turning the phone.
  const [closeOpen, setCloseOpen] = useState(false);
  // Scoring got blocked with the confirmation open: nothing may be written any more, so close it.
  if (scoringBlocked && closeOpen) setCloseOpen(false);
  const askToClose = () => {
    if (!history.isBusy()) setCloseOpen(true);
  };

  const handleCloseMatch = async () => {
    if (!db || scoringBlocked || history.isBusy()) return;
    try {
      setMatchState(await history.executeCommand(new CloseMatchCommand(matchState, db), matchState));
    } catch (error) {
      console.error("Failed to close the match:", error);
      toast({ variant: "destructive", title: t("live.close.failed") });
    }
  };

  const handleUndo = async () => {
    if (history.isBusy()) return;
    try {
      const state = await history.undo(matchState);
      setMatchState(state);

      // Compact: the user checks the score right after an undo.
      toast({ variant: "compact", title: t("live.actionUndone") });
    } catch (error) {
      console.error("Failed to undo action:", error);
      toast({
        variant: "destructive",
        title: t("live.failedUndoAction"),
        description: t("live.failedUndoAction"),
      });
    }
  };

  if (isLoading) {
    const currentStep = LOADING_STEPS[loadingStep];
    const progress = ((loadingStep + 1) / LOADING_STEPS.length) * 100;

    return (
      <div className="h-[600px] w-full flex items-center justify-center">
        <Card className="p-6 w-full max-w-md">
          <div className="space-y-6">
            <div className="text-center space-y-2">
              <div className="flex justify-center">
                <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-primary" />
              </div>
              <h3 className="font-semibold text-lg">{currentStep.label}</h3>
              <p className="text-sm text-muted-foreground">{currentStep.description}</p>
            </div>

            <div className="space-y-2">
              <div className="h-2 bg-muted rounded-full overflow-hidden">
                <div
                  className="h-full bg-primary transition-all duration-300 ease-out"
                  style={{ width: `${progress}%` }}
                />
              </div>
              <p className="text-xs text-muted-foreground text-center">
                Step {loadingStep + 1} of {LOADING_STEPS.length}
              </p>
            </div>

            <div className="flex justify-center gap-1.5">
              {LOADING_STEPS.map((_, index) => (
                <div
                  key={index}
                  className={cn(
                    "h-2 w-2 rounded-full transition-colors duration-200",
                    index <= loadingStep ? "bg-primary" : "bg-muted"
                  )}
                />
              ))}
            </div>
          </div>
        </Card>
      </div>
    );
  }

  if (!matchState.match || !homeTeam || !awayTeam) {
    return <div>{t("live.matchNotFound")}</div>;
  }

  /** What replaces the scoring controls (or the way back into an interrupted match) while scoring is blocked. */
  const renderBlocked = () => {
    if (lostClaim) {
      return (
        <TakenOverBanner holder={lostClaim.holder} busy={claimBusy} onTakeBack={() => void handleTakeBack()} />
      );
    }
    if (claimPrompt) return null;
    if (refreshing) {
      return (
        <div className="h-full flex items-center justify-center" role="status" aria-busy="true">
          <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-primary" />
        </div>
      );
    }
    if (refreshFailed) {
      return (
        <Alert variant="destructive" className="m-2 w-auto" data-testid="refresh-failed">
          <AlertDescription className="flex flex-col items-start gap-2">
            <span>{tSync("claim.refreshFailed")}</span>
            <Button size="sm" variant="outline" onClick={() => void refreshAfterClaim()} data-testid="retry-refresh">
              {tSync("badge.retry")}
            </Button>
          </AlertDescription>
        </Alert>
      );
    }
    return null;
  };

  if (matchState.match.status === "completed") {
    const interrupted = isInterruptedMatch(matchState.match);
    const { home_score, away_score } = matchState.match;
    return (
      <div className="space-y-1">
        <div className="w-full ml-auto">
          <MatchScoreDetails
            match={interrupted ? { ...matchState.match, home_score: home_score ?? 0, away_score: away_score ?? 0 } : matchState.match}
            sets={matchState.sets}
            homeTeam={homeTeam}
            awayTeam={awayTeam}
          />
        </div>

        {interrupted && (
          <InterruptedMatchPanel
            blocked={renderBlocked()}
            onUndo={undoAvailable ? () => void handleUndo() : undefined}
            onResume={handleResume}
            resuming={resuming}
          />
        )}
        {!interrupted && undoAvailable && (
          <div className="flex justify-center py-2">
            <Button variant="outline" data-testid="undo-btn" onClick={() => void handleUndo()}>
              <RotateCcw className="h-4 w-4 mr-2" />
              {t("live.cancelLastAction")}
            </Button>
          </div>
        )}

        <MVPAnalysis
          sets={matchState.sets}
          stats={matchState.stats}
          players={teamPlayers}
        />

        <div className="flex justify-center pt-4">
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="inline-block">
                  <Button
                    onClick={() => {
                      router.push(routes.matchStats(matchState.match!.id, { team: managedTeam!.id }));
                    }}
                    disabled={!isOnline}
                  >
                    <BarChart3 className="h-4 w-4 mr-2" />
                    {t("stats.title")}
                  </Button>
                </span>
              </TooltipTrigger>
              {!isOnline && (
                <TooltipContent>
                  <div className="flex items-center gap-2">
                    <WifiOff className="h-4 w-4" />
                    <span>{t("live.needInternetForStats")}</span>
                  </div>
                </TooltipContent>
              )}
            </Tooltip>
          </TooltipProvider>
        </div>

        {interrupted && (
          <ScorerClaimDialog
            prompt={claimPrompt}
            busy={claimBusy}
            onCancel={cancelResume}
            onConfirm={() => void handleClaimConfirm()}
          />
        )}
      </div>
    );
  }

  // Helper to render the panel content
  const renderPanelContent = () => {
    if (!matchState.match) return null;

    if (activePanel === "stats") {
      return (
        <PlayerPerformancePanel
          managedTeam={managedTeam!}
          stats={matchState.setStats}
          currentSet={matchState.currentSet}
          playerById={teamPlayerById}
        />
      );
    }
    if (activePanel === "events") {
      // Writes events and substitutions: not while another device holds the match, a claim prompt is open or the match is being refreshed.
      if (scoringBlocked) return null;
      return (
        <EventsPanel
          matchId={matchId}
          setId={matchState.currentSet?.id || null}
          homeTeam={homeTeam}
          awayTeam={awayTeam}
          players={teamPlayers}
          playerById={teamPlayerById}
          managedTeamId={managedTeam!.id}
          currentSet={matchState.currentSet}
          currentHomeScore={matchState.currentSet?.home_score ?? 0}
          currentAwayScore={matchState.currentSet?.away_score ?? 0}
          currentPointNumber={
            matchState.setPoints.length > 0 ? matchState.setPoints.length : undefined
          }
          currentLineup={matchState.currentSet?.current_lineup}
          onSubstitutionRecorded={onSubstitutionRecorded}
          onAddLatePlayer={onAddLatePlayer}
        />
      );
    }
    if (activePanel === "points") {
      return (
        <ScorePointsPanel
          scorePoints={matchState.setPoints}
          playerStats={matchState.setStats}
          playerById={teamPlayerById}
          currentSet={matchState.currentSet}
          homeTeam={homeTeam}
          awayTeam={awayTeam}
          managedTeamId={managedTeam!.id}
        />
      );
    }
    if (activePanel === "court" && matchState.match.match_formats) {
      return (
        <CourtDiagramPanel
          players={teamPlayers}
          currentSet={matchState.currentSet}
          matchFormat={matchState.match.match_formats}
          team={managedTeam!}
        />
      );
    }
    return null;
  };

  // Helper to render main content
  const renderMainContent = () => {
    if (!matchState.match) return null;
    if (scoringBlocked) return renderBlocked();

    if (!matchState.currentSet || matchState.currentSet.status === "completed") {
      return (
        <Card className="p-1 h-full">
          <SetSetup
            match={matchState.match}
            sets={matchState.sets}
            homeTeam={homeTeam}
            awayTeam={awayTeam}
            setNumber={matchState.currentSet ? matchState.currentSet.set_number + 1 : 1}
            players={teamPlayers}
            playerById={teamPlayerById}
            lineup={nextSet.lineup}
            onLineupChange={nextSet.changeLineup}
            servingTeamId={nextSet.servingTeamId}
            onServingTeamChange={nextSet.chooseServingTeam}
            onComplete={onSetSetupComplete}
            onAddLatePlayer={onAddLatePlayer}
            onUndo={undoAvailable ? handleUndo : undefined}
          />
        </Card>
      );
    }

    return (
      <Card className="p-1 h-full">
        <StatTracker
          onStat={onPlayerStatRecorded}
          onPoint={onPointRecorded}
          onUndo={undoAvailable ? handleUndo : undefined}
          playerById={teamPlayerById}
          opponentTeam={opponentTeam!}
          managedTeam={managedTeam!}
          match={matchState.match}
          currentSet={matchState.currentSet}
          sets={matchState.sets}
          stats={matchState.setStats}
          points={matchState.setPoints}
          score={matchState.score}
        />
      </Card>
    );
  };

  const onCloseMatch = scoringBlocked ? undefined : askToClose;

  // Calculate grid columns for desktop/tablet
  const gridTemplateColumns = showDesktopPanel
    ? [
        navExpanded ? "200px" : "48px", // Nav
        "1fr", // Panel (1/3)
        "2fr", // Main content (2/3)
      ].join(" ")
    : [
        navExpanded ? "200px" : "48px", // Nav
        "1fr", // Main content (full width)
      ].join(" ");

  return (
    <div className="h-full flex flex-col">
      {/* Row 1: Header - Full Width */}
      <div className="w-full shrink-0 flex items-start gap-1">
        <div className="flex-1 min-w-0">
          <MatchScoreDetails
            match={matchState.match}
            sets={matchState.sets}
            homeTeam={homeTeam}
            awayTeam={awayTeam}
          />
        </div>
        {!nativeApp && <SyncBadge compact />}
        {matchState.currentSet && (
          <span
            hidden
            data-testid="live-score"
            data-set-id={matchState.currentSet.id}
            data-home={matchState.score.home}
            data-away={matchState.score.away}
          />
        )}
      </div>

      <LandscapeHint matchId={matchId} />

      {/* Row 2: Content - Responsive Layout */}
      <div className="flex-1 overflow-hidden">
        {/* Desktop/Tablet: Grid Layout - Hidden in landscape mobile mode */}
        <div
          className={cn(
            "h-full gap-2 p-1 transition-all duration-300 ease-in-out",
            isLandscape ? "hidden" : "hidden md:grid"
          )}
          style={{ gridTemplateColumns }}
        >
          {/* Column 1: Nav - No scroll */}
          <nav className="h-full overflow-hidden">
            <LiveMatchSidebar
              activePanel={activePanel}
              onPanelChange={setActivePanel}
              showPanel={showDesktopPanel}
              onTogglePanel={() => setShowDesktopPanel(!showDesktopPanel)}
              navExpanded={navExpanded}
              onToggleNav={() => setNavExpanded(!navExpanded)}
              onCollapse={() => {
                setShowDesktopPanel(false);
                setNavExpanded(false);
              }}
              onCloseMatch={onCloseMatch}
            />
          </nav>

          {/* Column 2: Panel (conditional) - Internal scrolling */}
          {showDesktopPanel && (
            <aside className="h-full overflow-hidden border-l" data-testid="live-panel">
              <div className="h-full overflow-y-auto live-match-scroll">
                {renderPanelContent()}
              </div>
            </aside>
          )}

          {/* Column 3: Main Content - Independent scrolling */}
          <main className="h-full overflow-hidden">
            <div className="h-full overflow-y-auto live-match-scroll">
              {renderMainContent()}
            </div>
          </main>
        </div>

        {/* Mobile: Flex Layout + Drawer - Also show in landscape mode */}
        <div className={cn(
          "flex flex-col h-full",
          isLandscape ? "flex" : "md:hidden"
        )}>
          {/* Mobile Nav: Show horizontal icons, or vertical sidebar in landscape */}
          {isLandscape ? (
            <div className="flex h-full">
              {/* Landscape: Vertical sidebar on left */}
              <nav className="shrink-0 border-r h-full">
                <LiveMatchSidebar
                  activePanel={activePanel}
                  onPanelChange={setActivePanel}
                  showPanel={showMobileDrawer}
                  onTogglePanel={() => setShowMobileDrawer(!showMobileDrawer)}
                  isMobile={false}
                  isLandscape={true}
                  onCloseMatch={onCloseMatch}
                />
              </nav>

              {/* Landscape: Main Content */}
              <main className="flex-1 overflow-hidden p-1">
                <div className="h-full overflow-y-auto live-match-scroll">
                  {renderMainContent()}
                </div>
              </main>

              {/* Landscape: Panel Drawer */}
              <Sheet open={showMobileDrawer} onOpenChange={setShowMobileDrawer}>
                <SheetContent
                  side="right"
                  className="w-[70%] overflow-hidden flex flex-col"
                  title={t("live.matchPanel")}
                >
                  <div className="flex-1 overflow-y-auto live-match-scroll">
                    {renderPanelContent()}
                  </div>
                </SheetContent>
              </Sheet>
            </div>
          ) : (
            <>
              {/* Portrait: Horizontal nav */}
              <nav className="shrink-0 border-b">
                <LiveMatchSidebar
                  activePanel={activePanel}
                  onPanelChange={setActivePanel}
                  showPanel={showMobileDrawer}
                  onTogglePanel={() => setShowMobileDrawer(!showMobileDrawer)}
                  isMobile={true}
                  onCloseMatch={onCloseMatch}
                />
              </nav>

              {/* Portrait: Main Content */}
              <main className="flex-1 overflow-hidden p-2">
                <div className="h-full overflow-y-auto live-match-scroll">
                  {renderMainContent()}
                </div>
              </main>

              {/* Portrait: Panel Drawer */}
              <Sheet open={showMobileDrawer} onOpenChange={setShowMobileDrawer}>
                <SheetContent
                  side="right"
                  className="w-[85%] overflow-hidden flex flex-col"
                  title={t("live.matchPanel")}
                >
                  <div className="flex-1 overflow-y-auto live-match-scroll">
                    {renderPanelContent()}
                  </div>
                </SheetContent>
              </Sheet>
            </>
          )}
        </div>
      </div>

      <ScorerClaimDialog
        prompt={claimPrompt}
        busy={claimBusy}
        onCancel={() => router.push(routes.matches())}
        onConfirm={() => void handleClaimConfirm()}
      />

      <CloseMatchDialog
        open={closeOpen}
        onOpenChange={setCloseOpen}
        state={matchState}
        homeName={homeTeam.name}
        awayName={awayTeam.name}
        onConfirm={() => void handleCloseMatch()}
      />

      {managedTeam && (
        <LatePlayerDialog
          open={latePlayerOpen}
          onOpenChange={(open) => !open && closeLatePlayer(null)}
          teamId={managedTeam.id}
          rosterIds={teamPlayers.map((player) => player.id)}
          onAdd={addLatePlayer}
        />
      )}
    </div>
  );
}

function LiveMatchPageRoute() {
  const matchId = useRouteId();
  if (!matchId) notFound();
  return <LiveMatchPage key={matchId} matchId={matchId} />;
}

export default function Page() {
  return (
    <Suspense fallback={<LoadingPage />}>
      <LiveMatchPageRoute />
    </Suspense>
  );
}
