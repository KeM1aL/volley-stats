"use client";

import { useEffect, useState, type ComponentProps, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { useLocalDb } from "@/components/providers/local-database-provider";
import { useAuth } from "@/contexts/auth-context";
import { clearLastLiveMatch, isMatchResumable, readLastLiveMatch } from "@/lib/matches/last-live-match";
import { platform } from "@/lib/platform";
import { parseRouteId } from "@/lib/routes";
import type { LocalDatabase } from "@/lib/rxdb/collections";

/** The match to resume, checked on this device: a match finished or gone since is forgotten. */
async function findMatchToResume(db: LocalDatabase, url: string): Promise<string | null> {
  const matchId = parseRouteId(new URL(url, window.location.origin).searchParams.get("id"));
  const match = matchId ? await db.matches.findOne(matchId).exec() : null;
  if (isMatchResumable(match)) return url;
  clearLastLiveMatch(url);
  return null;
}

/** Back to the match this person left in progress on this device, or `fallback` when there is none. */
export function ResumeLiveMatchButton({
  fallback = null,
  size,
  className,
}: { fallback?: ReactNode } & Pick<ComponentProps<typeof Button>, "size" | "className">) {
  const t = useTranslations("common.offline");
  const router = useRouter();
  const { user } = useAuth();
  const { localDb: db } = useLocalDb();
  const userId = user?.id;
  // undefined: still being checked.
  const [url, setUrl] = useState<string | null>();

  useEffect(() => {
    if (!userId || !db) return;
    let current = true;
    const saved = readLastLiveMatch(userId);
    Promise.resolve(saved && findMatchToResume(db, saved))
      .catch((error) => {
        console.warn("Could not look up the last live match:", error);
        return null;
      })
      .then((found) => {
        if (current) setUrl(found);
      });
    return () => {
      current = false;
    };
  }, [db, userId]);

  if (url === undefined) return null;
  if (url === null) return fallback;

  const resume = () => {
    // On web a client-side navigation would wait for a server that may not answer; a page load comes from the
    // service worker's copy. The app has every page on the device.
    if (platform.target === "web") platform.hardNavigate(url);
    else router.push(url);
  };
  return (
    <Button type="button" size={size} className={className} onClick={resume} data-testid="resume-live-match">
      {t("backToLive")}
    </Button>
  );
}
