import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/supabase/database.types";
import type { Set } from "@/lib/types";

type MatchTable = "sets" | "player_stats" | "score_points" | "events";

/**
 * The rows of a match on the server that weren't removed. An undo, or the record of another device put in the place of
 * this one, marks rows as removed and leaves them in their table.
 */
export async function readLiveRows<Table extends MatchTable>(
  client: SupabaseClient<Database>,
  table: Table,
  matchId: string,
  orderBy: "created_at" | "set_number" = "created_at"
): Promise<Database["public"]["Tables"][Table]["Row"][]> {
  const { data, error } = await (client as SupabaseClient<any>)
    .from(table)
    .select("*")
    .eq("match_id", matchId)
    .eq("_deleted", false)
    .order(orderBy, { ascending: true });
  if (error) throw error;
  return data ?? [];
}

/** The sets on screen once the server reports a change of one of them. */
export function withSetChange(sets: Set[], changed: Partial<Set> & { _deleted?: boolean }): Set[] {
  if (!changed.id) return sets;
  const others = sets.filter((set) => set.id !== changed.id);
  if (changed._deleted) return others;
  return [...others, changed as Set].sort((a, b) => a.set_number - b.set_number);
}
