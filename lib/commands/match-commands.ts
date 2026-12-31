import { Command, MatchState } from "./command";
import { Match, Set, PlayerStat, Substitution, ScorePoint, MatchFormat, Event } from "@/lib/types";
import { VolleyballDatabase } from "../rxdb/database";
import { PointType, StatResult } from "../enums";
import { SubstitutionDetails } from "../types/events";
import { rotatePositions } from "../matches/set-lineup";

/**
 * The document to insert when a command runs. A redo (execute after undo) re-inserts rows the undo
 * removed, which bumped their edit time: the insert gets a fresh `updated_at` so the server's edit
 * time never goes backwards. A first execution keeps the document as built.
 */
function forInsert<T extends { updated_at?: string }>(doc: T, redo: boolean): T {
  return redo ? { ...doc, updated_at: new Date().toISOString() } : doc;
}

export class SetSetupCommand implements Command {
  private previousState: MatchState;
  private newState: MatchState;
  private db: VolleyballDatabase;
  private executed = false;

  constructor(
    previousState: MatchState,
    newSet: Set,
    db: VolleyballDatabase
  ) {
    this.previousState = { ...previousState };
    this.newState = {
      ...previousState,
      currentSet: newSet,
      sets: [...previousState.sets!, newSet],
      score: { home: 0, away: 0 },
      setPoints: [],
      setStats: [],
      points: previousState.points,
      stats: previousState.stats
    };
    this.db = db;
  }

  async execute(): Promise<MatchState> {
    await this.db.sets.insert(forInsert(this.newState.currentSet!, this.executed));
    this.executed = true;
    return this.newState;
  }

  async undo(): Promise<MatchState> {
    await this.db.sets.findOne(this.newState.currentSet!.id).remove();
    return this.previousState;
  }
}

export class SubstitutionCommand implements Command {
  private previousState: MatchState;
  private newState: MatchState;
  private event: Event;
  private set: Partial<Set>;
  private db: VolleyballDatabase;
  private executed = false;

  constructor(
    previousState: MatchState,
    substitution: Substitution,
    db: VolleyballDatabase
  ) {
    this.previousState = { ...previousState };
    this.set = {
      current_lineup: {
        ...previousState.currentSet!.current_lineup,
        [substitution.position]: substitution.player_in_id,
      },
    };
    const newSet = { ...previousState.currentSet!, ...this.set };
    

    // Create event record
    const timestamp = new Date().toISOString();
    const details: SubstitutionDetails = {
      player_in_id: substitution.player_in_id,
      player_out_id: substitution.player_out_id,
      position: substitution.position,
      comments: substitution.comments || "",
    };

    // Determine if home or away team
    const team: "home" | "away" =
      substitution.team_id === previousState.match!.home_team_id ? "home" : "away";

    this.event = {
      id: substitution.id, // Use the substitution ID as event ID for consistency
      match_id: substitution.match_id,
      set_id: substitution.set_id,
      team_id: substitution.team_id,
      event_type: "substitution",
      timestamp,
      team,
      player_id: substitution.player_in_id, // Primary player is the one entering
      details,
      created_at: timestamp,
      updated_at: timestamp,
    };
    this.newState = {
      ...previousState,
      currentSet: newSet,
      sets: [...previousState.sets!.slice(0, -1), newSet],
      setEvents: [...previousState.setEvents, this.event],
      events: [...previousState.events, this.event],
    };
    this.db = db;
  }

  async execute(): Promise<MatchState> {
    // Write to events table only
    await this.db.events.insert(forInsert(this.event, this.executed));
    this.executed = true;
    await this.db.sets.findOne(this.previousState.currentSet!!.id).update({
      $set: this.set,
    });
    return this.newState;
  }

  async undo(): Promise<MatchState> {
    // Remove event record
    await this.db.events.findOne(this.event.id).remove();
    const oldSet: Partial<Set> = {};
    Object.keys(this.set).forEach((key) => {
      oldSet[key as keyof Set] = this.previousState.currentSet![key as keyof Set] as never;
    });
    console.table(oldSet);
    await this.db.sets.findOne(this.previousState.currentSet!!.id).update({
      $set: oldSet,
    });
    return this.previousState;
  }
}

export class PlayerStatCommand implements Command {
  private previousState: MatchState;
  private newState: MatchState;
  private stat: PlayerStat;
  private pointCommand?: ScorePointCommand;
  private db: VolleyballDatabase;
  private executed = false;

  constructor(
    previousState: MatchState,
    stat: PlayerStat,
    db: VolleyballDatabase
  ) {
    this.previousState = { ...previousState };
    this.stat = stat;
    this.newState = {
      ...previousState,
      setStats: [...previousState.setStats, stat],
      stats: [...previousState.stats, stat],
    };

    if (
      stat.result === StatResult.ERROR ||
      stat.result === StatResult.SUCCESS
    ) {
      const pointType = stat.stat_type as PointType;
      if (Object.values(PointType).includes(pointType)) {
        const isSuccess = stat.result === StatResult.SUCCESS;
        const isError = stat.result === StatResult.ERROR;
        const scoringTeamId = isSuccess ? stat.team_id : (previousState.match!.home_team_id === stat.team_id ? previousState.match!.away_team_id : previousState.match!.home_team_id);
        const newHomeScore = scoringTeamId === previousState.match!.home_team_id ? previousState.score.home + 1 : previousState.score.home;
        const newAwayScore = scoringTeamId === previousState.match!.away_team_id ? previousState.score.away + 1 : previousState.score.away;

        // Calculate point_number: count of existing points in this set + 1
        const pointNumber = newHomeScore + newAwayScore;

        const timestamp = new Date().toISOString();
        const point: ScorePoint = {
          id: crypto.randomUUID(),
          match_id: stat.match_id,
          set_id: stat.set_id,
          point_number: pointNumber,
          scoring_team_id: scoringTeamId,
          point_type: pointType,
          player_id: stat.player_id,
          timestamp: timestamp,
          created_at: timestamp,
          home_score: newHomeScore,
          away_score: newAwayScore,
          current_rotation: previousState.currentSet!.current_lineup,
          player_stat_id: stat.id,
          action_team_id: stat.team_id,
          result: stat.result
        };

        this.pointCommand = new ScorePointCommand(this.newState, point, isSuccess, db);
      }
    }
    this.db = db;
  }

  async execute(): Promise<MatchState> {
    await this.db.player_stats.insert(forInsert(this.stat, this.executed));
    this.executed = true;
    if (this.pointCommand) {
      return await this.pointCommand.execute();
    }
    return this.newState;
  }

  async undo(): Promise<MatchState> {
    await this.db.player_stats.findOne(this.stat.id).remove();
    if (this.pointCommand) {
      await this.pointCommand.undo();
    }
    return this.previousState;
  }
}

export class ScorePointCommand implements Command {
  private previousState: MatchState;
  private newState: MatchState;
  private point: ScorePoint;
  private set: Partial<Set>;
  private match: Partial<Match> | null = null;
  private db: VolleyballDatabase;
  private executed = false;

  constructor(
    previousState: MatchState,
    point: ScorePoint,
    myTeam: boolean,
    db: VolleyballDatabase
  ) {
    this.previousState = { ...previousState };
    this.point = point;
    this.db = db;

    const setNumber = previousState.currentSet!.set_number;
    const {
      home_score: homeScore,
      away_score: awayScore,
      scoring_team_id: scoringTeamId,
    } = point;

    this.set = {
      home_score: homeScore,
      away_score: awayScore,
    };
    const format = previousState.match!.match_formats as MatchFormat;
    if (previousState.currentSet!.server_team_id !== scoringTeamId) {
      this.set.server_team_id = scoringTeamId;
      if (myTeam && format.rotation) {
        this.set.current_lineup = rotatePositions(previousState.currentSet!.current_lineup, format.format);
      }
    }

    let setTerminated = false;
    //TODO manage 1 set to win & no tie break (means draw possible)
    const TIE_BREAK_SET_NUMBER = format.sets_to_win * 2 - 1;
    if (
      (setNumber < TIE_BREAK_SET_NUMBER &&
        (homeScore >= format.point_by_set || awayScore >= format.point_by_set) &&
        (format.decisive_point || Math.abs(homeScore - awayScore) >= 2)) ||
      (setNumber === TIE_BREAK_SET_NUMBER &&
        (homeScore >= format.point_final_set || awayScore >= format.point_final_set) &&
        (format.decisive_point || Math.abs(homeScore - awayScore) >= 2))
    ) {
      this.set.status = "completed";
      setTerminated = true;
    }
    const newSet = { ...previousState.currentSet!, ...this.set };
    this.newState = {
      ...previousState,
      currentSet: newSet,
      sets: [...previousState.sets!.slice(0, -1), newSet],
      setPoints: [...previousState.setPoints, point],
      points: [...previousState.points, point],
      score: { home: point.home_score, away: point.away_score },
    };

    if (setTerminated) {
      this.match = {
        home_score:
          homeScore > awayScore
            ? previousState.match!.home_score! + 1
            : previousState.match!.home_score!,
        away_score:
          awayScore > homeScore
            ? previousState.match!.away_score! + 1
            : previousState.match!.away_score!,
      };
      //TODO manage no tie break (means draw possible)
      if (
        this.match.home_score === format.sets_to_win ||
        this.match.away_score === format.sets_to_win
      ) {
        this.match.status = "completed";
      }

      this.newState = {
        ...this.newState,
        match: { ...previousState.match!, ...this.match },
      };
    }
  }

  async execute(): Promise<MatchState> {
    await this.db.score_points.insert(forInsert(this.point, this.executed));
    this.executed = true;

    await this.db.sets.findOne(this.previousState.currentSet!!.id).update({
      $set: this.set,
    });

    if (this.match) {
      await this.db.matches.findOne(this.previousState.match!!.id).update({
        $set: this.match,
      });
    }
    return this.newState;
  }

  async undo(): Promise<MatchState> {
    await this.db.score_points.findOne(this.point.id).remove();
    const oldSet: Partial<Set> = {};
    Object.keys(this.set).forEach((key) => {
      oldSet[key as keyof Set] = this.previousState.currentSet![key as keyof Set] as never;
    });
    await this.db.sets.findOne(this.previousState.currentSet!!.id).update({
      $set: oldSet,
    });

    if (this.match) {
      const oldMatch: Partial<Match> = {};
      Object.keys(this.match).forEach((key) => {
        oldMatch[key as keyof Match] = this.previousState.match![key as keyof Match] as never;
      });
      await this.db.matches.findOne(this.previousState.match!!.id).update({
        $set: oldMatch,
      });
    }
    return this.previousState;
  }
}

/**
 * Closes a match no team has won yet. Only the match's status changes: the set in progress stays as it is, won by
 * nobody, so the match can be resumed where it stopped.
 */
export class CloseMatchCommand implements Command {
  private previousState: MatchState;
  private newState: MatchState;
  private db: VolleyballDatabase;

  constructor(previousState: MatchState, db: VolleyballDatabase) {
    this.previousState = { ...previousState };
    this.newState = {
      ...previousState,
      match: { ...previousState.match!, status: "completed" },
    };
    this.db = db;
  }

  async execute(): Promise<MatchState> {
    await this.writeStatus(this.newState);
    return this.newState;
  }

  async undo(): Promise<MatchState> {
    await this.writeStatus(this.previousState);
    return this.previousState;
  }

  private async writeStatus(state: MatchState): Promise<void> {
    await this.db.matches.findOne(state.match!.id).update({
      $set: { status: state.match!.status },
    });
  }
}
