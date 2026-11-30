import * as React from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import type { LucideIcon } from "lucide-react";
import {
  Check,
  ChevronDown,
  CircleCheck,
  CircleX,
  FilePen,
  FilePlus2,
  FileText,
  Loader2,
  Maximize2,
  SquareTerminal,
  X,
} from "lucide-react";

import { DetailDrawer } from "~/components/detail-drawer";
import { DenyReasonDialog } from "~/components/message/deny-reason-dialog";
import { Button } from "~/components/ui/button";
import { CopyButton } from "~/components/ui/copy-button";
import { HighlightedCode } from "~/components/markdown/code-block";
import { languageForPath } from "~/components/markdown/code-language";
import { DiffView, parseDiffStats } from "~/components/workspace/diff-view";
import { TerminalOutput } from "~/components/workspace/terminal-output";
import { useToolElapsedSeconds } from "~/hooks/use-elapsed-since";
import { cn } from "~/lib/utils";
import {
  buildWorkspaceActionModel,
  numField as num,
  parseArgs,
  strField as str,
  workspaceDetails,
  workspaceToolKind,
  type WorkspaceActionModel,
} from "~/lib/workspace-tool-model";
import type { ToolPart as UIToolPart } from "~/types";

import { ControlledChainOfThoughtStep } from "../chain-of-thought";

// Workspace tool renderer. Visibility tiers:
// - read: stays in the collapsible thinking group (tool-part.tsx borrows title/icon);
// - write/edit/bash running/succeeded: rendered as WorkspaceActionStep inside the group;
// - write/edit/bash failed (denied/error/non-zero exit): promoted to top-level WorkspaceActionCard.
// Rendering is purely driven by part data; pure data model lives in lib/workspace-tool-model.ts.

/** Badge text for read tool showing offset/limit window when present. */
export function readRangeBadge(args: Record<string, unknown>, t: TFunction): string | null {
  const offset = num(args, "offset");
  const limit = num(args, "limit");
  if (offset !== undefined && limit !== undefined) return t("workspace_tool.read_range_both", { offset, limit });
  if (offset !== undefined) return t("workspace_tool.read_range_offset", { offset });
  if (limit !== undefined) return t("workspace_tool.read_range_limit", { limit });
  return null;
}

/** Step title for fallback read-only search tools (grep/find/ls); returns null for other tools. */
export function workspaceReconTitle(toolName: string, input: string, t: TFunction): string | null {
  if (toolName === "grep") {
    const pattern = str(parseArgs(input), "pattern") ?? "";
    return pattern ? t("workspace_tool.grep_title", { pattern }) : t("workspace_tool.grep");
  }
  if (toolName === "find") {
    const pattern = str(parseArgs(input), "pattern") ?? "";
    return pattern ? t("workspace_tool.find_title", { pattern }) : t("workspace_tool.find");
  }
  if (toolName === "ls") {
    const path = str(parseArgs(input), "path") ?? ".";
    return t("workspace_tool.ls_title", { path });
  }
  return null;
}

/** Step title for read tool inside the thinking group. */
export function workspaceReadTitle(toolName: string, input: string, t: TFunction): string | null {
  if (workspaceToolKind(toolName) !== "read") return null;
  const args = parseArgs(input);
  const path = str(args, "path") ?? "";
  const range = readRangeBadge(args, t);
  const base = path ? t("workspace_tool.read_title", { path }) : t("workspace_tool.read");
  return range ? `${base} (${range})` : base;
}

/** Readable label for exported images / sharing (includes $ command or diff summary). */
export function workspaceToolExportLabel(tool: UIToolPart, t: TFunction): string | null {
  const kind = workspaceToolKind(tool.toolName);
  if (!kind) return null;
  const args = parseArgs(tool.input);
  if (kind === "read") return workspaceReadTitle(tool.toolName, tool.input, t);
  if (kind === "bash") return `$ ${str(args, "command") ?? ""}`.trim();
  const path = str(args, "path") ?? "";
  if (kind === "write") return path ? t("workspace_tool.write_title_with_path", { path }) : t("workspace_tool.write_title");
  const details = workspaceDetails(tool);
  const diff = details && typeof details.diff === "string" ? details.diff : "";
  const stats = diff ? parseDiffStats(diff) : null;
  const base = path ? t("workspace_tool.edit_title_with_path", { path }) : t("workspace_tool.edit_title");
  return stats ? `${base} (+${stats.added} -${stats.removed})` : base;
}

// ===== Shared view model for WorkspaceActionCard and WorkspaceActionStep =====

interface WorkspaceActionView {
  t: TFunction;
  model: WorkspaceActionModel;
  running: boolean;
  elapsedSeconds: number | null;
  expanded: boolean;
  setUserExpanded: (next: boolean) => void;
  drawerOpen: boolean;
  setDrawerOpen: (open: boolean) => void;
  path: string;
  command: string;
  diff: string;
  patch: string;
  stats: ReturnType<typeof parseDiffStats> | null;
  writtenBytes: number | null;
  title: string;
  TitleIcon: LucideIcon;
}

function useWorkspaceActionView(
  tool: UIToolPart,
  loading: boolean | undefined,
  messageCreatedAt?: string,
  messageFinishedAt?: string | null,
): WorkspaceActionView {
  const { t } = useTranslation("message");
  const [drawerOpen, setDrawerOpen] = React.useState(false);

  const model = React.useMemo(() => buildWorkspaceActionModel(tool), [tool]);
  const running = Boolean(loading) && !model.finished;
  // Elapsed duration anchored to the tool part timestamps (falls back to message timestamps for legacy data).
  const elapsedSeconds = useToolElapsedSeconds(tool, messageCreatedAt, messageFinishedAt, running);
  // Auto-collapse: stay expanded while running, collapse on completion unless user toggled manually.
  const [userExpanded, setUserExpanded] = React.useState<boolean | null>(null);
  const expanded = userExpanded ?? running;

  const path = str(model.args, "path") ?? "";
  const command = str(model.args, "command") ?? "";
  const diff = model.details && typeof model.details.diff === "string" ? model.details.diff : "";
  const patch = model.details && typeof model.details.patch === "string" ? (model.details.patch as string) : "";
  const stats = React.useMemo(() => (diff ? parseDiffStats(diff) : null), [diff]);
  const writtenBytes = React.useMemo(() => {
    const match = model.text.match(/Successfully wrote (\d+) bytes/);
    return match ? Number(match[1]) : null;
  }, [model.text]);

  // Title follows app-wide "Tool: target" convention.
  const title =
    model.kind === "bash"
      ? command
      : path
        ? t(
            model.kind === "write"
              ? "workspace_tool.write_title_with_path"
              : "workspace_tool.edit_title_with_path",
            { path },
          )
        : model.kind === "write"
          ? t("workspace_tool.write_title")
          : t("workspace_tool.edit_title");
  const TitleIcon = model.kind === "bash" ? SquareTerminal : model.kind === "write" ? FilePlus2 : FilePen;

  return {
    t,
    model,
    running,
    elapsedSeconds,
    expanded,
    setUserExpanded,
    drawerOpen,
    setDrawerOpen,
    path,
    command,
    diff,
    patch,
    stats,
    writtenBytes,
    title,
    TitleIcon,
  };
}

/** Expanded body shared by card and step (denied/error only reached by promoted failed cards). */
function WorkspaceActionBody({ view }: { view: WorkspaceActionView }) {
  const { t, model, running, diff, path } = view;
  if (model.denied) {
    return (
      <div className="px-3 py-2 text-xs text-destructive">
        {model.deniedReason
          ? t("tool_part.denied_with_reason", { reason: model.deniedReason })
          : t("tool_part.denied")}
      </div>
    );
  }
  if (model.error !== null) {
    return (
      <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all px-3 py-2 font-mono text-xs text-destructive">
        {model.error}
      </pre>
    );
  }
  if (model.kind === "edit") return <DiffView diff={diff} />;
  if (model.kind === "bash") {
    return model.text || running ? (
      <TerminalOutput text={model.text} running={running} />
    ) : (
      <div className="px-3 py-2 text-xs text-muted-foreground">{t("workspace_tool.no_output")}</div>
    );
  }
  return <WriteBodyPreview content={str(model.args, "content") ?? ""} path={path} t={t} />;
}

/** Full detail drawer shared by card and step: args, DiffView, written content, output, error, patch. */
function WorkspaceActionDrawer({ view, toolName }: { view: WorkspaceActionView; toolName: string }) {
  const { t, model, drawerOpen, setDrawerOpen, path, command, diff, patch, title } = view;
  const writeContent = model.kind === "write" ? (str(model.args, "content") ?? "") : null;
  return (
    <DetailDrawer
      open={drawerOpen}
      onOpenChange={setDrawerOpen}
      title={model.kind === "bash" ? `$ ${command}` : title}
      description={t("tool_part.tool_name_label", { toolName })}
    >
      <div className="space-y-4">
        {model.kind !== "bash" && path ? (
          <div className="break-all font-mono text-xs text-muted-foreground">{path}</div>
        ) : null}
        {model.kind === "edit" && diff ? <DiffView diff={diff} className="rounded-md border" /> : null}
        {writeContent !== null ? (
          <div className="overflow-hidden rounded-md border bg-muted/20">
            {/* Highlighted code without outer card chrome; drawer provides border and CopyButton */}
            <HighlightedCode
              code={writeContent}
              language={languageForPath(path)}
              wrapLines
              className="max-h-[60vh]"
              preClassName="!text-xs"
            />
          </div>
        ) : null}
        {model.text ? (
          <div>
            <div className="mb-1 text-xs text-muted-foreground">{t("tool_part.result")}</div>
            <div className="group/drawer-pre relative">
              <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap break-all rounded-md border bg-muted/20 p-3 font-mono text-xs">
                {model.text}
              </pre>
              <CopyButton
                text={model.text}
                label={t("tool_part.copy")}
                copiedLabel={t("tool_part.copied")}
                className="absolute right-1.5 top-1.5 bg-background/80 opacity-0 shadow-sm backdrop-blur transition-opacity group-hover/drawer-pre:opacity-100"
              />
            </div>
          </div>
        ) : null}
        {model.error !== null ? (
          <pre className="overflow-auto whitespace-pre-wrap break-all rounded-md border border-destructive/30 bg-destructive/5 p-3 font-mono text-xs text-destructive">
            {model.error}
          </pre>
        ) : null}
        {patch ? (
          <div>
            <div className="mb-1 text-xs text-muted-foreground">{t("workspace_tool.patch")}</div>
            <div className="group/drawer-pre relative">
              <pre className="max-h-64 overflow-auto whitespace-pre rounded-md border bg-muted/20 p-3 font-mono text-xs">
                {patch}
              </pre>
              <CopyButton
                text={patch}
                label={t("tool_part.copy")}
                copiedLabel={t("tool_part.copied")}
                className="absolute right-1.5 top-1.5 bg-background/80 opacity-0 shadow-sm backdrop-blur transition-opacity group-hover/drawer-pre:opacity-100"
              />
            </div>
          </div>
        ) : null}
      </div>
    </DetailDrawer>
  );
}

/** Detail drawer trigger button (stops propagation to avoid toggling row). */
function OpenDetailsButton({ view }: { view: WorkspaceActionView }) {
  return (
    <span
      role="button"
      aria-label={view.t("workspace_tool.open_details")}
      onClick={(event) => {
        event.stopPropagation();
        view.setDrawerOpen(true);
      }}
      className="flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground/70 transition-colors duration-150 hover:bg-muted hover:text-foreground"
    >
      <Maximize2 className="size-3" />
    </span>
  );
}

/** Elapsed duration badge using tabular-nums in the chat font. */
export function ElapsedBadge({ seconds, running }: { seconds: number; running: boolean }) {
  const { t } = useTranslation("message");
  return (
    <span
      className={cn(
        "shrink-0 rounded px-1.5 py-0.5 text-mini tabular-nums",
        running ? "bg-primary/10 text-primary" : "bg-muted text-muted-foreground",
      )}
    >
      {t(running ? "message_parts.elapsed_running_seconds" : "message_parts.elapsed_done_seconds", { seconds })}
    </span>
  );
}

function ActionStatBadges({ view }: { view: WorkspaceActionView }) {
  const { t, stats, writtenBytes, elapsedSeconds, running } = view;
  return (
    <>
      {stats ? (
        <span className="shrink-0 text-xs tabular-nums">
          <span className="text-[oklch(0.5_0.12_150)] dark:text-[oklch(0.75_0.12_150)]">+{stats.added}</span>{" "}
          <span className="text-[oklch(0.5_0.14_25)] dark:text-[oklch(0.75_0.14_25)]">-{stats.removed}</span>
        </span>
      ) : null}
      {writtenBytes !== null ? (
        <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-mini tabular-nums text-muted-foreground">
          {t("workspace_tool.bytes", { bytes: writtenBytes })}
        </span>
      ) : null}
      {elapsedSeconds !== null ? <ElapsedBadge seconds={elapsedSeconds} running={running} /> : null}
    </>
  );
}

// ===== Top-level action card (promoted on terminal failure; persistent red status) =====

const WRITE_PREVIEW_LINES = 12;

export function WorkspaceActionCard({
  tool,
  loading,
  messageCreatedAt,
  messageFinishedAt,
}: {
  tool: UIToolPart;
  loading?: boolean;
  messageCreatedAt?: string;
  messageFinishedAt?: string | null;
}) {
  const view = useWorkspaceActionView(tool, loading, messageCreatedAt, messageFinishedAt);
  const { t, model, running, expanded, setUserExpanded, title, TitleIcon } = view;

  const statusIcon = running ? (
    <Loader2 className="size-4 animate-spin text-primary" />
  ) : model.failed ? (
    <CircleX className="size-4 text-[oklch(0.55_0.18_25)] dark:text-[oklch(0.7_0.16_25)]" />
  ) : (
    <CircleCheck className="size-4 text-[oklch(0.55_0.14_150)] dark:text-[oklch(0.72_0.13_150)]" />
  );

  return (
    <>
      <div className="relative my-2 overflow-hidden rounded-xl border border-border/70 bg-card shadow-sm">
        {/* Pulsing left progress bar while running */}
        {running ? <span className="absolute inset-y-0 left-0 w-0.5 animate-pulse bg-primary" aria-hidden /> : null}
        <button
          type="button"
          onClick={() => setUserExpanded(!expanded)}
          className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors duration-150 hover:bg-muted/40"
        >
          <span className="shrink-0">{statusIcon}</span>
          <TitleIcon className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.75} />
          <span className="min-w-0 flex-1 truncate text-xs font-medium">
            {model.kind === "bash" ? (
              <>
                {t("workspace_tool.bash_prefix")}
                <span className="text-compact font-normal">{title}</span>
              </>
            ) : (
              title
            )}
          </span>
          <ActionStatBadges view={view} />
          {model.exitCode !== null ? (
            <span
              className={cn(
                "shrink-0 rounded px-1.5 py-0.5 text-mini tabular-nums",
                model.exitCode === 0
                  ? "bg-muted text-muted-foreground"
                  : "bg-[oklch(0.95_0.05_25)] text-[oklch(0.5_0.14_25)] dark:bg-[oklch(0.3_0.05_25)] dark:text-[oklch(0.75_0.14_25)]",
              )}
            >
              exit {model.exitCode}
            </span>
          ) : null}
          <OpenDetailsButton view={view} />
          <ChevronDown
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground/70 transition-transform duration-200",
              !expanded && "-rotate-90",
            )}
          />
        </button>

        {expanded ? (
          <div className="border-t border-border/50">
            <WorkspaceActionBody view={view} />
          </div>
        ) : null}
      </div>

      <WorkspaceActionDrawer view={view} toolName={tool.toolName} />
    </>
  );
}

// ===== Action step inside collapsible thinking group (running/succeeded) =====

/** Action step sharing the card view model; expands while running and auto-collapses on completion. */
export function WorkspaceActionStep({
  tool,
  loading,
  messageCreatedAt,
  messageFinishedAt,
  isFirst,
  isLast,
}: {
  tool: UIToolPart;
  loading?: boolean;
  messageCreatedAt?: string;
  messageFinishedAt?: string | null;
  isFirst?: boolean;
  isLast?: boolean;
}) {
  const view = useWorkspaceActionView(tool, loading, messageCreatedAt, messageFinishedAt);
  const { t, model, running, expanded, setUserExpanded, title, TitleIcon } = view;

  const hasBody =
    model.kind === "bash"
      ? Boolean(model.text) || running
      : model.kind === "edit"
        ? Boolean(view.diff)
        : Boolean(str(model.args, "content"));

  return (
    <>
      <ControlledChainOfThoughtStep
        expanded={expanded}
        onExpandedChange={setUserExpanded}
        isFirst={isFirst}
        isLast={isLast}
        active={running}
        icon={
          running ? (
            <Loader2 className="h-4 w-4 animate-spin text-primary" />
          ) : (
            <TitleIcon className="h-4 w-4 text-primary" />
          )
        }
        label={
          model.kind === "bash" ? (
            <span className="text-foreground line-clamp-2 text-xs font-medium">
              {t("workspace_tool.bash_prefix")}
              <span className="text-compact font-normal">{title}</span>
            </span>
          ) : (
            <span className="text-foreground line-clamp-2 text-xs font-medium">{title}</span>
          )
        }
        extra={
          <span className="flex shrink-0 items-center gap-2">
            <ActionStatBadges view={view} />
            <OpenDetailsButton view={view} />
          </span>
        }
      >
        {hasBody ? (
          <div className="overflow-hidden rounded-lg border border-border/50 bg-card">
            <WorkspaceActionBody view={view} />
          </div>
        ) : null}
      </ControlledChainOfThoughtStep>

      <WorkspaceActionDrawer view={view} toolName={tool.toolName} />
    </>
  );
}

function WriteBodyPreview({ content, path, t }: { content: string; path: string; t: TFunction }) {
  const { preview, hidden } = React.useMemo(() => {
    const lines = content.split("\n");
    if (lines.length <= WRITE_PREVIEW_LINES) return { preview: content, hidden: 0 };
    return { preview: lines.slice(0, WRITE_PREVIEW_LINES).join("\n"), hidden: lines.length - WRITE_PREVIEW_LINES };
  }, [content]);
  if (!content) return <div className="px-3 py-2 text-xs text-muted-foreground">{t("workspace_tool.no_output")}</div>;
  return (
    <div>
      {/* Highlight written content via shiki without full CodeBlock chrome to keep compact tool card layout */}
      <HighlightedCode
        code={preview}
        language={languageForPath(path)}
        wrapLines
        className="max-h-64"
        preClassName="!px-3 !py-2 !text-xs !leading-5"
      />
      {hidden > 0 ? (
        <div className="border-t border-border/40 bg-muted/30 px-3 py-1 text-mini text-muted-foreground">
          {t("workspace_tool.write_preview_more", { count: hidden })}
        </div>
      ) : null}
    </div>
  );
}

// ===== Approval card (amber left bar, shows full command/path before execution) =====

export function WorkspaceApprovalCard({
  tool,
  onToolApproval,
}: {
  tool: UIToolPart;
  onToolApproval?: (
    toolCallId: string,
    approved: boolean,
    reason: string,
    answer?: string,
  ) => void | Promise<void>;
}) {
  const { t } = useTranslation("message");
  const kind = workspaceToolKind(tool.toolName) ?? "bash";
  const args = React.useMemo(() => parseArgs(tool.input), [tool.input]);
  const command = str(args, "command");
  const path = str(args, "path");
  // Reason from backend approval gate explaining why this operation requires confirmation.
  const pendingReason = tool.approvalState.type === "pending" ? (tool.approvalState.reason ?? "") : "";

  // Deny uses an in-app Dialog with optional reason; dispatches denied only on confirm.
  const [denyDialogOpen, setDenyDialogOpen] = React.useState(false);

  const handleApprove = async () => {
    if (!onToolApproval) return;
    await onToolApproval(tool.toolCallId, true, "");
  };
  const handleDenyConfirm = async (reason: string) => {
    if (!onToolApproval) return;
    await onToolApproval(tool.toolCallId, false, reason);
  };

  return (
    <div
      className="my-2 overflow-hidden rounded-xl border border-warning/30 border-l-4 border-l-warning bg-warning/5 shadow-sm"
      role="region"
      aria-live="polite"
    >
      <div className="flex items-start gap-2.5 px-4 pt-3">
        <div className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full bg-warning/15 text-warning">
          {kind === "bash" ? (
            <SquareTerminal className="size-4" />
          ) : kind === "read" ? (
            <FileText className="size-4" />
          ) : (
            <FilePen className="size-4" />
          )}
        </div>
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold text-foreground">
              {t(`workspace_tool.approval_${kind}`)}
            </span>
            <span className="size-1.5 animate-pulse rounded-full bg-warning" aria-hidden />
          </div>
          <p className="text-xs text-muted-foreground">{t("workspace_tool.approval_hint")}</p>
          {pendingReason ? (
            <p className="break-all text-xs font-medium text-warning">
              {t("workspace_tool.approval_reason", { reason: pendingReason })}
            </p>
          ) : null}
        </div>
      </div>

      {/* Show full command/path without truncation for informed approval */}
      <pre className="mx-4 mt-3 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-md border border-border/50 bg-background/70 px-3 py-2 font-mono text-xs">
        {kind === "bash" ? `$ ${command ?? ""}` : (path ?? "")}
      </pre>

      <div className="flex justify-end gap-2 px-4 py-3">
        <Button
          size="sm"
          variant="outline"
          onClick={() => setDenyDialogOpen(true)}
          disabled={!onToolApproval}
        >
          <X className="mr-1.5 size-3.5" />
          {t("tool_part.pending_deny")}
        </Button>
        <Button size="sm" onClick={handleApprove} disabled={!onToolApproval}>
          <Check className="mr-1.5 size-3.5" />
          {t("tool_part.pending_approve")}
        </Button>
      </div>

      <DenyReasonDialog
        open={denyDialogOpen}
        onOpenChange={setDenyDialogOpen}
        onConfirm={(reason) => void handleDenyConfirm(reason)}
      />
    </div>
  );
}
