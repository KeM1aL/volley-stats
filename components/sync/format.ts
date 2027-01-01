/**
 * "14:32" in the user's locale, with the date in front when it isn't today; null for a missing or invalid timestamp.
 */
export function formatTime(iso: string | null | undefined, now: Date = new Date()): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  if (date.toDateString() !== now.toDateString()) return formatDateTime(iso);
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** "07/10/2026, 14:32" in the user's locale, or null for a missing or invalid timestamp. */
export function formatDateTime(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date.toLocaleString([], { dateStyle: "short", timeStyle: "short" });
}

/** "25-20, 12-15" */
export const formatSets = (sets: { home: number; away: number }[]): string =>
  sets.map(({ home, away }) => `${home}-${away}`).join(", ") || "—";
