"use client";

import { useTranslations } from "next-intl";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { LoadingSpinner } from "@/components/ui/loading-spinner";

/**
 * The match on this device is becoming the server's, and can't be scored before it is. Always with a way to go on:
 * nothing else may be finishing it. `failed`: the last try of this page did.
 */
export function UnfinishedNotice({ failed, onRetry }: { failed: boolean; onRetry: () => void }) {
  const t = useTranslations("sync");
  return (
    <Alert
      variant={failed ? "destructive" : "default"}
      className="m-2 w-auto"
      data-testid={failed ? "refresh-failed" : "refreshing"}
    >
      <AlertDescription className="flex flex-col items-start gap-2">
        <span className="flex items-center gap-2" role="status" aria-busy={!failed}>
          {!failed && <LoadingSpinner size="sm" />}
          {t(failed ? "claim.refreshFailed" : "claim.refreshing")}
        </span>
        <Button size="sm" variant="outline" onClick={onRetry} data-testid="retry-refresh">
          {t("badge.retry")}
        </Button>
      </AlertDescription>
    </Alert>
  );
}
