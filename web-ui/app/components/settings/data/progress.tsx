// components/settings/data/progress.tsx — Progress bar for long-running backup/restore tasks.

import * as React from "react";
import { Progress } from "~/components/ui/progress";

/** Long-task progress: stage label + readout + slim bar (indeterminate when percent is null). */
export function BackupProgress({
  label,
  detail,
  percent,
  hint,
}: {
  label: React.ReactNode;
  detail?: React.ReactNode;
  percent: number | null;
  hint?: React.ReactNode;
}) {
  return (
    <div className="mt-3 space-y-1.5">
      <div className="flex items-center justify-between gap-3 text-xs text-[var(--ds-text-secondary)]">
        <span className="min-w-0 truncate">{label}</span>
        {detail != null ? <span className="shrink-0 tabular-nums">{detail}</span> : null}
      </div>
      <Progress value={percent} />
      {hint != null ? <div className="text-mini text-[var(--ds-text-tertiary)]">{hint}</div> : null}
    </div>
  );
}
