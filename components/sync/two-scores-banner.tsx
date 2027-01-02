"use client";

import { useTranslations } from "next-intl";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";

/** Above the scoring controls of a match scored on two devices, until a person chose: scoring goes on meanwhile. */
export function TwoScoresBanner({ onOpen }: { onOpen: () => void }) {
  const t = useTranslations("sync");
  return (
    <Alert data-testid="two-scores-banner" className="mx-2 my-1 w-auto shrink-0 px-3 py-2">
      <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
        <span className="min-w-0 flex-1 basis-48">{t("choice.banner")}</span>
        <Button size="sm" variant="outline" onClick={onOpen} data-testid="two-scores-open">
          {t("choice.open")}
        </Button>
      </AlertDescription>
    </Alert>
  );
}
