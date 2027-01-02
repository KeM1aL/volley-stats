"use client";

import { useTranslations } from "next-intl";
import { Alert, AlertDescription } from "@/components/ui/alert";

/**
 * Something of this match was recorded with another account and waits on this device: shown instead of the scoring
 * controls. Only that account can send it, or choose; this one sees the match.
 */
export function OtherAccountNotice() {
  const t = useTranslations("sync");
  return (
    <Alert data-testid="other-account-notice" className="m-2 w-auto">
      <AlertDescription>{t("claim.otherAccount")}</AlertDescription>
    </Alert>
  );
}
