import { isValidElement, type ReactNode } from "react";
import { describe, expect, it } from "vitest";
import { renderMatchReport, reportTranslator } from "@/components/report-pdf/render";
import { SetPage } from "@/components/report-pdf/set-page";
import { SummaryPage } from "@/components/report-pdf/summary-page";
import { SUPPORTED_LOCALES, type Locale } from "@/lib/i18n/config";
import { buildMatchReport } from "@/lib/report/build";
import type { Match } from "@/lib/types";
import { makeData, rallies, US } from "./fixtures";

/** A first set won, a second one stopped at 2-1. */
function report(match: Partial<Match>) {
  const data = makeData([{ rallies: rallies("WWWLW") }, { rallies: rallies("WWL"), status: "live" }]);
  return buildMatchReport({ ...data, match: { ...data.match, home_score: 1, away_score: 0, ...match } }, US);
}

/** Every text the page itself writes (its charts and tables are components of their own). */
function texts(node: ReactNode): string[] {
  if (Array.isArray(node)) return node.flatMap(texts);
  if (isValidElement<{ children?: ReactNode }>(node)) return texts(node.props.children);
  return typeof node === "string" ? [node] : [];
}

function pages(model: ReturnType<typeof report>, locale: Locale) {
  const t = reportTranslator(locale, { strict: true });
  return {
    t,
    summary: texts(SummaryPage({ model, t, locale })),
    sets: model.sets.map((set) => texts(SetPage({ model, set, t, locale })).join("\n")),
  };
}

describe("the report of an interrupted match", () => {
  it.each(SUPPORTED_LOCALES)("says so on the summary and on the unfinished set (%s)", (locale) => {
    const { t, summary, sets } = pages(report({ status: "completed" }), locale);
    expect(summary).toContain(t("interrupted"));
    expect(summary).not.toContain(t("inProgress"));
    expect(sets[0]).toContain(t("set.winner", { team: "Volley Club" }));
    expect(sets[0]).not.toContain(t("interrupted"));
    expect(sets[1]).toContain(t("interrupted"));
    expect(sets[1]).not.toContain(t("inProgress"));
  });

  it("counts its points like any other, and nobody wins the unfinished set", () => {
    const model = report({ status: "completed" });
    expect(model.interrupted).toBe(true);
    expect(model.team.rallies).toBe(8);
    expect(model.setsWon).toEqual({ us: 1, them: 0 });
    expect(model.sets[1].winner).toBeNull();
  });

  it("renders", async () => {
    const pdf = await renderMatchReport(report({ status: "completed" }), "fr", { strict: true });
    expect(pdf.subarray(0, 4).toString()).toBe("%PDF");
  });
});

describe("the report of another match", () => {
  it("still says in progress while it is", () => {
    const { t, summary, sets } = pages(report({ status: "live" }), "en");
    expect(summary).toContain(t("inProgress"));
    expect(sets[1]).toContain(t("inProgress"));
    expect([...summary, ...sets].join()).not.toContain(t("interrupted"));
  });

  it("says neither once a team won it", () => {
    const { t, summary } = pages(report({ status: "completed", home_score: 3 }), "en");
    expect(summary).not.toContain(t("interrupted"));
    expect(summary).not.toContain(t("inProgress"));
  });
});
