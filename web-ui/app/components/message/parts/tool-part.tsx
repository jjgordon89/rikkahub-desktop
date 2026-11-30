import * as React from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import {
  AudioLines,
  BookHeart,
  BookX,
  Bot,
  ChevronDown,
  Check,
  Clipboard,
  ClipboardList,
  ClipboardPaste,
  Clock3,
  FileSearch,
  FileText,
  FolderOpen,
  Globe,
  Loader2,
  MessageCircleQuestion,
  Search,
  Send,
  Sparkles,
  Video,
  Wrench,
  X,
} from "lucide-react";

import Markdown from "~/components/markdown/markdown";
import { HighlightedCode } from "~/components/markdown/code-block";
import api from "~/services/api";
import { toast } from "sonner";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { DetailDrawer } from "~/components/detail-drawer";
import { copyTextToClipboard } from "~/lib/clipboard";
import { resolveFileUrl } from "~/lib/files";
import { cn } from "~/lib/utils";
import type { TextPart as UITextPart, ToolPart as UIToolPart } from "~/types";

import { workspaceToolKind } from "~/lib/workspace-tool-model";
import {
  buildAskUserAnswerMap,
  normalizeAskUserQuestions,
  parseAskUserAnswer,
  serializeAskUserAnswer,
  type AskUserQuestion,
} from "@server/tools/ask-user";

import { ControlledChainOfThoughtStep } from "../chain-of-thought";
import {
  WorkspaceApprovalCard,
  ElapsedBadge,
  workspaceReadTitle,
  workspaceReconTitle,
} from "./workspace-tool-part";
import { useToolElapsedSeconds } from "~/hooks/use-elapsed-since";
import { AudioPart as AudioPartRenderer } from "./audio-part";
import { ImagePart as ImagePartRenderer } from "./image-part";
import { VideoPart as VideoPartRenderer } from "./video-part";

interface ToolPartProps {
  tool: UIToolPart;
  loading?: boolean;
  /** Message-level elapsed timer baseline (passed down from message-part.tsx). */
  messageCreatedAt?: string;
  messageFinishedAt?: string | null;
  /** Session-level signal that an approval wait is still active (engineStatus awaiting_approval).
   *  Pending cards keep ticking while waiting for user input; orphaned pending cards after restart hide duration. */
  awaitingApproval?: boolean;
  onToolApproval?: (
    toolCallId: string,
    approved: boolean,
    reason: string,
    answer?: string,
  ) => void | Promise<void>;
  isFirst?: boolean;
  isLast?: boolean;
}

const TOOL_NAMES = {
  MEMORY: "memory_tool",
  SEARCH_WEB: "search_web",
  SCRAPE_WEB: "scrape_web",
  GET_TIME_INFO: "get_time_info",
  CLIPBOARD: "clipboard_tool",
  ASK_USER: "ask_user",
  USE_SKILL: "use_skill",
  PROPOSE_PLAN: "propose_plan",
  SUBAGENT_DISPATCH: "subagent_dispatch",
  SUBAGENT_LIST: "subagent_list",
  SUBAGENT_GET: "subagent_get",
  SUBAGENT_CANCEL: "subagent_cancel",
} as const;

const MEMORY_ACTIONS = {
  CREATE: "create",
  EDIT: "edit",
  DELETE: "delete",
} as const;

const CLIPBOARD_ACTIONS = {
  READ: "read",
  WRITE: "write",
} as const;

function safeJsonParse(input: string): unknown {
  if (!input.trim()) return {};
  try {
    return JSON.parse(input);
  } catch {
    return {};
  }
}

function toJsonString(value: unknown): string {
  return JSON.stringify(value ?? {}, null, 2);
}

function getStringField(data: unknown, key: string): string | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const value = (data as Record<string, unknown>)[key];
  return typeof value === "string" ? value : undefined;
}

function getArrayField(data: unknown, key: string): unknown[] {
  if (!data || typeof data !== "object" || Array.isArray(data)) return [];
  const value = (data as Record<string, unknown>)[key];
  return Array.isArray(value) ? value : [];
}

function domainFromUrl(targetUrl: string) {
  try {
    return new URL(targetUrl).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function faviconUrl(targetUrl: string) {
  const domain = domainFromUrl(targetUrl);
  return domain ? `https://icons.duckduckgo.com/ip3/${encodeURIComponent(domain)}.ico` : "";
}

function googleFaviconUrl(targetUrl: string) {
  const domain = domainFromUrl(targetUrl);
  return domain
    ? `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=64`
    : "";
}

function SearchFavicon({
  icon,
  url,
  className,
}: {
  icon?: string;
  url: string;
  className?: string;
}) {
  const candidates = React.useMemo(
    () =>
      [icon, faviconUrl(url), googleFaviconUrl(url)].filter((item): item is string =>
        Boolean(item),
      ),
    [icon, url],
  );
  const [index, setIndex] = React.useState(0);
  const domain = domainFromUrl(url);

  React.useEffect(() => {
    setIndex(0);
  }, [url, icon]);

  // Always render the favicon on a small white tile so dark-on-dark logos (GitHub octocat,
  // mcpservers.org, etc.) stay legible when the user is on a dark theme. Without this the
  // black square that ships in the actual favicon disappears into the dark message card.
  if (candidates[index]) {
    return (
      <span
        className={cn(
          "inline-flex items-center justify-center overflow-hidden rounded bg-white p-[2px]",
          className,
        )}
      >
        <img
          alt=""
          className="h-full w-full object-contain"
          src={candidates[index]}
          onError={() => setIndex((current) => current + 1)}
        />
      </span>
    );
  }

  return (
    <span
      className={cn(
        "inline-flex items-center justify-center overflow-hidden rounded bg-muted",
        className,
      )}
    >
      <span className="flex h-full w-full items-center justify-center text-micro font-semibold text-muted-foreground">
        {(domain[0] ?? "?").toUpperCase()}
      </span>
    </span>
  );
}

function SearchFaviconRow({ items }: { items: unknown[] }) {
  const records = items
    .map((item) =>
      !item || typeof item !== "object" || Array.isArray(item)
        ? null
        : (item as Record<string, unknown>),
    )
    .filter((item): item is Record<string, unknown> => Boolean(item && item.url))
    .slice(0, 5);
  if (records.length === 0) return null;
  return (
    <span className="inline-flex items-center -space-x-1.5">
      {records.map((record, index) => (
        <SearchFavicon
          key={`${String(record.url)}-${index}`}
          className="size-[18px] rounded-full border border-background bg-muted"
          icon={typeof record.icon === "string" ? record.icon : undefined}
          url={String(record.url)}
        />
      ))}
    </span>
  );
}

function SearchResultMiniList({ items }: { items: unknown[] }) {
  const records = items
    .map((item) =>
      !item || typeof item !== "object" || Array.isArray(item)
        ? null
        : (item as Record<string, unknown>),
    )
    .filter((item): item is Record<string, unknown> => Boolean(item && item.url))
    .slice(0, 3);
  if (records.length === 0) return null;
  return (
    <div className="mt-1 grid gap-1">
      {records.map((record, index) => {
        const url = String(record.url);
        const title = typeof record.title === "string" ? record.title : url;
        const domain = typeof record.domain === "string" ? record.domain : domainFromUrl(url);
        return (
          <div
            key={`${url}-${index}`}
            className="flex min-w-0 items-center gap-2 rounded-md bg-background/60 px-2 py-1"
          >
            <SearchFavicon
              className="size-5 shrink-0 overflow-hidden rounded border bg-muted"
              icon={typeof record.icon === "string" ? record.icon : undefined}
              url={url}
            />
            <span className="min-w-0 flex-1 truncate text-xs text-foreground">{title}</span>
            {domain ? (
              <span className="shrink-0 text-micro text-muted-foreground">{domain}</span>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function getToolIcon(toolName: string, action?: string) {
  // Workspace read: file icon. write/edit/bash are extracted as top-level action cards.
  if (workspaceToolKind(toolName) === "read") return FileText;
  // Fallback search tools (grep/find/ls): read-only reconnaissance tools with dedicated icons
  if (toolName === "grep") return FileSearch;
  if (toolName === "find") return FileSearch;
  if (toolName === "ls") return FolderOpen;
  if (toolName === TOOL_NAMES.MEMORY) {
    if (action === MEMORY_ACTIONS.CREATE || action === MEMORY_ACTIONS.EDIT) {
      return BookHeart;
    }
    if (action === MEMORY_ACTIONS.DELETE) {
      return BookX;
    }
    return Wrench;
  }

  if (toolName === TOOL_NAMES.SEARCH_WEB) return Search;
  if (toolName === TOOL_NAMES.SCRAPE_WEB) return Globe;
  if (toolName === TOOL_NAMES.GET_TIME_INFO) return Clock3;

  if (toolName === TOOL_NAMES.CLIPBOARD) {
    if (action === CLIPBOARD_ACTIONS.WRITE) return ClipboardPaste;
    return Clipboard;
  }

  if (toolName === TOOL_NAMES.ASK_USER) return MessageCircleQuestion;
  if (toolName === TOOL_NAMES.USE_SKILL) return Sparkles;
  if (toolName === TOOL_NAMES.PROPOSE_PLAN) return ClipboardList;
  if (toolName.startsWith("subagent_")) return Bot;

  return Wrench;
}

function getToolTitle(toolName: string, args: unknown, t: TFunction): string {
  const action = getStringField(args, "action");

  {
    // Workspace read: relative path + offset/limit badge (single-line step format).
    const readTitle = workspaceReadTitle(toolName, JSON.stringify(args ?? {}), t);
    if (readTitle) return readTitle;
    // Single-line step title for fallback search tools (grep/find/ls)
    const reconTitle = workspaceReconTitle(toolName, JSON.stringify(args ?? {}), t);
    if (reconTitle) return reconTitle;
  }

  if (toolName === TOOL_NAMES.MEMORY) {
    if (action === MEMORY_ACTIONS.CREATE) return t("tool_part.memory_create");
    if (action === MEMORY_ACTIONS.EDIT) return t("tool_part.memory_edit");
    if (action === MEMORY_ACTIONS.DELETE) return t("tool_part.memory_delete");
  }

  if (toolName === TOOL_NAMES.SEARCH_WEB) {
    const query = getStringField(args, "query") ?? "";
    return query ? t("tool_part.search_web_with_query", { query }) : t("tool_part.search_web");
  }

  if (toolName === TOOL_NAMES.SCRAPE_WEB) return t("tool_part.scrape_web");
  if (toolName === TOOL_NAMES.GET_TIME_INFO) return t("tool_part.get_time_info");

  if (toolName === TOOL_NAMES.CLIPBOARD) {
    if (action === CLIPBOARD_ACTIONS.READ) return t("tool_part.clipboard_read");
    if (action === CLIPBOARD_ACTIONS.WRITE) return t("tool_part.clipboard_write");
  }

  if (toolName === TOOL_NAMES.ASK_USER) return t("tool_part.ask_user_title");
  if (toolName === TOOL_NAMES.PROPOSE_PLAN) return t("tool_part.propose_plan_title");
  if (toolName === TOOL_NAMES.SUBAGENT_DISPATCH) {
    const label = getStringField(args, "label") || getStringField(args, "task");
    return label ? t("tool_part.subagent_dispatch_with_label", { label }) : t("tool_part.subagent_dispatch");
  }
  if (toolName === TOOL_NAMES.SUBAGENT_LIST) return t("tool_part.subagent_list");
  if (toolName === TOOL_NAMES.SUBAGENT_GET) return t("tool_part.subagent_get");
  if (toolName === TOOL_NAMES.SUBAGENT_CANCEL) return t("tool_part.subagent_cancel");

  if (toolName === TOOL_NAMES.USE_SKILL) {
    const skillName = getStringField(args, "name");
    const skillPath = getStringField(args, "path");
    if (skillName && skillPath) {
      return t("tool_part.use_skill_with_name", { skillName: `${skillName}/${skillPath}` });
    }
    return skillName
      ? t("tool_part.use_skill_with_name", { skillName })
      : t("tool_part.use_skill");
  }

  return t("tool_part.tool_call_with_name", { toolName });
}

// Tool results are often plain text (fallback when JSON.parse fails). Render strings verbatim
// instead of double-stringifying (which escaped newlines), and objects as indented shiki JSON
// without the full code-block chrome. pre-wrap + break-words wraps long lines vertically.
// maxHeightClass caps inline card previews; drawers scroll via their outer container.
function JsonBlock({ value, maxHeightClass = "max-h-64" }: { value: unknown; maxHeightClass?: string }) {
  if (typeof value !== "string") {
    return (
      <div className={cn("overflow-y-auto rounded-md border bg-muted/30", maxHeightClass)}>
        <HighlightedCode code={toJsonString(value)} language="json" wrapLines preClassName="!text-xs" />
      </div>
    );
  }
  return (
    <pre className={cn("overflow-y-auto whitespace-pre-wrap break-words rounded-md border bg-muted/30 p-3 font-mono text-xs", maxHeightClass)}>
      {value}
    </pre>
  );
}

// Copy button for tool arguments/results: copies raw text (not double-stringified) for easy debugging.
function SectionCopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = React.useState(false);
  const timeoutRef = React.useRef(0);
  React.useEffect(() => () => window.clearTimeout(timeoutRef.current), []);
  return (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      aria-label={label}
      title={label}
      className="h-5 px-1 text-muted-foreground"
      onClick={async () => {
        if (copied) return;
        try {
          await copyTextToClipboard(text);
        } catch {
          return;
        }
        setCopied(true);
        timeoutRef.current = window.setTimeout(() => setCopied(false), 2000);
      }}
    >
      {copied ? <Check className="size-3" /> : <Clipboard className="size-3" />}
    </Button>
  );
}

function SearchWebPreview({ args, content }: { args: unknown; content: unknown }) {
  const { t } = useTranslation("message");
  const query = getStringField(args, "query") ?? "";
  const answer = getStringField(content, "answer");
  const items = getArrayField(content, "items");
  return (
    <div className="space-y-3">
      <div className="text-sm">
        {t("tool_part.search_query_label", { query: query || t("tool_part.empty") })}
      </div>
      {answer && (
        <div className="rounded-lg border bg-muted/50 p-3">
          <Markdown content={answer} className="text-sm" />
        </div>
      )}

      {items.length > 0 ? (
        <div className="space-y-2">
          {items.map((item, index) => {
            if (!item || typeof item !== "object" || Array.isArray(item)) {
              return null;
            }

            const record = item as Record<string, unknown>;
            const url = typeof record.url === "string" ? record.url : "";
            const title = typeof record.title === "string" ? record.title : "";
            const text = typeof record.text === "string" ? record.text : "";
            const domain =
              typeof record.domain === "string" ? record.domain : domainFromUrl(url) || url;
            const icon = typeof record.icon === "string" && record.icon ? record.icon : undefined;

            if (!url) return null;

            return (
              <a
                key={`${url}-${index}`}
                className="flex gap-3 rounded-lg border border-muted bg-card p-3 transition-colors hover:bg-muted/40"
                href={url}
                rel="noreferrer"
                target="_blank"
              >
                <SearchFavicon
                  className="mt-0.5 size-7 shrink-0 rounded-md border bg-muted object-contain"
                  icon={icon}
                  url={url}
                />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <span className="line-clamp-1 font-medium text-sm">{title || url}</span>
                    <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-micro text-muted-foreground">
                      {domain}
                    </span>
                  </span>
                  {text && (
                    <span className="mt-1 line-clamp-3 text-muted-foreground text-xs">{text}</span>
                  )}
                  <span className="mt-2 line-clamp-1 text-primary text-xs">{url}</span>
                </span>
              </a>
            );
          })}
        </div>
      ) : (
        <JsonBlock value={content} />
      )}
    </div>
  );
}

// use_skill: render SKILL.md (and .md companion files) as rich Markdown; other files stay plain monospace.
function UseSkillPreview({ args, content, rawText }: { args: unknown; content: unknown; rawText: string }) {
  const { t } = useTranslation("message");
  const skillPath = getStringField(args, "path");
  const body = getStringField(content, "content") ?? rawText;
  const renderAsMarkdown = !skillPath || skillPath.toLowerCase().endsWith(".md");
  return (
    <div className="space-y-3">
      <div>
        <div className="mb-1 flex items-center justify-between text-muted-foreground text-xs">
          <span>{t("tool_part.parameters")}</span>
          <SectionCopyButton text={toJsonString(args)} label={t("tool_part.copy")} />
        </div>
        <JsonBlock value={args} maxHeightClass="max-h-none" />
      </div>
      {body && (
        <div>
          <div className="mb-1 flex items-center justify-between text-muted-foreground text-xs">
            <span>{t("tool_part.result")}</span>
            <SectionCopyButton text={body} label={t("tool_part.copy")} />
          </div>
          {renderAsMarkdown ? (
            <div className="rounded-md border bg-muted/20 p-3">
              <Markdown content={body} className="text-sm" />
            </div>
          ) : (
            <JsonBlock value={body} maxHeightClass="max-h-none" />
          )}
        </div>
      )}
    </div>
  );
}

function ScrapeWebPreview({ content }: { content: unknown }) {
  const urls = getArrayField(content, "urls");

  if (urls.length === 0) {
    return <JsonBlock value={content} />;
  }

  return (
    <div className="space-y-3">
      {urls.map((item, index) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          return null;
        }

        const record = item as Record<string, unknown>;
        const url = typeof record.url === "string" ? record.url : "";
        const text = typeof record.content === "string" ? record.content : "";

        return (
          <div key={`${url}-${index}`} className="space-y-2 rounded-lg border p-3">
            <div className="line-clamp-1 text-muted-foreground text-xs">{url}</div>
            <div className="rounded-md border bg-muted/20 p-2">
              <Markdown content={text} className="text-sm" />
            </div>
          </div>
        );
      })}
    </div>
  );
}

interface AskUserToolStep {
  tool: UIToolPart;
}

// ask_user parsing/merging/serialization uses shared @server/tools/ask-user (matching backend and Android).
// selectionType: text (freeform) / single (chip fills input, editable) / multi (checkboxes + custom text).
function AskUserToolStep({
  tool,
  loading,
  messageCreatedAt,
  messageFinishedAt,
  awaitingApproval,
  onToolApproval,
  isFirst,
  isLast,
}: ToolPartProps) {
  const { t } = useTranslation("message");
  const [expanded, setExpanded] = React.useState(true);

  const args = React.useMemo(() => safeJsonParse(tool.input), [tool.input]);
  const questions = React.useMemo<AskUserQuestion[]>(() => {
    const normalized = normalizeAskUserQuestions((args as Record<string, unknown>)?.questions);
    return "error" in normalized ? [] : normalized.questions;
  }, [args]);

  // Per-question draft: text/single uses customText; multi also tracks a selected set.
  const [drafts, setDrafts] = React.useState<Record<string, { selected: string[]; customText: string }>>({});
  const [confirmingPartial, setConfirmingPartial] = React.useState(false);

  const isPending = tool.approvalState.type === "pending";
  const isAnswered = tool.approvalState.type === "answered";

  // Include user-wait time in elapsed duration; timer stays alive while generating or awaiting approval.
  const elapsedSeconds = useToolElapsedSeconds(tool, messageCreatedAt, messageFinishedAt, Boolean(loading) || (isPending && Boolean(awaitingApproval)));

  const firstQuestion = questions[0]?.question ?? "...";
  const title =
    questions.length <= 1
      ? firstQuestion
      : t("tool_part.ask_user_questions_count", { count: questions.length });

  const getDraft = (id: string) => drafts[id] ?? { selected: [], customText: "" };
  const patchDraft = (id: string, patch: Partial<{ selected: string[]; customText: string }>) => {
    setDrafts((prev) => ({ ...prev, [id]: { ...getDraft(id), ...prev[id], ...patch } }));
    setConfirmingPartial(false);
  };
  const toggleOption = (q: AskUserQuestion, option: string) => {
    const draft = getDraft(q.id);
    if (q.selectionType === "multi") {
      const selected = draft.selected.includes(option)
        ? draft.selected.filter((o) => o !== option)
        : [...draft.selected, option];
      patchDraft(q.id, { selected });
    } else {
      // single/text: clicking a chip fills the text input (editable); re-clicking does not clear it.
      patchDraft(q.id, { customText: option });
    }
  };

  const resolved = React.useMemo(
    () => buildAskUserAnswerMap(questions, Object.fromEntries(questions.map((q) => [q.id, getDraft(q.id)]))),
    // Recompute when drafts change; getDraft derives from drafts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [questions, drafts],
  );
  const answeredCount = questions.filter((q) => resolved[q.id]?.trim()).length;
  const anyAnswered = answeredCount > 0;
  const allAnswered = questions.length > 0 && answeredCount === questions.length;

  const doSubmit = () => {
    if (!onToolApproval || !anyAnswered) return;
    void onToolApproval(tool.toolCallId, true, "", serializeAskUserAnswer(resolved));
  };
  const handleSubmit = () => {
    if (!anyAnswered) return;
    // Confirm before submitting if any question is left blank (unanswered submitted as empty string).
    if (!allAnswered && !confirmingPartial) {
      setConfirmingPartial(true);
      return;
    }
    doSubmit();
  };

  // History replay: parse answered.answer via shared tolerant reader.
  const answeredValues = React.useMemo(
    () => (tool.approvalState.type === "answered" ? parseAskUserAnswer(tool.approvalState.answer) : {}),
    [tool.approvalState],
  );

  // Pending ask_user renders as a prominent standalone card in the message stream (extracted by
  // groupMessageParts) instead of being buried inside a collapsed ChainOfThought step.
  if (isPending && onToolApproval) {
    return (
      <div
        className="my-2 rounded-2xl border border-primary/40 bg-primary/5 px-4 py-3 shadow-sm ring-1 ring-primary/10"
        role="region"
        aria-live="polite"
      >
        <div className="flex items-start gap-2.5">
          <div className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full bg-primary/15 text-primary">
            <MessageCircleQuestion className="h-4 w-4" />
          </div>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold text-foreground">
                {t("tool_part.ask_user_waiting_title")}
              </span>
              <span className="size-1.5 animate-pulse rounded-full bg-primary" aria-hidden />
            </div>
            <p className="text-xs text-muted-foreground">{t("tool_part.ask_user_waiting_desc")}</p>
          </div>
        </div>

        <div className="mt-3 space-y-4">
          {questions.map((q) => {
            const draft = getDraft(q.id);
            const isMulti = q.selectionType === "multi";
            return (
              <div key={q.id} className="space-y-2">
                <div className="text-sm font-medium text-foreground">{q.question}</div>
                {q.options.length > 0 && q.selectionType !== "text" && (
                  <div className="flex flex-wrap gap-1.5" role={isMulti ? "group" : "radiogroup"}>
                    {q.options.map((option) => {
                      const active = isMulti ? draft.selected.includes(option) : draft.customText === option;
                      return (
                        <button
                          key={option}
                          type="button"
                          role={isMulti ? "checkbox" : "radio"}
                          aria-checked={active}
                          onClick={() => toggleOption(q, option)}
                          className={cn(
                            "inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs transition-colors",
                            active
                              ? "border-primary bg-primary text-primary-foreground"
                              : "border-primary/40 bg-background text-foreground hover:border-primary hover:bg-primary/10",
                          )}
                        >
                          {isMulti && active && <Check className="h-3 w-3" aria-hidden />}
                          {option}
                        </button>
                      );
                    })}
                  </div>
                )}
                <Input
                  value={draft.customText}
                  onChange={(e) => patchDraft(q.id, { customText: e.target.value })}
                  placeholder={
                    q.selectionType === "text" || q.options.length === 0
                      ? q.question
                      : isMulti
                        ? t("tool_part.ask_user_custom_placeholder_multi")
                        : t("tool_part.ask_user_custom_placeholder")
                  }
                  className="text-sm"
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey && anyAnswered) {
                      e.preventDefault();
                      handleSubmit();
                    }
                  }}
                />
              </div>
            );
          })}

          <div className="flex items-center justify-end gap-2">
            {confirmingPartial && !allAnswered && (
              <span className="mr-auto text-xs text-amber-600 dark:text-amber-500">
                {t("tool_part.ask_user_submit_partial_confirm", {
                  count: questions.length - answeredCount,
                })}
              </span>
            )}
            <Button size="sm" disabled={!anyAnswered} onClick={handleSubmit}>
              <Send className="mr-1.5 h-3.5 w-3.5" />
              {confirmingPartial && !allAnswered
                ? t("tool_part.ask_user_submit_anyway")
                : t("tool_part.ask_user_submit")}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  // Non-pending (answered/rejected/history) stays in the ChainOfThought step style.
  return (
    <ControlledChainOfThoughtStep
      expanded={expanded}
      onExpandedChange={setExpanded}
      isFirst={isFirst}
      isLast={isLast}
      active={loading}
      icon={
        loading ? (
          <Loader2 className="h-4 w-4 animate-spin text-primary" />
        ) : (
          <MessageCircleQuestion className="h-4 w-4 text-primary" />
        )
      }
      label={<span className="text-foreground line-clamp-2 text-xs font-medium">{title}</span>}
      extra={elapsedSeconds !== null ? <ElapsedBadge seconds={elapsedSeconds} running={Boolean(loading)} /> : undefined}
    >
      <div className="space-y-3 w-full">
        {questions.map((q) => (
          <div key={q.id} className="space-y-1.5">
            {questions.length > 1 && <div className="text-sm text-foreground">{q.question}</div>}
            {isAnswered ? (
              <div className="text-sm text-primary whitespace-pre-wrap">{answeredValues[q.id] ?? ""}</div>
            ) : null}
          </div>
        ))}
      </div>
    </ControlledChainOfThoughtStep>
  );
}


function ProposePlanToolStep({
  tool,
  onToolApproval,
}: ToolPartProps) {
  const { t } = useTranslation("message");

  const args = React.useMemo(() => safeJsonParse(tool.input) as Record<string, unknown> | null, [tool.input]);
  const title = String(args?.title ?? "Implementation Plan");
  const overview = typeof args?.overview === "string" ? args.overview : "";
  const steps = Array.isArray(args?.steps) ? args.steps.map(String) : [];
  const planMarkdown = typeof args?.plan_markdown === "string" ? args.plan_markdown : "";

  const isPending = tool.approvalState.type === "pending";
  const isApproved = tool.approvalState.type === "approved" || tool.approvalState.type === "answered";
  const isDenied = tool.approvalState.type === "denied";

  const handleApprove = () => {
    if (!onToolApproval) return;
    void onToolApproval(tool.toolCallId, true, "", "");
  };

  const handleDecline = () => {
    if (!onToolApproval) return;
    void onToolApproval(tool.toolCallId, false, "Plan declined by user", "");
  };

  if (isPending && onToolApproval) {
    return (
      <div
        className="my-3 rounded-2xl border border-primary/40 bg-primary/5 p-4 shadow-sm ring-1 ring-primary/10"
        role="region"
        aria-live="polite"
      >
        <div className="flex items-start gap-3">
          <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full bg-primary/20 text-primary">
            <ClipboardList className="h-5 w-5" />
          </div>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex items-center gap-2">
              <span className="text-base font-semibold text-foreground">
                {title}
              </span>
              <span className="rounded-full bg-primary/20 px-2 py-0.5 text-xs font-medium text-primary">
                Plan Mode
              </span>
              <span className="size-2 animate-pulse rounded-full bg-primary" aria-hidden />
            </div>
            <p className="text-xs text-muted-foreground">{t("tool_part.propose_plan_waiting_desc")}</p>
          </div>
        </div>

        {overview ? (
          <div className="mt-3 text-sm text-foreground/90 bg-background/50 rounded-lg p-3 border border-border/40">
            {overview}
          </div>
        ) : null}

        {steps.length > 0 ? (
          <div className="mt-3 space-y-1.5">
            <span className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
              {t("tool_part.propose_plan_steps", { count: steps.length })}
            </span>
            <ul className="space-y-1 text-sm">
              {steps.map((step, idx) => (
                <li key={idx} className="flex items-start gap-2 bg-background/30 rounded px-2.5 py-1.5 border border-border/30">
                  <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-primary/15 text-[11px] font-medium text-primary mt-0.5">
                    {idx + 1}
                  </span>
                  <span className="flex-1 text-foreground/90">{step}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {planMarkdown ? (
          <details className="mt-3 rounded-lg border border-border/40 bg-background/30 p-2 text-xs">
            <summary className="cursor-pointer font-medium text-muted-foreground hover:text-foreground">
              {t("tool_part.propose_plan_details")}
            </summary>
            <div className="mt-2 whitespace-pre-wrap font-mono text-[11px] text-foreground/80 max-h-48 overflow-y-auto">
              {planMarkdown}
            </div>
          </details>
        ) : null}

        <div className="mt-4 flex items-center justify-end gap-2 border-t border-border/30 pt-3">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={handleDecline}
            className="text-xs text-muted-foreground hover:text-destructive"
          >
            <X className="mr-1 h-3.5 w-3.5" />
            {t("tool_part.propose_plan_decline")}
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={handleApprove}
            className="text-xs bg-primary text-primary-foreground hover:bg-primary/90 shadow-sm"
          >
            <Check className="mr-1 h-3.5 w-3.5" />
            {t("tool_part.propose_plan_accept")}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="my-2 rounded-xl border border-border/60 bg-muted/20 p-3">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <ClipboardList className="h-4 w-4 text-primary" />
          <span className="text-sm font-medium">{title}</span>
        </div>
        {isApproved ? (
          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-xs font-medium text-emerald-600 dark:text-emerald-400">
            <Check className="h-3 w-3" />
            {t("tool_part.propose_plan_approved_badge")}
          </span>
        ) : isDenied ? (
          <span className="inline-flex items-center gap-1 rounded-full bg-destructive/15 px-2 py-0.5 text-xs font-medium text-destructive">
            <X className="h-3 w-3" />
            {t("tool_part.propose_plan_declined_badge")}
          </span>
        ) : null}
      </div>
      {overview ? <p className="mt-1 text-xs text-muted-foreground">{overview}</p> : null}
    </div>
  );
}


function SubAgentDispatchToolStep({
  tool,
  loading,
}: ToolPartProps) {
  const { t } = useTranslation("message");
  const args = React.useMemo(() => safeJsonParse(tool.input) as Record<string, unknown> | null, [tool.input]);
  const task = getStringField(args, "task") || "";
  const label = getStringField(args, "label") || task.slice(0, 50);
  const agent = getStringField(args, "agent") || "";
  const isBackground = Boolean(args?.run_in_background);

  const outputText = React.useMemo(
    () =>
      tool.output
        .filter((part): part is UITextPart => part.type === "text")
        .map((part) => part.text)
        .join("\n"),
    [tool.output],
  );
  const outputObj = React.useMemo(() => safeJsonParse(outputText) as Record<string, unknown> | null, [outputText]);

  const status = String(outputObj?.status ?? (loading ? "running" : "completed"));
  const resultText = typeof outputObj?.result === "string" ? outputObj.result : null;
  const errorText = typeof outputObj?.error === "string" ? outputObj.error : null;
  const runId = typeof outputObj?.id === "string" ? outputObj.id : null;

  const [expanded, setExpanded] = React.useState(false);
  const [cancelling, setCancelling] = React.useState(false);

  const handleCancel = async () => {
    if (!runId) return;
    setCancelling(true);
    try {
      await api.post(`subagents/runs/${runId}/cancel`, {});
      toast.success(t("tool_part.subagent_cancelled", "Sub-agent cancelled"));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setCancelling(false);
    }
  };

  const isRunning = status === "running" || status === "pending" || loading;
  const isSucceeded = status === "succeeded";
  const isFailed = status === "failed" || status === "timed_out";
  const isCancelled = status === "cancelled";

  return (
    <div className="my-2 overflow-hidden rounded-xl border border-border/70 bg-card p-3 shadow-sm">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
            <Bot className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="font-medium text-xs truncate max-w-[200px] sm:max-w-xs">{label}</span>
              {agent && (
                <span className="rounded-full bg-secondary px-1.5 py-0.5 text-[10px] font-medium text-secondary-foreground">
                  {agent}
                </span>
              )}
              {isBackground && (
                <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                  Background
                </span>
              )}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {isRunning ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-primary/15 px-2 py-0.5 text-[11px] font-medium text-primary animate-pulse">
              <span className="size-1.5 rounded-full bg-primary" />
              Running
            </span>
          ) : isSucceeded ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
              <Check className="h-3 w-3" />
              Finished
            </span>
          ) : isFailed ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-destructive/15 px-2 py-0.5 text-[11px] font-medium text-destructive">
              <X className="h-3 w-3" />
              Failed
            </span>
          ) : isCancelled ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
              Cancelled
            </span>
          ) : null}

          {isRunning && runId && (
            <Button
              variant="ghost"
              size="sm"
              className="h-6 px-1.5 text-[11px] text-destructive hover:bg-destructive/10"
              onClick={handleCancel}
              disabled={cancelling}
            >
              Cancel
            </Button>
          )}
        </div>
      </div>

      {task && task !== label && (
        <p className="mt-1.5 text-xs text-muted-foreground line-clamp-2">{task}</p>
      )}

      {errorText && (
        <div className="mt-2 rounded-lg bg-destructive/10 p-2 text-xs text-destructive">
          {errorText}
        </div>
      )}

      {resultText && (
        <div className="mt-2 border-t pt-2">
          <button
            type="button"
            onClick={() => setExpanded(!expanded)}
            className="flex w-full items-center justify-between text-[11px] font-medium text-muted-foreground hover:text-foreground"
          >
            <span>{expanded ? "Hide sub-agent findings" : "Show sub-agent findings"}</span>
            <ChevronDown className={`h-3.5 w-3.5 transition-transform ${expanded ? "rotate-180" : ""}`} />
          </button>
          {expanded && (
            <div className="mt-1.5 rounded-lg bg-muted/30 p-2.5 text-xs whitespace-pre-wrap leading-relaxed max-h-60 overflow-y-auto">
              {resultText}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function ToolPart({
  tool,
  loading = false,
  messageCreatedAt,
  messageFinishedAt,
  awaitingApproval,
  onToolApproval,
  isFirst,
  isLast,
}: ToolPartProps) {
  if (tool.toolName === TOOL_NAMES.SUBAGENT_DISPATCH) {
    return (
      <SubAgentDispatchToolStep
        tool={tool}
        loading={loading}
        messageCreatedAt={messageCreatedAt}
        messageFinishedAt={messageFinishedAt}
        awaitingApproval={awaitingApproval}
        onToolApproval={onToolApproval}
        isFirst={isFirst}
        isLast={isLast}
      />
    );
  }
  if (tool.toolName === TOOL_NAMES.PROPOSE_PLAN) {
    return (
      <ProposePlanToolStep
        tool={tool}
        loading={loading}
        messageCreatedAt={messageCreatedAt}
        messageFinishedAt={messageFinishedAt}
        awaitingApproval={awaitingApproval}
        onToolApproval={onToolApproval}
        isFirst={isFirst}
        isLast={isLast}
      />
    );
  }
  if (tool.toolName === TOOL_NAMES.ASK_USER || tool.toolName === TOOL_NAMES.PROPOSE_PLAN) {
    return null;
  }
  if (false && tool.toolName === TOOL_NAMES.ASK_USER) {
    return (
      <AskUserToolStep
        tool={tool}
        loading={loading}
        messageCreatedAt={messageCreatedAt}
        messageFinishedAt={messageFinishedAt}
        awaitingApproval={awaitingApproval}
        onToolApproval={onToolApproval}
        isFirst={isFirst}
        isLast={isLast}
      />
    );
  }

  const { t } = useTranslation("message");
  const [expanded, setExpanded] = React.useState(true);
  const [drawerOpen, setDrawerOpen] = React.useState(false);

  const args = React.useMemo(() => safeJsonParse(tool.input), [tool.input]);

  const outputText = React.useMemo(
    () =>
      tool.output
        .filter((part): part is UITextPart => part.type === "text")
        .map((part) => part.text)
        .join("\n"),
    [tool.output],
  );

  const outputContent = React.useMemo(() => safeJsonParse(outputText), [outputText]);

  const hasMediaOutput = React.useMemo(
    () => tool.output.some((p) => p.type === "image" || p.type === "video" || p.type === "audio"),
    [tool.output],
  );

  const memoryAction = getStringField(args, "action");
  const title = getToolTitle(tool.toolName, args, t);
  const isPending = tool.approvalState.type === "pending";
  const isDenied = tool.approvalState.type === "denied";
  const deniedReason =
    tool.approvalState.type === "denied" ? (tool.approvalState.reason ?? "") : "";
  const isExecuted = tool.output.length > 0;

  // Structured diagnosis for MCP tool failures: parse MCP_TOOL_FAILURE header from {error} output
  // and render an inline failure block. Returns null for non-MCP failures.
  const mcpFailure = React.useMemo(() => {
    for (const part of tool.output) {
      if (part.type !== undefined) continue; // only match bare {error} payload
      const text = (part as { error?: unknown }).error;
      if (typeof text !== "string" || !text.startsWith("MCP_TOOL_FAILURE ")) continue;
      const head = text.slice(0, text.indexOf("\n") === -1 ? undefined : text.indexOf("\n"));
      const get = (k: string) => new RegExp(`${k}=([^\\s]+)`).exec(head)?.[1];
      const kind = get("kind") ?? "unknown";
      const server = (() => { try { return JSON.parse(get("server") ?? `""`) as string; } catch { return ""; } })();
      return { kind, server, retryable: get("retryable") === "true" };
    }
    return null;
  }, [tool.output]);

  const hasExtraContent =
    (tool.toolName === TOOL_NAMES.MEMORY &&
      (memoryAction === MEMORY_ACTIONS.CREATE || memoryAction === MEMORY_ACTIONS.EDIT) &&
      Boolean(getStringField(outputContent, "content"))) ||
    (tool.toolName === TOOL_NAMES.SEARCH_WEB &&
      (Boolean(getStringField(outputContent, "answer")) ||
        getArrayField(outputContent, "items").length > 0)) ||
    (tool.toolName === TOOL_NAMES.SCRAPE_WEB && Boolean(getStringField(args, "url"))) ||
    isDenied ||
    mcpFailure !== null ||
    hasMediaOutput;

  const canOpenDrawer = isPending || isExecuted;
  const Icon = getToolIcon(tool.toolName, memoryAction);
  // Elapsed duration (approval wait + execution), preferring tool timestamps over message-level fallback.
  // Timer stays alive while generating (until output arrives) or awaiting approval.
  const elapsedSeconds = useToolElapsedSeconds(tool, messageCreatedAt, messageFinishedAt, Boolean(loading) || (isPending && Boolean(awaitingApproval)));

  const handleApprove = async (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (!onToolApproval) return;
    await onToolApproval(tool.toolCallId, true, "");
  };

  const handleDeny = async (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (!onToolApproval) return;
    const reason = window.prompt(t("tool_part.deny_reason_prompt"), "");
    if (reason === null) return;
    await onToolApproval(tool.toolCallId, false, reason);
  };

  return (
    <>
      <ControlledChainOfThoughtStep
        expanded={expanded}
        onExpandedChange={setExpanded}
        isFirst={isFirst}
        isLast={isLast}
        active={loading}
        icon={
          loading ? (
            <Loader2 className="h-4 w-4 animate-spin text-primary" />
          ) : (
            <Icon className="h-4 w-4 text-primary" />
          )
        }
        label={<span className="text-foreground line-clamp-2 text-xs font-medium">{title}</span>}
        extra={
          <span className="flex shrink-0 items-center gap-1.5">
            {isPending && onToolApproval ? (
              <span className="flex items-center gap-1">
                <Button onClick={handleDeny} size="icon-xs" type="button" variant="secondary">
                  <X className="h-3.5 w-3.5" />
                </Button>
                <Button onClick={handleApprove} size="icon-xs" type="button" variant="secondary">
                  <Check className="h-3.5 w-3.5" />
                </Button>
              </span>
            ) : null}
            {elapsedSeconds !== null ? <ElapsedBadge seconds={elapsedSeconds} running={loading} /> : null}
          </span>
        }
        onClick={canOpenDrawer ? () => setDrawerOpen(true) : undefined}
      >
        {hasExtraContent && (
          <div className="space-y-1">
            {tool.toolName === TOOL_NAMES.MEMORY &&
              (memoryAction === MEMORY_ACTIONS.CREATE || memoryAction === MEMORY_ACTIONS.EDIT) && (
                <div className="line-clamp-3 text-muted-foreground text-xs">
                  {getStringField(outputContent, "content")}
                </div>
              )}

            {tool.toolName === TOOL_NAMES.SEARCH_WEB && getStringField(outputContent, "answer") && (
              <div className="line-clamp-3 text-muted-foreground text-xs">
                {getStringField(outputContent, "answer")}
              </div>
            )}

            {tool.toolName === TOOL_NAMES.SEARCH_WEB &&
              getArrayField(outputContent, "items").length > 0 && (
                <>
                  <div className="flex items-center gap-2 text-muted-foreground text-xs">
                    <SearchFaviconRow items={getArrayField(outputContent, "items")} />
                    <span>
                      {t("tool_part.search_results_count", {
                        count: getArrayField(outputContent, "items").length,
                      })}
                    </span>
                  </div>
                  <SearchResultMiniList items={getArrayField(outputContent, "items")} />
                </>
              )}

            {tool.toolName === TOOL_NAMES.SCRAPE_WEB && getStringField(args, "url") && (
              <div className="line-clamp-2 text-muted-foreground text-xs">
                {getStringField(args, "url")}
              </div>
            )}

            {isDenied && (
              <div className="text-destructive text-xs">
                {deniedReason
                  ? t("tool_part.denied_with_reason", { reason: deniedReason })
                  : t("tool_part.denied")}
              </div>
            )}

            {mcpFailure !== null && (
              <div className="flex items-center gap-1.5 text-destructive text-xs">
                <span className="size-1.5 shrink-0 rounded-full bg-destructive" />
                <span>
                  {t(`tool_part.mcp_failed_${mcpFailure.kind}`, {
                    server: mcpFailure.server,
                    defaultValue: t("tool_part.mcp_failed_unknown", { server: mcpFailure.server }),
                  })}
                </span>
              </div>
            )}

            {hasMediaOutput && (
              <div className="flex flex-wrap gap-1">
                {tool.output.map((part, i) => {
                  if (part.type === "image") {
                    return (
                      <img
                        key={i}
                        alt=""
                        className="h-16 w-auto rounded border border-muted object-contain"
                        src={resolveFileUrl(part.url)}
                      />
                    );
                  }
                  if (part.type === "video") {
                    return (
                      <span
                        key={i}
                        className="inline-flex items-center gap-1 rounded border border-muted bg-muted/30 px-2 py-1 text-muted-foreground text-xs"
                      >
                        <Video className="h-3 w-3" />
                        video
                      </span>
                    );
                  }
                  if (part.type === "audio") {
                    return (
                      <span
                        key={i}
                        className="inline-flex items-center gap-1 rounded border border-muted bg-muted/30 px-2 py-1 text-muted-foreground text-xs"
                      >
                        <AudioLines className="h-3 w-3" />
                        audio
                      </span>
                    );
                  }
                  return null;
                })}
              </div>
            )}
          </div>
        )}
      </ControlledChainOfThoughtStep>

      <DetailDrawer
        open={drawerOpen}
        onOpenChange={setDrawerOpen}
        title={title}
        description={t("tool_part.tool_name_label", { toolName: tool.toolName })}
      >
        {tool.toolName === TOOL_NAMES.SEARCH_WEB && isExecuted ? (
          <SearchWebPreview args={args} content={outputContent} />
        ) : tool.toolName === TOOL_NAMES.SCRAPE_WEB && isExecuted ? (
          <ScrapeWebPreview content={outputContent} />
        ) : tool.toolName === TOOL_NAMES.USE_SKILL && isExecuted ? (
          <UseSkillPreview args={args} content={outputContent} rawText={outputText} />
        ) : (
          <div className="space-y-3">
            <div>
              <div className="mb-1 flex items-center justify-between text-muted-foreground text-xs">
                <span>{t("tool_part.parameters")}</span>
                <SectionCopyButton text={toJsonString(args)} label={t("tool_part.copy")} />
              </div>
              <JsonBlock value={args} maxHeightClass="max-h-none" />
            </div>
            {isExecuted && (
              <div className="space-y-2">
                <div className="mb-1 flex items-center justify-between text-muted-foreground text-xs">
                  <span>{t("tool_part.result")}</span>
                  <SectionCopyButton text={outputText} label={t("tool_part.copy")} />
                </div>
                {tool.output.map((part, i) => {
                  if (part.type === "text") {
                    let parsed: unknown;
                    try {
                      parsed = JSON.parse(part.text);
                    } catch {
                      parsed = part.text;
                    }
                    // Structured JSON stays monospace; plain text (natural language/Markdown) renders as rich text.
                    if (parsed !== null && typeof parsed === "object") {
                      return <JsonBlock key={i} value={parsed} maxHeightClass="max-h-none" />;
                    }
                    return (
                      <div key={i} className="rounded-md border bg-muted/20 p-3">
                        <Markdown
                          content={typeof parsed === "string" ? parsed : part.text}
                          className="text-sm"
                        />
                      </div>
                    );
                  }
                  if (part.type === "image")
                    return <ImagePartRenderer key={i} url={part.url} />;
                  if (part.type === "video")
                    return <VideoPartRenderer key={i} url={part.url} />;
                  if (part.type === "audio")
                    return <AudioPartRenderer key={i} url={part.url} />;
                  return null;
                })}
              </div>
            )}
            {!isExecuted && (
              <div className="text-muted-foreground text-sm">{t("tool_part.not_executed")}</div>
            )}
          </div>
        )}
      </DetailDrawer>
    </>
  );
}

/**
 * Top-level "awaiting user approval" card. Pending tools (ask_user or approval-gated MCP/workspace tools)
 * are extracted from ChainOfThought and rendered here so it's obvious the AI is paused waiting for input.
 *
 * - ask_user: delegates to ToolStepPart's prominent pending AskUserToolStep card.
 * - Other tools (e.g. MCP): wraps ToolStepPart in an attention banner with action summary.
 */
export function PendingToolAttentionCard({
  tool,
  loading,
  messageCreatedAt,
  messageFinishedAt,
  awaitingApproval,
  onToolApproval,
}: {
  tool: UIToolPart;
  loading?: boolean;
  /** Keep ticking while pending (approval wait counts toward step duration). */
  messageCreatedAt?: string;
  messageFinishedAt?: string | null;
  /** See ToolPartProps: whether the approval wait is still active. */
  awaitingApproval?: boolean;
  onToolApproval?: ToolPartProps["onToolApproval"];
}) {
  const { t } = useTranslation("message");
  // Card is always pending: timer liveness depends only on awaitingApproval.
  const elapsedSeconds = useToolElapsedSeconds(tool, messageCreatedAt, messageFinishedAt, Boolean(loading) || Boolean(awaitingApproval));

  // ask_user already renders its own prominent card; no outer banner needed.
  if (tool.toolName === TOOL_NAMES.ASK_USER) {
    return (
      <AskUserToolStep
        tool={tool}
        loading={loading}
        messageCreatedAt={messageCreatedAt}
        messageFinishedAt={messageFinishedAt}
        awaitingApproval={awaitingApproval}
        onToolApproval={onToolApproval}
      />
    );
  }

  // Workspace tools: dedicated approval card with amber accent bar showing full command/path.
  if (workspaceToolKind(tool.toolName)) {
    return <WorkspaceApprovalCard tool={tool} onToolApproval={onToolApproval} />;
  }

  const args = (() => {
    try {
      return JSON.parse(tool.input || "{}");
    } catch {
      return {};
    }
  })();

  const handleApprove = async () => {
    if (!onToolApproval) return;
    await onToolApproval(tool.toolCallId, true, "");
  };

  const handleDeny = async () => {
    if (!onToolApproval) return;
    const reason = window.prompt(t("tool_part.deny_reason_prompt"), "");
    if (reason === null) return;
    await onToolApproval(tool.toolCallId, false, reason);
  };

  const argsPreview = (() => {
    try {
      const json = JSON.stringify(args, null, 2);
      // Truncate overly long argument preview to keep card height reasonable
      return json.length > 400 ? `${json.slice(0, 400)}…` : json;
    } catch {
      return tool.input || "";
    }
  })();

  return (
    <div
      className="my-2 rounded-2xl border border-primary/40 bg-primary/5 px-4 py-3 shadow-sm ring-1 ring-primary/10"
      role="region"
      aria-live="polite"
    >
      <div className="flex items-start gap-2.5">
        <div className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full bg-primary/15 text-primary">
          <Wrench className="h-4 w-4" />
        </div>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold text-foreground">
              {t("tool_part.pending_approval_title")}
            </span>
            <span className="size-1.5 animate-pulse rounded-full bg-primary" aria-hidden />
            {elapsedSeconds !== null ? <ElapsedBadge seconds={elapsedSeconds} running /> : null}
          </div>
          <p className="text-xs text-muted-foreground">
            {t("tool_part.pending_approval_desc", { toolName: tool.toolName })}
          </p>
        </div>
      </div>

      {argsPreview && argsPreview !== "{}" ? (
        <pre className="mt-3 max-h-40 overflow-auto rounded-md border border-border/50 bg-background/60 px-3 py-2 font-mono text-xs text-foreground">
          <code>{argsPreview}</code>
        </pre>
      ) : null}

      <div className="mt-3 flex justify-end gap-2">
        <Button size="sm" variant="outline" onClick={handleDeny} disabled={!onToolApproval}>
          <X className="mr-1.5 h-3.5 w-3.5" />
          {t("tool_part.pending_deny")}
        </Button>
        <Button size="sm" onClick={handleApprove} disabled={!onToolApproval}>
          <Check className="mr-1.5 h-3.5 w-3.5" />
          {t("tool_part.pending_approve")}
        </Button>
      </div>
    </div>
  );
}
