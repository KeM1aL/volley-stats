import type { MatchState } from "@/lib/commands/command";
import type { LocalDatabase } from "@/lib/rxdb/collections";
import type { Event, Match, PlayerStat, ScorePoint, Set, TeamMember } from "@/lib/types";

/** The match, without its format, and its sets in order, as stored on this device. */
export async function readMatchAndSets(
  db: LocalDatabase,
  matchId: string
): Promise<{ match: Match | null; sets: Set[] }> {
  const [match, sets] = await Promise.all([
    db.matches.findOne(matchId).exec(),
    db.sets.find({ selector: { match_id: matchId }, sort: [{ set_number: "asc" }] }).exec(),
  ]);
  return {
    match: match && (match.toMutableJSON() as Match),
    sets: sets.map((set) => set.toMutableJSON() as Set),
  };
}

/** What the live page holds for this match and these sets, with the points, statistics and events of this device. */
export async function readMatchState(db: LocalDatabase, match: Match, sets: Set[]): Promise<MatchState> {
  const query = { selector: { match_id: match.id }, sort: [{ created_at: "asc" as const }] };
  const [points, stats, events] = await Promise.all([
    db.score_points.find(query).exec().then((docs) => docs.map((doc) => doc.toJSON() as ScorePoint)),
    db.player_stats.find(query).exec().then((docs) => docs.map((doc) => doc.toJSON() as PlayerStat)),
    db.events.find(query).exec().then((docs) => docs.map((doc) => doc.toJSON() as Event)),
  ]);
  const currentSet = sets.at(-1) ?? null;
  const ofCurrentSet = <Row extends { set_id: string | null }>(rows: Row[]) =>
    currentSet ? rows.filter((row) => row.set_id === currentSet.id) : [];
  const setPoints = ofCurrentSet(points);

  if (currentSet) {
    // The set's score may arrive after its points (late sync): the points say how far it went.
    const home = Math.max(0, ...setPoints.map((point) => point.home_score));
    const away = Math.max(0, ...setPoints.map((point) => point.away_score));
    if (home > currentSet.home_score || away > currentSet.away_score) {
      console.debug("Recalculating current set score from points:", { home, away });
      currentSet.home_score = home;
      currentSet.away_score = away;
    }
  }

  return {
    match,
    currentSet,
    setPoints,
    points,
    sets,
    setStats: ofCurrentSet(stats),
    stats,
    events,
    setEvents: ofCurrentSet(events),
    score: { home: currentSet?.home_score ?? 0, away: currentSet?.away_score ?? 0 },
  };
}

/** The players of this team that can play the match. */
export async function readAvailablePlayers(db: LocalDatabase, match: Match, teamId: string): Promise<TeamMember[]> {
  const ids = teamId === match.home_team_id ? match.home_available_players : match.away_available_players;
  const players = await db.team_members.findByIds(ids as string[]).exec();
  return Array.from(players.values()).map((player) => player.toJSON() as TeamMember);
}
