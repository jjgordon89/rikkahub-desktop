// components/settings/autosave-status.tsx — Autosave status indicator.
//
// Renders useAutosaveDraft status consistently across settings pages:
//   idle           -> hidden
//   pending/saving -> spinner + saving label
//   saved          -> saved label, fades out after 2s
//   failed         -> persistent retry button (calls onRetry / saveNow)
import * as React from "react";
import { Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";

import type { AutosaveStatus } from "~/hooks/use-autosave-draft";
import { cn } from "~/lib/utils";

const SAVED_VISIBLE_MS = 2000;

export function AutosaveStatusRow({
  status,
  onRetry,
  className,
}: {
  status: AutosaveStatus;
  /** Retry callback for failed state (typically autosave.saveNow). */
  onRetry?: () => void;
  className?: string;
}) {
  const { t } = useTranslation();
  const [savedFaded, setSavedFaded] = React.useState(false);
  React.useEffect(() => {
    if (status !== "saved") {
      setSavedFaded(false);
      return;
    }
    const timer = window.setTimeout(() => setSavedFaded(true), SAVED_VISIBLE_MS);
    return () => window.clearTimeout(timer);
  }, [status]);

  if (status === "idle") return null;

  if (status === "failed") {
    return (
      <button
        type="button"
        onClick={onRetry}
        className={cn("flex items-center text-xs text-[var(--ds-danger)] transition-colors hover:underline", className)}
      >
        {t("settings:common.autosave_failed_retry")}
      </button>
    );
  }

  const busy = status === "pending" || status === "saving";
  return (
    <div
      role="status"
      aria-hidden={savedFaded || undefined}
      className={cn(
        "flex items-center gap-1.5 text-xs text-[var(--ds-text-tertiary)] transition-opacity duration-(--ds-duration-slow) ease-(--ds-ease-soft)",
        savedFaded && "opacity-0",
        className,
      )}
    >
      {busy ? <Loader2 className="size-3 animate-spin" /> : null}
      {busy ? t("settings:common.autosaving") : t("settings:common.autosaved")}
    </div>
  );
}
