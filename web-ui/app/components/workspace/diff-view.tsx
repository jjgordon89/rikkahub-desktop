import * as React from "react";
import { useTranslation } from "react-i18next";

import { cn } from "~/lib/utils";

// Diff view (Workspace M2-3): renders precomputed details.diff from the edit tool
// (pi generateDiffString format: `+12 added` / `-12 removed` / ` 12 context` / `    ...` skip marker).
// Pure display with low-chroma green/red backgrounds, line-number gutter, and middle collapse above threshold.

export interface DiffLine {
  sign: "+" | "-" | " ";
  lineNo: string;
  text: string;
  /** Skip marker (` ... `), rendered as an ellipsis row. */
  ellipsis?: boolean;
}

export interface DiffStats {
  added: number;
  removed: number;
}

/** Parse display diff line-by-line; malformed lines fall back to context, never throws. */
export function parseDiffLines(diff: string): DiffLine[] {
  if (!diff) return [];
  return diff.split("\n").map((line) => {
    const sign = line[0] === "+" ? "+" : line[0] === "-" ? "-" : " ";
    const rest = line.slice(1);
    const match = rest.match(/^(\s*\d+) (.*)$/s);
    if (match) return { sign, lineNo: match[1]!.trim(), text: match[2]! };
    if (rest.trimEnd().endsWith("...") && sign === " ") return { sign, lineNo: "", text: "", ellipsis: true };
    return { sign: " ", lineNo: "", text: rest };
  });
}

/** +N/-M line stats for the card header badge. */
export function parseDiffStats(diff: string): DiffStats {
  let added = 0;
  let removed = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+")) added++;
    else if (line.startsWith("-")) removed++;
  }
  return { added, removed };
}

const COLLAPSE_THRESHOLD = 20;
/** Number of head/tail lines kept visible when collapsed. */
const COLLAPSE_EDGE = 8;

export function DiffView({ diff, className }: { diff: string; className?: string }) {
  const { t } = useTranslation("message");
  const [expanded, setExpanded] = React.useState(false);
  const lines = React.useMemo(() => parseDiffLines(diff), [diff]);

  const collapsible = lines.length > COLLAPSE_THRESHOLD;
  const visible: Array<DiffLine | { fold: number }> = React.useMemo(() => {
    if (!collapsible || expanded) return lines;
    return [
      ...lines.slice(0, COLLAPSE_EDGE),
      { fold: lines.length - COLLAPSE_EDGE * 2 },
      ...lines.slice(lines.length - COLLAPSE_EDGE),
    ];
  }, [collapsible, expanded, lines]);

  if (lines.length === 0) {
    return <div className={cn("px-3 py-2 text-xs text-muted-foreground", className)}>{t("workspace_tool.diff_empty")}</div>;
  }

  return (
    <div className={cn("overflow-x-auto font-mono text-xs leading-5", className)}>
      {visible.map((line, index) => {
        if ("fold" in line) {
          return (
            <button
              key="fold"
              type="button"
              onClick={() => setExpanded(true)}
              className="block w-full bg-muted/40 px-3 py-1 text-center text-mini text-muted-foreground transition-colors duration-150 hover:bg-muted/70"
            >
              {t("workspace_tool.diff_show_more", { count: line.fold })}
            </button>
          );
        }
        return (
          <div
            key={index}
            className={cn(
              "flex whitespace-pre",
              line.sign === "+" && "bg-[oklch(0.95_0.05_150)] dark:bg-[oklch(0.3_0.05_150)]",
              line.sign === "-" && "bg-[oklch(0.95_0.05_25)] dark:bg-[oklch(0.3_0.05_25)]",
            )}
          >
            <span className="w-10 shrink-0 select-none border-r border-border/40 pr-1.5 text-right text-muted-foreground/70">
              {line.lineNo}
            </span>
            <span
              className={cn(
                "w-4 shrink-0 select-none text-center",
                line.sign === "+" && "text-[oklch(0.5_0.12_150)] dark:text-[oklch(0.75_0.12_150)]",
                line.sign === "-" && "text-[oklch(0.5_0.14_25)] dark:text-[oklch(0.75_0.14_25)]",
              )}
            >
              {line.ellipsis ? "" : line.sign.trim()}
            </span>
            <span className="pr-3">{line.ellipsis ? "⋯" : line.text}</span>
          </div>
        );
      })}
    </div>
  );
}
