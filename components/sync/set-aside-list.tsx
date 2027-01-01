"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { FileDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { platform } from "@/lib/platform";
import type { SetAsideEntry, SetAsideScore, SetAsideScores } from "@/lib/rxdb/sync/set-aside";
import { formatDateTime, formatSets } from "./format";
import type { MatchLabel } from "./use-match-labels";

/** The file of a score. Its format: .claude/docs/04-offline-sync.md. */
async function saveScore(score: SetAsideScore | null): Promise<void> {
  if (!score) throw new Error("no such score on this device");
  const file = new Blob([JSON.stringify(score, null, 2)], { type: "application/json" });
  await platform.saveFile(file, `volleystats-score-${score.at.slice(0, 10)}-${score.id.slice(0, 8)}.json`);
}

/** Saves the score that `read` gives, and says so when it can't. */
export function SaveScoreButton({ read, testId }: { read: () => Promise<SetAsideScore | null>; testId: string }) {
  const t = useTranslations("sync");
  const { toast } = useToast();
  const [saving, setSaving] = useState(false);

  const save = async () => {
    setSaving(true);
    try {
      await saveScore(await read());
    } catch (error) {
      console.error("Saving a score in a file failed:", error);
      toast({ variant: "destructive", title: t("setAside.failed") });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Button size="sm" variant="outline" disabled={saving} onClick={() => void save()} data-testid={testId}>
      <FileDown className="mr-2 h-4 w-4" />
      {t("setAside.save")}
    </Button>
  );
}

/** The scores this person didn't keep: they are on this device only, and never removed by the app. */
export function SetAsideList({
  entries,
  scores,
  labels,
}: {
  entries: SetAsideEntry[];
  scores: Pick<SetAsideScores, "get">;
  labels: Map<string, MatchLabel>;
}) {
  const t = useTranslations("sync");

  return (
    <div className="space-y-2">
      <p className="text-sm font-medium">{t("setAside.title")}</p>
      <ul className="space-y-2">
        {entries.map((entry) => (
          <li key={entry.id} className="space-y-1 text-sm" data-testid="set-aside">
            <p className="truncate font-medium">{labels.get(entry.match_id)?.text ?? entry.match_id}</p>
            <p className="text-muted-foreground">
              {t(entry.side === "here" ? "setAside.here" : "setAside.server", {
                time: formatDateTime(entry.at) ?? "—",
                sets: formatSets(entry.summary.sets),
              })}
            </p>
            <SaveScoreButton read={() => scores.get(entry.id)} testId="set-aside-save" />
          </li>
        ))}
      </ul>
    </div>
  );
}
