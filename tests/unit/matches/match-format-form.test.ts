import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { MatchFormatForm } from "@/components/match-formats/match-format-form";
import { SUPPORTED_LOCALES } from "@/lib/i18n/config";
import { renderHtml } from "../helpers/render";

vi.mock("@/hooks/use-match-format-api", () => ({ useMatchFormatApi: () => ({}) }));

describe("the two-point lead in a new match format", () => {
  it("is required unless the user chooses otherwise", () => {
    const checkbox = renderHtml(createElement(MatchFormatForm)).match(
      /<button[^>]*data-testid="decisive-point-checkbox"[^>]*>/
    )?.[0];
    expect(checkbox).toContain('aria-checked="false"');
  });

  it.each(SUPPORTED_LOCALES)("is explained with a score in %s", async (locale) => {
    const { default: messages } = await import(`@/messages/${locale}/match-formats.json`);
    expect(messages.form.decisivePointDesc).toContain("25-24");
  });
});

describe("the cancel button of a new match format", () => {
  it.each(SUPPORTED_LOCALES)("shows the word in %s", async (locale) => {
    const { default: messages } = await import(`@/messages/${locale}/index.ts`);
    const html = renderHtml(createElement(MatchFormatForm, { onCancel: () => {} }), { locale, messages });
    expect(html).toContain(`>${messages.common.actions.cancel}</button>`);
  });
});
