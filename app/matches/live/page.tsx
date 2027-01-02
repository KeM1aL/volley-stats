"use client";

import { Suspense, useEffect, useRef, useState, useCallback, useMemo } from "react";
import { filter } from "rxjs";
import { notFound, useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useLocalDb } from "@/components/providers/local-database-provider";
import { LiveMatchHeader } from "@/components/matches/live/live-match-header";
import { ScoreBoard } from "@/components/matches/live/score-board";
import { StatTracker } from "@/components/matches/live/stat-tracker";
import { Button } from "@/components/ui/button";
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
import type { MatchState, RecordWrite } from "@/lib/commands/command";
import {
  CloseMatchCommand,
  PlayerStatCommand,
  ScorePointCommand,
  SetSetupCommand,
  SubstitutionCommand,
} from "@/lib/commands/match-commands";
import { useAskIfReplaced } from "@/hooks/use-ask-if-replaced";
import { useOnlineStatus } from "@/hooks/use-online-status";
import { useSyncStatus } from "@/hooks/use-sync-status";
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
import { ScoreChoiceDialog } from "@/components/sync/score-choice-dialog";
import { TakenOverBanner } from "@/components/sync/taken-over-banner";
import { TwoScoresBanner } from "@/components/sync/two-scores-banner";
import { OtherAccountNotice } from "@/components/sync/other-account-notice";
import type { Chosen } from "@/components/sync/score-choice";
import { UnfinishedNotice } from "@/components/sync/unfinished-notice";
import { LatePlayerDialog } from "@/components/matches/live/late-player-dialog";
import { CloseMatchDialog } from "@/components/matches/live/close-match-dialog";
import { InterruptedMatchPanel } from "@/components/matches/live/interrupted-match-panel";
import { isInterruptedMatch } from "@/lib/matches/interrupted";
import { resumeInterruptedMatch } from "@/lib/matches/resume-match";
import { readMatchState } from "@/lib/matches/live-score-state";
import { withLatePlayer } from "@/lib/matches/late-players";
import { homeAndAwayTeams } from "@/lib/matches/match-teams";
import { clearLastLiveMatch, saveLastLiveMatch } from "@/lib/matches/last-live-match";
import { useBeforeUnloadWhenUnsent, useMatchUnsentCount } from "@/hooks/use-unsent-guard";
import { useLeaveGuard } from "@/components/providers/leave-guard-provider";
import { WriteRefusedError } from "@/lib/rxdb/sync/errors";
import { isClaimForbidden } from "@/lib/rxdb/sync/scorer-claim";
import {
  offlineConfirmFollowUp,
  promptAfterClaim,
  type ClaimAnswer,
  type ClaimPrompt,
} from "@/lib/rxdb/sync/claim-flow";
import type { SyncManager } from "@/lib/rxdb/sync/manager";
import type { ClaimState, TrackedMatch } from "@/lib/rxdb/sync/tracked-matches";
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

  const userId = useAuth().user?.id;
  // Scoring device (spec section 7): a prompt blocks scoring until answered; a lost claim makes the page read-only.
  const [claimPrompt, setClaimPrompt] = useState<ClaimPrompt | null>(null);
  const [claimBusy, setClaimBusy] = useState(false);
  const [tracked, setTracked] = useState<TrackedMatch | null>(null);
  const lost = tracked?.claim === "lost";
  // Scored here and on another device: this one goes on recording, and nothing is sent until a person chooses.
  const twoScores = tracked?.claim === "two-scores" && tracked.userId === userId;
  // By itself once, each time the match gets there or is opened there; then when the person asks for it.
  const [choosing, setChoosing] = useState<"by-itself" | "asked" | null>(null);
  const [wasTwoScores, setWasTwoScores] = useState(false);
  if (twoScores !== wasTwoScores && tracked?.claim !== "settling") {
    setWasTwoScores(twoScores);
    setChoosing(twoScores ? "by-itself" : null);
  }
  // Asked and read here once: the banner is on the page twice (desktop and mobile panels).
  const replaced = !!tracked?.replaced;
  useAskIfReplaced(matchId, lost && !replaced);
  // The match on this device is being replaced by the server's record.
  const settling = tracked?.claim === "settling";
  // The last try to finish that failed.
  const [refreshFailed, setRefreshFailed] = useState(false);
  // Something of the match was recorded with another account and isn't sent, or chosen: that account settles it.
  const otherAccount = !!useSyncStatus()?.matches.some((match) => match.matchId === matchId && match.otherAccount);
  const scoringBlocked = otherAccount || lost || settling || !!claimPrompt || claimBusy;
  const undoAvailable = !scoringBlocked && history.canUndo(matchState);
  const unsentCount = useMatchUnsentCount(matchId);
  useBeforeUnloadWhenUnsent(unsentCount > 0);
  // In-app navigation asks first while a match in progress is on screen (finished matches leave freely).
  const guardActive = !isLoading && !!matchState.match && matchState.match.status !== "completed";
  useLeaveGuard({ active: guardActive, unsentCount });
  useKeepAwake(!!matchState.match && matchState.match.status !== "completed");
  // The home page and the offline screens offer the match again while it is in progress.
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
   * Asks for scoring, waiting `budgetMs` at most: the match on this device is then up to date, or the person is asked.
   * `isCurrent`: whether the load (or the resume) that asked is still the page's latest; a late answer to another one is
   * dropped. `onScoring`: called once this device may score and the person has nothing to answer.
   */
  const ensureScorerClaim = useCallback(async (budgetMs: number, isCurrent: () => boolean, onScoring?: () => Promise<void>) => {
    if (!db) return;
    const currentClaim = () => db.syncManager.claimOf(matchId, SERVER_CHECK_BUDGET_MS);
    // Not with two scores: the choice comes first.
    const goOn = async (claim: ClaimState | null) => {
      if (claim === "held" || claim === "pending-force") await onScoring?.();
    };
    let askedOffline = false;
    if (navigator.onLine) {
      const asking = askToScore(db.syncManager, matchId);
      const answer = await settleWithin(asking, budgetMs);
      if (answer === "timeout") {
        asking
          .then(async (lateAnswer) => {
            const claim = await currentClaim();
            if (!isCurrent()) return;
            setClaimPrompt((prompt) => promptAfterClaim(lateAnswer, prompt, claim));
            // Without the question on screen, it went on already.
            if (askedOffline && lateAnswer.kind === "claimed") await goOn(claim);
          })
          .catch((error) => console.warn("Reading the claim after a late answer failed:", error));
      } else if (answer.kind !== "unreachable") {
        const claim = await currentClaim();
        setClaimPrompt((prompt) => promptAfterClaim(answer, prompt, claim));
        if (answer.kind === "claimed") await goOn(claim);
        return;
      }
    }
    const claim = await currentClaim();
    askedOffline = claim === null;
    if (askedOffline) setClaimPrompt({ kind: "offline" });
    if (claim === "settling") setRefreshFailed(true);
    await goOn(claim);
  }, [db, matchId]);

  // Counts the loads, and the resumes given up: only the latest one, on a page still open, may act on a late answer.
  const latestLoad = useRef(0);
  useEffect(
    () => () => {
      latestLoad.current += 1;
    },
    []
  );

  // Whether the claim prompt, if there is one, comes from the Resume button.
  const resumeAsked = useRef(false);

  const teamId = searchParams.get("team");

  /**
   * Shows the match as it is stored on this device: after loading it, and each time it changed otherwise than by an
   * action of this screen (settled, or scored in another tab).
   */
  const readAndShowMatch = useCallback(async () => {
    if (!db) return;
    const state = await readMatchState(db, matchId);
    if (!state) throw new LiveLoadError("matchNotFound");
    const { match } = state;
    // Right after sign-in the format and teams may still be downloading: wait for them (not offline).
    await db.syncManager.awaitReferenceRows(
      { match_formats: [match.match_format_id], teams: [match.home_team_id, match.away_team_id] },
      referenceDataWaitMs(navigator.onLine)
    );
    const [formatDoc, teamDocs] = await Promise.all([
      db.match_formats.findOne(match.match_format_id).exec(),
      db.teams.findByIds([match.home_team_id, match.away_team_id]).exec(),
    ]);
    const teams = homeAndAwayTeams(match, teamDocs);
    if (!formatDoc || !teams) throw new LiveLoadError("dataMissing");
    if (teamId !== match.home_team_id && teamId !== match.away_team_id) throw new LiveLoadError("teamNotInMatch");
    const home = teams.home.toJSON();
    const away = teams.away.toJSON();
    const isHome = teamId === home.id;
    const playerIds = isHome ? match.home_available_players : match.away_available_players;
    const playerDocs = await db.team_members.findByIds(playerIds as string[]).exec();
    const players = [...playerDocs.values()].map((doc) => doc.toJSON());

    setHomeTeam(home);
    setAwayTeam(away);
    setManagedTeam(isHome ? home : away);
    setOpponentTeam(isHome ? away : home);
    setTeamPlayers(players);
    setTeamPlayerById(new Map(players.map((player) => [player.id, player])));
    setMatchState({ ...state, match: { ...match, match_formats: formatDoc.toMutableJSON() as MatchFormat } });

    if (match.status !== "completed") resumeAsked.current = false;
    else if (!resumeAsked.current) {
      // Ended elsewhere since the prompt was opened: nothing to ask any more, and a late answer has nothing to change.
      latestLoad.current += 1;
      setClaimPrompt(null);
    }
  }, [db, matchId, teamId]);

  // One at a time: the last one asked for reads last, so an older reading never replaces a newer one on screen.
  const showing = useRef<Promise<void>>(Promise.resolve());
  const showMatch = useCallback((): Promise<void> => {
    showing.current = showing.current.then(readAndShowMatch, readAndShowMatch);
    return showing.current;
  }, [readAndShowMatch]);

  /**
   * Opens the match: brings it to this device, asks for scoring, which may replace what this device had, and only then
   * shows it. On failure the page is left for the match list with a toast that says why.
   */
  const loadMatchData = useCallback(async () => {
    if (!db) return;
    const load = ++latestLoad.current;

    try {
      setIsLoading(true);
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
      const matchDoc = await db.matches.findOne(matchId).exec();
      if (!matchDoc) {
        throw new LiveLoadError(missingMatchReason({ online, synced }));
      }
      if (matchDoc.status !== "completed") {
        await ensureScorerClaim(claimBudgetMs, () => latestLoad.current === load);
      }

      setLoadingStep(2);
      await showMatch();
    } catch (error) {
      console.error("Failed to load match data:", error);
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
    } finally {
      setIsLoading(false);
    }
  }, [db, matchId, teamId, router, t, ensureScorerClaim, matchApi, showMatch]);

  useEffect(() => {
    loadMatchData();
  }, [loadMatchData]);

  useEffect(() => {
    if (!db) return;
    const { tracked: trackedMatches, settled$ } = db.syncManager;
    const subscription = trackedMatches.get$().subscribe((matches) => setTracked(matches[matchId] ?? null));
    // Whatever settled the match (this page, or the sync by itself): the screen may show the record that was replaced.
    subscription.add(
      settled$.pipe(filter((settlement) => settlement.matchId === matchId)).subscribe(({ rewritten }) => {
        setRefreshFailed(false);
        if (rewritten) showMatch().catch((error) => console.warn("Showing the settled match failed:", error));
      })
    );
    return () => subscription.unsubscribe();
  }, [db, matchId, showMatch]);

  /** Nobody scores the match as it is here now: this device asks for it, as when it opens the match. */
  const askIfNobodyScores = async () => {
    if (!db) return;
    const [entry, match] = await Promise.all([db.syncManager.tracked.entry(matchId), db.matches.findOne(matchId).exec()]);
    if (entry?.claim !== null || match?.status === "completed") return;
    const load = latestLoad.current;
    await ensureScorerClaim(SERVER_CHECK_BUDGET_MS, () => latestLoad.current === load);
  };

  /**
   * Takes scoring from the other device (the "taken" dialog, the banner), or goes on with what stopped half way.
   * Returns whether the match on screen may be scored here now.
   */
  const takeScoring = async (): Promise<boolean> => {
    if (!db) return false;
    setClaimBusy(true);
    setRefreshFailed(false);
    try {
      const followUp = await db.syncManager.takeScoring(matchId);
      if (followUp === "not-claimed") {
        toast({ variant: "destructive", title: tSync("claim.takeOverFailed") });
        return false;
      }
      setClaimPrompt(null);
      if (followUp === "two-scores") {
        setChoosing("asked");
        return false;
      }
      if (followUp === "refresh-failed") {
        setRefreshFailed(true);
        toast({ variant: "destructive", title: tSync("claim.refreshFailed") });
        return false;
      }
      await showMatch();
      await askIfNobodyScores();
      return true;
    } catch (error) {
      if (isClaimForbidden(error)) {
        setClaimPrompt({ kind: "forbidden" });
        return false;
      }
      console.warn("Taking scoring failed, the server can't be reached:", error);
      setClaimPrompt({ kind: "offline" });
      return false;
    } finally {
      setClaimBusy(false);
    }
  };

  /** The score choice ended: the match on this device is settled, and shown again if it changed (see `settled$`). */
  const onChoiceOver = async (chosen: Chosen | null) => {
    setChoosing(null);
    if (chosen === "put-aside") {
      toast({ title: tSync("choice.goneAside"), description: tSync("choice.goneAsideDetails") });
      router.push(routes.matches());
      return;
    }
    if (chosen) toast({ title: tSync("choice.kept"), description: tSync("choice.keptDetails") });
    await askIfNobodyScores();
  };

  /**
   * The "offline" dialog: scores here without knowing who else does; the match is settled once the server answers.
   * Returns whether it may be scored here now.
   */
  const scoreOffline = async (): Promise<boolean> => {
    if (!db) return false;
    setClaimBusy(true);
    try {
      await db.syncManager.claimMatchOffline(matchId);
      const claim = (await db.syncManager.tracked.entry(matchId))?.claim;
      setClaimPrompt(null);
      // Still not this device's to score: say so instead of closing the prompt as if nothing happened.
      const needsConnection = offlineConfirmFollowUp(claim) === "needs-connection";
      if (needsConnection) toast({ variant: "destructive", title: tSync("claim.takeBackNeedsConnection") });
      // The match may have reached this device while the question was on screen.
      await showMatch();
      return !needsConnection;
    } finally {
      setClaimBusy(false);
    }
  };

  /** The one way this page writes the match (SyncManager.record): refused when this device or this screen may not. */
  const record = useCallback<RecordWrite>(
    (displayed, write) => {
      if (!db) throw new Error("the local database is not open");
      return db.syncManager.record(matchId, displayed, write);
    },
    [db, matchId]
  );

  /**
   * Says why SyncManager.record refused an action; false for any other error. A screen behind the match stored on this
   * device is brought up to it.
   */
  const explainRefusal = useCallback(
    async (error: unknown): Promise<boolean> => {
      if (!(error instanceof WriteRefusedError)) return false;
      const behind = error.reason === "screen-behind";
      if (behind) await showMatch().catch((failed) => console.warn("Showing the stored match failed:", failed));
      toast({ variant: "destructive", title: tSync(behind ? "claim.screenReloaded" : "claim.notRecorded") });
      return true;
    },
    [showMatch, tSync]
  );

  const onSetSetupComplete = useCallback(
    async (newSet: Set) => {
      if (!db || scoringBlocked || history.isBusy()) return;
      const command = new SetSetupCommand(matchState, newSet, db);

      try {
        const newMatchState = await history.executeCommand(command, matchState, record);
        setMatchState(newMatchState);
      } catch (error) {
        if (await explainRefusal(error)) return;
        console.error("Failed to complete set setup:", error);
        toast({
          variant: "destructive",
          title: t("live.failedCompleteSetSetup"),
          description: t("live.failedCompleteSetSetup"),
        });
      }
    },
    [db, matchState, history, record, explainRefusal, t, scoringBlocked]
  );

  const onSubstitutionRecorded = useCallback(
    async (substitution: Substitution) => {
      if (!db || scoringBlocked || history.isBusy()) return;
      const command = new SubstitutionCommand(matchState, substitution, db);

      try {
        const newMatchState = await history.executeCommand(command, matchState, record);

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
        if (await explainRefusal(error)) return;
        console.error("Failed to record substitution:", error);
        toast({
          variant: "destructive",
          title: t("live.failedRecordSubstitution"),
          description: t("live.failedRecordSubstitution"),
        });
      }
    },
    [db, matchState, history, record, explainRefusal, teamPlayerById, t, scoringBlocked]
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
        await record(matchState, async () => {
          const doc = await db.matches.findOne(matchId).exec(true);
          await doc.incrementalModify((data) => ({ ...data, [field]: withLatePlayer(data[field], player.id) }));
        });
        setTeamPlayers((players) => (players.some((p) => p.id === player.id) ? players : [...players, player]));
        setTeamPlayerById((byId) => new Map(byId).set(player.id, player));
        toast({ title: t("live.latePlayer.added", { name: player.name }) });
        closeLatePlayer(player);
      } catch (error) {
        if (await explainRefusal(error)) return;
        console.error("Failed to add a late player:", error);
        toast({ variant: "destructive", title: t("live.latePlayer.addError") });
      }
    },
    [db, scoringBlocked, matchState, managedTeam, matchId, record, explainRefusal, t, closeLatePlayer]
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

  const onEventRecorded = useCallback(
    async (event: Event) => {
      if (!db || scoringBlocked) return false;
      try {
        await record(matchState, () => db.events.insert(event));
        return true;
      } catch (error) {
        if (await explainRefusal(error)) return false;
        throw error;
      }
    },
    [db, matchState, record, explainRefusal, scoringBlocked]
  );

  const onPlayerStatRecorded = useCallback(
    async (stat: PlayerStat) => {
      if (!db || scoringBlocked || history.isBusy()) return;

      const command = new PlayerStatCommand(matchState, stat, db);
      try {
        const newMatchState = await history.executeCommand(command, matchState, record);
        void platform.haptics[hapticFor(matchState, newMatchState)]().catch(() => {});
        setMatchState(newMatchState);
        if (newMatchState.match!.status === "completed") {
          onMatchCompleted();
        }
      } catch (error) {
        if (await explainRefusal(error)) return;
        console.error("Failed to record stat:", error);
        toast({
          variant: "destructive",
          title: t("live.failedRecordStat"),
          description: t("live.failedRecordStat"),
        });
      }
    },
    [db, matchState, history, record, explainRefusal, t, scoringBlocked]
  );

  const onPointRecorded = useCallback(
    async (point: ScorePoint) => {
      if (!db || scoringBlocked || history.isBusy()) return;
      if (!matchState.currentSet || !matchState.match) return;

      const myTeam = managedTeam!.id === point.scoring_team_id;
      const command = new ScorePointCommand(matchState, point, myTeam, db);
      try {
        const newMatchState = await history.executeCommand(command, matchState, record);
        void platform.haptics[hapticFor(matchState, newMatchState)]().catch(() => {});
        setMatchState(newMatchState);
        if (newMatchState.match!.status === "completed") {
          onMatchCompleted();
        }
      } catch (error) {
        if (await explainRefusal(error)) return;
        console.error("Failed to record point:", error);
        toast({
          variant: "destructive",
          title: t("live.failedRecordPoint"),
          description: t("live.failedRecordPoint"),
        });
      }
    },
    [db, matchState, managedTeam?.id, history, record, explainRefusal, t, scoringBlocked]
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
      setMatchState(await history.executeCommand(new CloseMatchCommand(matchState, db), matchState, record));
    } catch (error) {
      if (await explainRefusal(error)) return;
      console.error("Failed to close the match:", error);
      toast({ variant: "destructive", title: t("live.close.failed") });
    }
  };

  const interrupted = !!matchState.match && isInterruptedMatch(matchState.match);
  const [resuming, setResuming] = useState(false);

  /** Scoring is on this device: puts the match back in progress, and on screen as this device has it now. */
  const reopenMatch = async (isCurrent: () => boolean) => {
    if (!db || !isCurrent()) return;
    setResuming(true);
    try {
      await resumeInterruptedMatch(db, matchId, record);
      await showMatch();
    } catch (error) {
      if (await explainRefusal(error)) return;
      console.error("Failed to resume the match:", error);
      toast({ variant: "destructive", title: t("live.interrupted.failed") });
    } finally {
      setResuming(false);
    }
  };

  /** The Resume button: asks for scoring like opening a match in progress does, then puts this one back in progress. */
  const handleResume = async () => {
    if (!db || scoringBlocked || resuming) return;
    const load = latestLoad.current;
    const isCurrent = () => latestLoad.current === load;
    // Recorded beside the other score, like any action, until a person chooses.
    if (twoScores) return reopenMatch(isCurrent);
    setResuming(true);
    resumeAsked.current = true;
    try {
      await ensureScorerClaim(SERVER_CHECK_BUDGET_MS, isCurrent, () => reopenMatch(isCurrent));
    } finally {
      setResuming(false);
    }
  };

  /** Cancelling the claim prompt leaves a match in progress; a closed one stays on screen, closed. */
  const cancelClaim = () => {
    if (!interrupted) return router.push(routes.matches());
    latestLoad.current += 1;
    resumeAsked.current = false;
    setClaimPrompt(null);
  };

  /** The claim prompt answered yes: goes on with the Resume button when it opened the prompt. */
  const confirmClaim = async () => {
    const reopens = resumeAsked.current;
    // The answer given here is the one that counts, not a late one of the server.
    if (reopens) latestLoad.current += 1;
    const load = latestLoad.current;
    const isOurs = await (claimPrompt?.kind === "taken" ? takeScoring() : scoreOffline());
    if (isOurs && reopens) await reopenMatch(() => latestLoad.current === load);
  };

  const handleUndo = async () => {
    if (history.isBusy()) return;
    try {
      const state = await history.undo(matchState, record);
      setMatchState(state);

      // Compact: the user checks the score right after an undo.
      toast({ variant: "compact", title: t("live.actionUndone") });
    } catch (error) {
      if (await explainRefusal(error)) return;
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

  // What keeps this device from scoring, above the final score or instead of the scoring controls.
  const renderClaimNotice = () => {
    if (otherAccount) return <OtherAccountNotice />;
    if (claimBusy) {
      return (
        <div className="h-full flex items-center justify-center" role="status" aria-busy="true">
          <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-primary" />
        </div>
      );
    }
    if (settling) return <UnfinishedNotice failed={refreshFailed} onRetry={() => void takeScoring()} />;
    if (lost) {
      const state = replaced ? "replaced" : "taken-over";
      return <TakenOverBanner holder={tracked.lostTo} state={state} onTakeBack={() => void takeScoring()} />;
    }
    return null;
  };
  // Doesn't keep this device from scoring: shown above everything else.
  const twoScoresNotice = twoScores && <TwoScoresBanner onOpen={() => setChoosing("asked")} />;

  const claimDialog = choosing && db ? (
    <ScoreChoiceDialog
      matchId={matchId}
      manager={db.syncManager}
      byItself={choosing === "by-itself"}
      onLater={() => {
        setChoosing(null);
        setRefreshFailed(settling);
      }}
      onOver={(chosen) => void onChoiceOver(chosen)}
    />
  ) : (
    <ScorerClaimDialog
      prompt={otherAccount ? null : claimPrompt}
      busy={claimBusy}
      onCancel={cancelClaim}
      onConfirm={() => void confirmClaim()}
    />
  );

  if (matchState.match.status === "completed") {
    const claimNotice = renderClaimNotice();
    const { home_score, away_score } = matchState.match;
    return (
      <div className="space-y-1">
        {twoScoresNotice}
        {claimNotice}
        {claimDialog}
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
            blocked={!!claimNotice}
            onUndo={undoAvailable ? () => void handleUndo() : undefined}
            onResume={() => void handleResume()}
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
          onEventRecorded={onEventRecorded}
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
    const notice = renderClaimNotice();
    if (notice) return notice;
    if (claimPrompt) return null;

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
      {twoScoresNotice}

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

      {claimDialog}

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
