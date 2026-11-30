import * as React from "react";
import { Streamdown, type PluginConfig } from "streamdown";
import { cjk } from "@streamdown/cjk";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import { cn } from "~/lib/utils";
import { useSettingsStore } from "~/stores";
import { CodeBlock } from "./code-block";
import { MarkdownTable } from "./table";
import {
  advanceFrozenPrefix,
  EMPTY_FROZEN_PREFIX,
  tailRenderIntervalMs,
  type FrozenPrefix,
} from "./frozen-prefix";
import "katex/dist/katex.min.css";
import "./markdown.css";
import "streamdown/styles.css";

// Do not override rehypePlugins: keep Streamdown's default raw -> sanitize (defaultSchema) -> harden
// pipeline for untrusted LLM output. Wire math via plugins.math (remarkPlugin parses $..$, rehypePlugin
// renders KaTeX after sanitize/harden so KaTeX output isn't stripped). GFM is included by default.
// Must be a module-level constant so Streamdown's memoization doesn't rebuild the tree on every token delta.
const STREAMDOWN_PLUGINS: PluginConfig = {
  cjk,
  math: { name: "katex", type: "math", remarkPlugin: remarkMath, rehypePlugin: rehypeKatex },
};

// Stable module-level references for controls/linkSafety so Streamdown's internal context doesn't
// bust block-level memoization on every render (omitting linkSafety creates a new default object).
const STREAMDOWN_CONTROLS = { code: false, mermaid: false } as const;
const STREAMDOWN_LINK_SAFETY = { enabled: true } as const;

// Regex patterns for preprocessing
const INLINE_LATEX_REGEX = /\\\((.+?)\\\)/g;
const BLOCK_LATEX_REGEX = /\\\[(.+?)\\\]/gs;
const CODE_BLOCK_REGEX = /```[\s\S]*?```|`[^`\n]*`/g;
// Collapse newlines inside block LaTeX (matching Android) so KaTeX doesn't fail to render.
const LATEX_BLOCK_LINE_BREAK_REGEX = /[ \t]*\r?\n[ \t]*/g;

// Preprocess markdown content
function preProcess(content: string): string {
  // Find all code block positions
  const codeBlocks: { start: number; end: number }[] = [];
  let match;
  const codeBlockRegex = new RegExp(CODE_BLOCK_REGEX.source, "g");
  while ((match = codeBlockRegex.exec(content)) !== null) {
    codeBlocks.push({ start: match.index, end: match.index + match[0].length });
  }

  // Check if position is inside a code block
  const isInCodeBlock = (position: number): boolean => {
    return codeBlocks.some((range) => position >= range.start && position < range.end);
  };

  // Replace inline formulas \( ... \) to $ ... $, skip code blocks
  let result = content.replace(
    new RegExp(INLINE_LATEX_REGEX.source, "g"),
    (match, group1, offset) => {
      if (isInCodeBlock(offset)) {
        return match;
      }
      return `$${group1}$`;
    },
  );

  // Replace block formulas \[ ... \] to $$ ... $$, skip code blocks
  result = result.replace(new RegExp(BLOCK_LATEX_REGEX.source, "gs"), (match, group1, offset) => {
    if (isInCodeBlock(offset)) {
      return match;
    }
    const formula = String(group1).trim().replace(LATEX_BLOCK_LINE_BREAK_REGEX, " ");
    return `$$${formula}$$`;
  });

  result = result.replace(
    /(?<![A-Za-z0-9_])\[?\s*citation\s*[:：]?\s*([A-Za-z]?\d+)\s*\]?/gi,
    (match, id, offset) => {
      if (isInCodeBlock(offset)) return match;
      return `[citation,source](#${String(id).replace(/^s/i, "")})`;
    },
  );

  // Rewrite citation links to fragment form (#id) so rehype-harden allows them through
  // instead of replacing bare relative IDs with "[blocked]". (?!#) keeps this idempotent.
  return result.replace(
    /\[citation,([^\]]*)\]\((?!#)([^)\s]+)\)/g,
    (match, domain, id, offset) =>
      isInCodeBlock(offset) ? match : `[citation,${domain}](#${id})`,
  );
}

// Adaptive throttle for large active streaming tails (see frozen-prefix.ts tailRenderIntervalMs).
// Interval 0 passes through directly; throttled mode batches updates via ref until animation ends or tail shrinks.
function useAdaptiveTail(tail: string, isAnimating: boolean): string {
  const [displayed, setDisplayed] = React.useState(tail);
  const tailRef = React.useRef(tail);
  tailRef.current = tail;
  const lastCommitRef = React.useRef(0);
  const timerRef = React.useRef<number | null>(null);

  const intervalMs = isAnimating ? tailRenderIntervalMs(tail.length) : 0;

  React.useEffect(() => {
    if (intervalMs === 0) return;
    const commit = () => {
      timerRef.current = null;
      lastCommitRef.current = performance.now();
      setDisplayed(tailRef.current);
    };
    const sinceLast = performance.now() - lastCommitRef.current;
    if (sinceLast >= intervalMs) {
      commit();
      return;
    }
    if (timerRef.current === null) {
      timerRef.current = window.setTimeout(commit, intervalMs - sinceLast);
    }
  }, [tail, intervalMs]);
  React.useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  return intervalMs === 0 ? tail : displayed;
}

// Streaming prefix freezing: reduces per-frame render cost from O(full text) to O(active tail).
// Pure logic lives in frozen-prefix.ts; advancing the ref during render is idempotent and StrictMode-safe.
function useFrozenPrefix(content: string, isAnimating: boolean): FrozenPrefix {
  const ref = React.useRef<FrozenPrefix>(EMPTY_FROZEN_PREFIX);
  if (!isAnimating) {
    ref.current = EMPTY_FROZEN_PREFIX;
    return EMPTY_FROZEN_PREFIX;
  }
  ref.current = advanceFrozenPrefix(ref.current, content, preProcess);
  return ref.current;
}

type MarkdownProps = {
  content: string;
  className?: string;
  onClickCitation?: (id: string) => void;
  /**
   * Optional map of citation id → 1-based display ordinal. When set, `[citation,domain](id)`
   * badges show the ordinal (e.g. `[1]`) instead of the raw id (e.g. `8905cd`). Built by
   * the message renderer from the message's annotations + search tool outputs.
   */
  citationOrdinalMap?: Map<string, number>;
  isAnimating?: boolean;
};

function getNodeText(node: React.ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(getNodeText).join("");
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return getNodeText(node.props.children);
  }
  return "";
}

export default function Markdown({
  content,
  className,
  onClickCitation,
  citationOrdinalMap,
  isAnimating = false,
}: MarkdownProps) {
  const displaySetting = useSettingsStore((state) => state.settings?.displaySetting);
  const frozenPrefix = useFrozenPrefix(content, isAnimating);
  const rawTail = frozenPrefix.raw ? content.slice(frozenPrefix.raw.length) : content;
  // Throttle large growing tails; small tails and completed messages pass through directly
  const activeTail = useAdaptiveTail(rawTail, isAnimating);
  // During streaming, only preprocess the active tail (frozen prefix is preprocessed incrementally);
  // once complete, prefix is empty and this covers the entire content.
  const processedTail = React.useMemo(() => preProcess(activeTail), [activeTail]);

  // Memoize custom components so Streamdown's internal memo doesn't remount them on every streaming delta.
  const components = React.useMemo<
    NonNullable<Parameters<typeof Streamdown>[0]["components"]>
  >(
    () => ({
      pre: ({ children }) => <>{children}</>,
      // Custom table wrapper (replaces Streamdown's built-in table whose clipboard copy lacks insecure-context fallback).
      table: ({ children, className }) => <MarkdownTable className={className}>{children}</MarkdownTable>,
      code: ({ className, children, ...props }) => {
        const match = /language-([A-Za-z0-9_-]+)/.exec(className || "");
        const code = String(children).replace(/\n$/, "");
        const isBlock = code.includes("\n");

        if (match || isBlock) {
          const language = match?.[1] || "";
          return (
            <CodeBlock
              language={language}
              code={code}
              isAnimating={isAnimating}
              showLineNumbers={displaySetting?.showLineNumbers ?? false}
              wrapLines={displaySetting?.codeBlockAutoWrap ?? false}
            />
          );
        }

        return (
          <code className="inline-code" {...props}>
            {children}
          </code>
        );
      },
      a: ({ href, children, ...props }) => {
        const childText = getNodeText(children).trim();

        // Citation format: [citation,domain](#id) — strip leading # added by preProcess for rehype-harden.
        if (childText.startsWith("citation,")) {
          const domain = childText.substring("citation,".length);
          const id = (href || "").trim().replace(/^#/, "").replace(/^s/i, "");
          // Prefer the ordinal (1-based position) from the message's annotation/tool-output
          // list — that's the user-facing "[1]" / "[2]" label they expect. Falls back to
          // the raw id (e.g. Android's 6-char hex `8905cd`) if no mapping is available.
          const ordinal = citationOrdinalMap?.get(id);
          const displayId = ordinal !== undefined ? String(ordinal) : id.replace(/^s/i, "");

          if (id && onClickCitation) {
            return (
              <button
                type="button"
                className="citation-badge"
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  onClickCitation?.(id);
                }}
                title={domain}
              >
                {displayId || domain.replace(/^s/i, "")}
              </button>
            );
          }

          if (href) {
            return (
              <a
                className="citation-badge"
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                title={domain}
                {...props}
              >
                {displayId || domain}
              </a>
            );
          }
        }

        return (
          <a href={href} target="_blank" rel="noopener noreferrer" {...props}>
            {children}
          </a>
        );
      },
    }),
    [
      displaySetting,
      isAnimating,
      citationOrdinalMap,
      onClickCitation,
    ],
  );

  return (
    <div className={cn("markdown", className)}>
      {frozenPrefix.raw ? (
        <Streamdown
          plugins={STREAMDOWN_PLUGINS}
          animated={false}
          isAnimating={isAnimating}
          // Render frozen prefix in streaming mode with remend disabled so Streamdown's block-level memo
          // only parses newly promoted blocks instead of reparsing the entire prefix.
          mode="streaming"
          parseIncompleteMarkdown={false}
          controls={STREAMDOWN_CONTROLS}
          linkSafety={STREAMDOWN_LINK_SAFETY}
          components={components}
        >
          {frozenPrefix.processed}
        </Streamdown>
      ) : null}
      <Streamdown
        plugins={STREAMDOWN_PLUGINS}
        animated={false}
        isAnimating={isAnimating}
        // Completed messages use static mode: skips remend full-text scanning and useTransition,
        // speeding up history mounting and rendering truncated markdown verbatim (matching Android).
        mode={isAnimating ? "streaming" : "static"}
        controls={STREAMDOWN_CONTROLS}
        linkSafety={STREAMDOWN_LINK_SAFETY}
        components={components}
      >
        {processedTail}
      </Streamdown>
    </div>
  );
}
