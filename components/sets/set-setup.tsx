"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { RotateCcw, Users } from "lucide-react";
import { useLocalDb } from "@/components/providers/local-database-provider";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { PlayerPosition, PlayerRole } from "@/lib/enums";
import { toast } from "@/hooks/use-toast";
import { Match, TeamMember, Set, Team } from "@/lib/types";
import {
  FIELD_ROLES,
  SetLineup,
  emptyPositions,
  existingPositions,
  placePlayer,
  positionsMissingRole,
  roleAt,
  rotateLineup,
  setLibero,
  setRole,
  toPlayerRoles,
} from "@/lib/matches/set-lineup";
import { CourtDiagram } from "../matches/live/court-diagram";
import { PlayerSelector } from "../matches/live/player-selector";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/card";
import { cn } from "@/lib/utils";

/** Value of the libero select "None" item (an item value can not be empty). */
const NO_LIBERO = "none";

type SetSetupProps = {
  match: Match;
  sets: Set[];
  players: TeamMember[];
  playerById: Map<string, TeamMember>;
  homeTeam: Team;
  awayTeam: Team;
  setNumber: number;
  lineup: SetLineup;
  /** Changes the lineup from what it is when the change applies, not from the one displayed. */
  onLineupChange: (change: (lineup: SetLineup) => SetLineup) => void;
  /** The team chosen to serve first, or null. Only asked at the first and the deciding set. */
  servingTeamId: string | null;
  onServingTeamChange: (teamId: string) => void;
  onComplete: (set: Set) => Promise<void>;
  onAddLatePlayer?: () => Promise<TeamMember | null>;
  /** Undoes the last action, usually the point that ended the previous set. Absent when there is nothing to undo. */
  onUndo?: () => Promise<void>;
};

export function SetSetup({
  match,
  sets,
  players,
  playerById,
  homeTeam,
  awayTeam,
  setNumber,
  lineup,
  onLineupChange,
  servingTeamId,
  onServingTeamChange,
  onComplete,
  onAddLatePlayer,
  onUndo,
}: SetSetupProps) {
  const t = useTranslations("matches");
  const tp = useTranslations("players");
  const te = useTranslations("enums");
  const tc = useTranslations("common");
  const [selectedPosition, setSelectedPosition] =
    useState<PlayerPosition | null>(null);
  const [isLoading, setIsLoading] = useState(false);

  // Same number as in ScorePointCommand, which plays this set to point_final_set.
  const decidingSet = setNumber === match.match_formats!.sets_to_win * 2 - 1;
  const asksServingTeam = setNumber === 1 || decidingSet;
  const setName =
    setNumber > 1 && decidingSet
      ? t("sets.tieBreak")
      : ([
          t("sets.firstSet"),
          t("sets.secondSet"),
          t("sets.thirdSet"),
          t("sets.fourthSet"),
        ][setNumber - 1] ?? t("live.set", { number: setNumber }));

  const existing = existingPositions(match.match_formats?.format);
  const missingRole = positionsMissingRole(lineup, existing);
  const selectedPlayerId = selectedPosition
    ? lineup.positions[selectedPosition]
    : undefined;
  const selectedPlayer = selectedPlayerId
    ? (playerById.get(selectedPlayerId) ?? null)
    : null;
  const selectedRole = selectedPosition ? roleAt(lineup, selectedPosition) : null;
  const selectedRoleMissing =
    selectedPosition !== null && !!selectedPlayerId && !selectedRole;

  const handleSelectPlayer = (player: TeamMember) => {
    if (!selectedPosition) return;
    onLineupChange((prev) =>
      // Picking the player already here again must not reset a role chosen by hand
      prev.positions[selectedPosition] === player.id
        ? prev
        : placePlayer(prev, selectedPosition, player.id, player.position)
    );
  };

  const handleSelectPosition = (position: PlayerPosition | null) => {
    setSelectedPosition(position);
  };

  const handleComplete = async () => {
    if (emptyPositions(lineup, existing).length > 0) {
      toast({
        variant: "destructive",
        title: tc("errors.generalError"),
        description: t("sets.allPositionsMustBeSpecified"),
      });
      setIsLoading(false);
      return;
    }
    if (missingRole.length > 0) {
      toast({
        variant: "destructive",
        title: tc("errors.generalError"),
        description: t("sets.rolesMissing", {
          positions: missingRole.map((position) => position.toUpperCase()).join(", "),
        }),
      });
      return;
    }
    if (asksServingTeam && !servingTeamId) {
      toast({
        variant: "destructive",
        title: tc("errors.generalError"),
        description: t("sets.servingTeamMustBeSpecified"),
      });
      setIsLoading(false);
      return;
    }
    let setServerTeamId = servingTeamId;
    if (!setServerTeamId) {
      if (sets[sets.length - 1].first_server_team_id === homeTeam.id) {
        setServerTeamId = awayTeam.id;
      } else {
        setServerTeamId = homeTeam.id;
      }
    }
    const playerRoles = toPlayerRoles(lineup, existing);
    const effectiveLineup = Object.fromEntries(
      existing.map((position) => [position, lineup.positions[position]!])
    ) as Record<PlayerPosition, string>;

    // Save lineups and start the set
    const set: Set = {
      id: crypto.randomUUID(),
      match_id: match.id,
      set_number: setNumber,
      home_score: 0,
      away_score: 0,
      status: "live",
      first_server_team_id: setServerTeamId,
      server_team_id: setServerTeamId,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      first_lineup: effectiveLineup,
      current_lineup: effectiveLineup,
      player_roles: playerRoles,
    };
    try {
      await onComplete(set);
    } catch (error) {
      console.error("Failed to start set:", error);
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div data-testid="set-setup" className="space-y-6">
      <div>
        <div className="flex flex-wrap items-center justify-between gap-2 mb-2 md:mb-4">
          <h2 className="text-lg font-semibold">{t("sets.setupTitle", { name: setName })}</h2>
          {onUndo && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="undo-btn"
              onClick={() => void onUndo()}
            >
              <RotateCcw className="h-4 w-4 mr-2" />
              {t("live.cancelLastAction")}
            </Button>
          )}
        </div>
        <div className="space-y-2">
          {asksServingTeam && (
            <div className="grid grid-cols-1 gap-4">
              <div>
                <Label>{t("sets.selectServingTeam")}</Label>
                <Select value={servingTeamId ?? ""} onValueChange={onServingTeamChange}>
                  <SelectTrigger data-testid="serving-team-select">
                    <SelectValue placeholder={t("sets.selectServingTeam")} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={homeTeam.id}>{homeTeam.name}</SelectItem>
                    <SelectItem value={awayTeam.id}>{awayTeam.name}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
          )}
          <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
              <div className={cn("md:col-span-2 w-full max-w-2xl", selectedPosition ? "" : "md:col-start-2")}>
                <CourtDiagram
                  players={players}
                  playerById={playerById}
                  lineup={lineup.positions}
                  invalidPositions={missingRole}
                  matchFormat={match.match_formats!}
                  onSelect={handleSelectPosition}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="lg"
                  className="mt-2 w-full"
                  data-testid="rotate-players-btn"
                  onClick={() => onLineupChange((prev) => rotateLineup(prev, match.match_formats?.format))}
                >
                  <Users />
                  {t("court.rotatePlayers")}
                </Button>
            </div>

            {selectedPosition && (
              <Card className="p-1 space-y-2 border-indigo-500 col-span-2">
                <PlayerSelector
                  players={players.filter((player) =>
                    Object.entries(lineup.positions).every(
                      ([key, value]) =>
                        key === selectedPosition || value !== player.id
                    )
                  )}
                  selectedPlayer={selectedPlayer}
                  onPlayerSelect={handleSelectPlayer}
                />
                {onAddLatePlayer && (
                  <div className="flex justify-center">
                    <Button
                      type="button"
                      variant="link"
                      size="sm"
                      data-testid="late-player-link"
                      onClick={async () => {
                        const player = await onAddLatePlayer();
                        if (player) void handleSelectPlayer(player);
                      }}
                    >
                      {t("live.latePlayer.link")}
                    </Button>
                  </div>
                )}
                <div className="grid grid-cols-4 gap-6">
                  <div className="col-span-2 col-start-2">
                    <Label>{tp("form.role")}</Label>
                    <div className="flex flex-row items-center space-x-1">
                      <Select
                        value={selectedRole ?? ""}
                        onValueChange={(value: PlayerRole) => {
                          if (selectedPosition)
                            onLineupChange((prev) => setRole(prev, selectedPosition, value));
                        }}
                      >
                        <SelectTrigger
                          data-testid="role-select"
                          aria-invalid={selectedRoleMissing || undefined}
                          className={cn(selectedRoleMissing && "border-destructive")}
                        >
                          <SelectValue placeholder={tp("form.selectRole")} />
                        </SelectTrigger>
                        <SelectContent>
                          {FIELD_ROLES.map((role) => (
                            <SelectItem key={role} value={role}>
                              {te(`playerRole.${role}`)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                </div>
              </Card>
            )}
          </div>
          {match.match_formats?.format === "6x6" && (
            <div className="grid grid-cols-4 gap-6">
              <div className="col-span-2 col-start-2">
                <Label>{t("sets.libero")}</Label>
                <div className="flex flex-row items-center space-x-1">
                  <Select
                    value={lineup.liberoId ?? ""}
                    onValueChange={(value) =>
                      onLineupChange((prev) =>
                        setLibero(prev, value === NO_LIBERO ? null : value)
                      )
                    }
                  >
                    <SelectTrigger>
                      <SelectValue placeholder={t("sets.selectPlayer")} />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NO_LIBERO}>
                        {t("sets.none")}
                      </SelectItem>
                      {players
                        .filter(
                          (player) =>
                            !Object.values(lineup.positions).includes(player.id)
                        )
                        .map((player) => (
                          <SelectItem key={player.id} value={player.id}>
                            {player.number} - {player.name}
                          </SelectItem>
                        ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* <Separator /> */}

      <Button data-testid="start-set-btn" onClick={handleComplete} className="w-full" disabled={isLoading}>
        {t("sets.startSet")}
      </Button>
    </div>
  );
}
