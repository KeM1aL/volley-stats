"use client";

import { useTranslations } from "next-intl";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { BothScores } from "@/lib/rxdb/sync/manager";
import type { ScoreSummary, Side } from "@/lib/rxdb/sync/match-record";
import { formatDateTime, formatSets, formatTime } from "./format";

function Numbers({ summary }: { summary: ScoreSummary }) {
  const t = useTranslations("sync.choice");
  const lines = [
    [t("sets"), formatSets(summary.sets)],
    [t("points"), summary.points],
    [t("statistics"), summary.statistics],
    [t("events"), summary.events],
    [t("lastAction"), formatDateTime(summary.lastActionAt) ?? "—"],
  ];
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 text-sm">
      {lines.map(([name, value]) => (
        <div key={name} className="contents">
          <dt className="text-muted-foreground">{name}</dt>
          <dd className="text-right font-medium tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function ScoreCard({ side, scores, onKeep }: { side: Side; scores: BothScores; onKeep: (side: Side) => void }) {
  const t = useTranslations("sync");
  const ts = useTranslations("enums.matchStatus");
  const { here, server } = scores;
  // The numbers don't tell a match closed before its end from the same one in progress.
  const showsStatus = [here.status, server.status].includes("interrupted");
  const owner = side === "here" ? t("choice.thisDevice") : (server.holder.name ?? t("choice.anotherDevice"));
  return (
    <section className="flex flex-col gap-2 rounded-lg border p-3" data-testid={`score-choice-${side}`}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 break-words leading-tight">
          <h3 className="font-semibold">{owner}</h3>
          {side === "server" && server.holder.deviceLabel && <p className="text-xs text-muted-foreground">{server.holder.deviceLabel}</p>}
        </div>
        {scores.fuller === side && (
          <Badge variant="outline" className="shrink-0">
            {t("choice.mostComplete")}
          </Badge>
        )}
      </div>
      {showsStatus && (
        <p className="text-sm font-medium" data-testid={`score-choice-status-${side}`}>
          {ts(scores[side].status)}
        </p>
      )}
      {/* Above the numbers: on a small screen in landscape, what is under them has to be scrolled to. */}
      {side === "server" && (
        <p className="text-xs text-muted-foreground">
          {t("choice.mayHaveMore", { time: formatTime(server.holder.lastActivityAt) ?? t("claim.never") })}
        </p>
      )}
      {side === "here" && here.incomplete && <p className="text-xs text-muted-foreground">{t("choice.incomplete")}</p>}
      <Numbers summary={scores[side]} />
      <Button
        variant="outline"
        // Always in reach, however little of the card fits on the screen.
        className="sticky bottom-0 mt-auto w-full shrink-0"
        // The server refuses a score without any set.
        disabled={side === "here" && here.sets.length === 0}
        onClick={() => onKeep(side)}
        aria-label={t("choice.keepOf", { owner })}
        data-testid={`score-choice-keep-${side}`}
      >
        {t("choice.keep")}
      </Button>
    </section>
  );
}

/** The two scores of a match, the fuller first. Neither is preselected. */
export function ScoreCards({ scores, onKeep }: { scores: BothScores; onKeep: (side: Side) => void }) {
  const order: Side[] = scores.fuller === "here" ? ["here", "server"] : ["server", "here"];
  return (
    <div className="grid gap-3 sm:grid-cols-2 landscape:grid-cols-2">
      {order.map((side) => (
        <ScoreCard key={side} side={side} scores={scores} onKeep={onKeep} />
      ))}
    </div>
  );
}

/** What keeping this score does, before it is done. */
export function ScoreChoiceSummary({ scores, side }: { scores: BothScores; side: Side }) {
  const t = useTranslations("sync");
  const count = ({ sets, points, statistics, events }: ScoreSummary) =>
    t("choice.count", { sets: sets.length, points, statistics, events });
  const { name } = scores.server.holder;
  const otherStops = name ? t("choice.otherStops", { name }) : t("choice.otherDeviceStops");
  return (
    <div className="space-y-2 text-sm">
      <p>{t("choice.willKeep", { count: count(scores[side]) })}</p>
      <p>{t("choice.willSetAside", { count: count(scores[side === "here" ? "server" : "here"]) })}</p>
      <p>{side === "here" ? otherStops : t("choice.thenShowsServer")}</p>
    </div>
  );
}
