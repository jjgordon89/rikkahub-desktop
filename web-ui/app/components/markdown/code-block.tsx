import * as React from "react";
import type { ComponentProps, CSSProperties, HTMLAttributes } from "react";

import { Check, ChevronDown, Copy, Download, ExternalLink } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import {
  bundledLanguages,
  createHighlighter,
  type BundledLanguage,
  type BundledTheme,
  type HighlighterGeneric,
  type ThemedToken,
} from "shiki";

import { getCodePreviewLanguage } from "~/components/workbench/code-preview-language";
import {
  createStreamingTokenizer,
  type StreamingTokenizer,
  type TokenizedCode,
} from "./incremental-shiki";
import { Button } from "~/components/ui/button";
import { copyTextToClipboard } from "~/lib/clipboard";
import { isDesktopShell } from "~/lib/external-link";
import { openCodePreviewFile } from "~/services/api";
import { cn } from "~/lib/utils";

// Hard highlight ceiling is only a fuse for pathological input. Normal long code uses idle chunked
// progressive highlighting (~8KB/chunk) for static blocks and line-level incremental tokenization
// for streaming blocks, decoupling per-frame cost from total length.
const MAX_SHIKI_CODE_LENGTH = 200_000;
const HIGHLIGHT_CHUNK_CHARS = 8_000;
const SHIKI_CACHE_LIMIT = 200;
const SHIKI_THEME_LIGHT = "catppuccin-latte";
const SHIKI_THEME_DARK = "catppuccin-mocha";

type CodeBlockProps = HTMLAttributes<HTMLDivElement> & {
  code: string;
  language: string;
  isAnimating?: boolean;
  showLineNumbers?: boolean;
  wrapLines?: boolean;
};

interface CodeBlockContextType {
  code: string;
  language: string;
}

const ITALIC_STYLES = new Set([1, 3, 5, 7]);
const BOLD_STYLES = new Set([2, 3, 6, 7]);
const UNDERLINE_STYLES = new Set([4, 5, 6, 7]);

const CodeBlockContext = React.createContext<CodeBlockContextType>({
  code: "",
  language: "text",
});

const DEFAULT_DOWNLOAD_FILE_NAME = "code.txt";
const CODE_LANGUAGE_EXTENSION_MAP: Record<string, string> = {
  bash: "sh",
  csharp: "cs",
  javascript: "js",
  js: "js",
  jsx: "jsx",
  kotlin: "kt",
  markdown: "md",
  plaintext: "txt",
  python: "py",
  shell: "sh",
  typescript: "ts",
  tsx: "tsx",
};

function buildInlinePreviewDocument(code: string, language: string): string {
  if (language === "svg") {
    return `<!doctype html><html><head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /></head><body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box;background:white;">${code}</body></html>`;
  }
  return code;
}

function toDownloadFileName(language: string): string {
  const normalized = language.trim().toLowerCase();
  if (!normalized) {
    return DEFAULT_DOWNLOAD_FILE_NAME;
  }

  const mappedExtension = CODE_LANGUAGE_EXTENSION_MAP[normalized];
  if (mappedExtension) {
    return `code.${mappedExtension}`;
  }

  const safeExtension = normalized.replace(/[^a-z0-9]+/g, "");
  if (!safeExtension) {
    return DEFAULT_DOWNLOAD_FILE_NAME;
  }

  return `code.${safeExtension}`;
}

const highlighterCache = new Map<
  BundledLanguage,
  Promise<HighlighterGeneric<BundledLanguage, BundledTheme>>
>();
const resolvedHighlighters = new Map<
  BundledLanguage,
  HighlighterGeneric<BundledLanguage, BundledTheme>
>();
const tokensCache = new Map<string, TokenizedCode>();
const subscribers = new Map<string, Set<(result: TokenizedCode) => void>>();

function resolveShikiLanguage(language: string): BundledLanguage | null {
  const normalized = language.trim().toLowerCase();
  if (!normalized) {
    return null;
  }

  if (!Object.prototype.hasOwnProperty.call(bundledLanguages, normalized)) {
    return null;
  }

  return normalized as BundledLanguage;
}

// NUL separator (cannot appear in lang/code). Built with fromCharCode instead of a literal U+0000
// to prevent editors from turning this source file into binary.
const TOKENS_CACHE_KEY_SEPARATOR = String.fromCharCode(0);

function getTokensCacheKey(code: string, language: BundledLanguage): string {
  return `${language}${TOKENS_CACHE_KEY_SEPARATOR}${code}`;
}

function readTokensFromCache(cacheKey: string): TokenizedCode | null {
  const cached = tokensCache.get(cacheKey);
  if (!cached) {
    return null;
  }

  tokensCache.delete(cacheKey);
  tokensCache.set(cacheKey, cached);
  return cached;
}

function writeTokensToCache(cacheKey: string, tokenized: TokenizedCode): void {
  if (tokensCache.size >= SHIKI_CACHE_LIMIT) {
    const oldest = tokensCache.keys().next().value;
    if (typeof oldest === "string") {
      tokensCache.delete(oldest);
    }
  }

  tokensCache.set(cacheKey, tokenized);
}

// Idle highlight scheduler: defer synchronous Shiki tokenization when many code blocks mount at once
// to avoid blocking the main thread on conversation open. Each idle slice processes one block;
// plain text renders with identical line count/monospace metrics so there is no layout shift.

const pendingHighlightJobs: Array<() => void> = [];
let highlightDrainScheduled = false;

function drainOneHighlightJob(): void {
  const job = pendingHighlightJobs.shift();
  // B1: always reschedule/reset even if a job throws, so highlightDrainScheduled never gets stuck true.
  
  try {
    job?.();
  } finally {
    if (pendingHighlightJobs.length > 0) {
      scheduleHighlightDrain();
    } else {
      highlightDrainScheduled = false;
    }
  }
}

function scheduleHighlightDrain(): void {
  if (typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(drainOneHighlightJob, { timeout: 200 });
  } else {
    window.setTimeout(drainOneHighlightJob, 16);
  }
}

function scheduleIdleHighlight(job: () => void): void {
  pendingHighlightJobs.push(job);
  if (highlightDrainScheduled) return;
  highlightDrainScheduled = true;
  scheduleHighlightDrain();
}

function getHighlighter(
  language: BundledLanguage,
): Promise<HighlighterGeneric<BundledLanguage, BundledTheme>> {
  const cached = highlighterCache.get(language);
  if (cached) {
    return cached;
  }

  const highlighterPromise = createHighlighter({
    langs: [language],
    themes: [SHIKI_THEME_LIGHT, SHIKI_THEME_DARK],
  });
  highlighterCache.set(language, highlighterPromise);
  return highlighterPromise;
}

function createRawTokens(code: string): TokenizedCode {
  return {
    bg: "transparent",
    fg: "inherit",
    tokens: code.split("\n").map((line) =>
      line === ""
        ? []
        : [
            {
              color: "inherit",
              content: line,
            } as ThemedToken,
          ],
    ),
  };
}

function isItalic(fontStyle: number | undefined): boolean {
  return ITALIC_STYLES.has(fontStyle ?? 0);
}

function isBold(fontStyle: number | undefined): boolean {
  return BOLD_STYLES.has(fontStyle ?? 0);
}

function isUnderline(fontStyle: number | undefined): boolean {
  return UNDERLINE_STYLES.has(fontStyle ?? 0);
}

function highlightCode(
  code: string,
  language: BundledLanguage,
  callback?: (result: TokenizedCode) => void,
): TokenizedCode | null {
  const tokensCacheKey = getTokensCacheKey(code, language);
  const cached = readTokensFromCache(tokensCacheKey);
  if (cached) {
    return cached;
  }

  // Synchronous path: if the highlighter is already loaded, highlight immediately
  const resolved = resolvedHighlighters.get(language);
  if (resolved) {
    const tokenResult = resolved.codeToTokens(code, {
      lang: language,
      themes: {
        light: SHIKI_THEME_LIGHT,
        dark: SHIKI_THEME_DARK,
      },
    });

    const tokenized: TokenizedCode = {
      bg: tokenResult.bg ?? "transparent",
      fg: tokenResult.fg ?? "inherit",
      tokens: tokenResult.tokens,
    };

    writeTokensToCache(tokensCacheKey, tokenized);
    return tokenized;
  }

  // Async path: first time loading this language's highlighter
  if (callback) {
    if (!subscribers.has(tokensCacheKey)) {
      subscribers.set(tokensCacheKey, new Set());
    }
    subscribers.get(tokensCacheKey)?.add(callback);
  }

  void getHighlighter(language)
    .then((highlighter) => {
      resolvedHighlighters.set(language, highlighter);

      // Queue post-load tokenization on the idle scheduler too so multiple waiting blocks don't bunch up
      // in one microtask flush. Check cache first inside the idle slice.
      
      scheduleIdleHighlight(() => {
        const tokenized =
          readTokensFromCache(tokensCacheKey) ??
          (() => {
            const tokenResult = highlighter.codeToTokens(code, {
              lang: language,
              themes: {
                light: SHIKI_THEME_LIGHT,
                dark: SHIKI_THEME_DARK,
              },
            });
            const fresh: TokenizedCode = {
              bg: tokenResult.bg ?? "transparent",
              fg: tokenResult.fg ?? "inherit",
              tokens: tokenResult.tokens,
            };
            writeTokensToCache(tokensCacheKey, fresh);
            return fresh;
          })();
        const subs = subscribers.get(tokensCacheKey);
        if (subs) {
          for (const sub of subs) {
            sub(tokenized);
          }
          subscribers.delete(tokensCacheKey);
        }
      });
    })
    .catch(() => {
      const fallback = createRawTokens(code);
      writeTokensToCache(tokensCacheKey, fallback);
      const subs = subscribers.get(tokensCacheKey);
      if (subs) {
        for (const sub of subs) {
          sub(fallback);
        }
        subscribers.delete(tokensCacheKey);
      }
    });

  return null;
}

const LINE_NUMBER_CLASSES = cn(
  "block",
  "before:mr-4",
  "before:inline-block",
  "before:w-8",
  "before:text-right",
  "before:font-mono",
  "before:text-muted-foreground/50",
  "before:select-none",
  "before:content-[counter(line)]",
  "before:[counter-increment:line]",
);

function TokenSpan({ token }: { token: ThemedToken }) {
  return (
    <span
      className="dark:!bg-[var(--shiki-dark-bg)] dark:!text-[var(--shiki-dark)]"
      style={
        {
          backgroundColor: token.bgColor,
          color: token.color,
          fontStyle: isItalic(token.fontStyle) ? "italic" : undefined,
          fontWeight: isBold(token.fontStyle) ? "bold" : undefined,
          textDecoration: isUnderline(token.fontStyle) ? "underline" : undefined,
          ...token.htmlStyle,
        } as CSSProperties
      }
    >
      {token.content}
    </span>
  );
}

// Fix 1 for 1.5.0 bug3 (streaming lag with code blocks in reasoning): line-level memo.
// Incremental tokenization stabilizes completed line token arrays, so memoizing per-line by
// reference ensures React only reconciles the growing tail line each frame.




const CodeLine = React.memo(function CodeLine({
  line,
  showLineNumbers,
}: {
  line: ThemedToken[];
  showLineNumbers: boolean;
}) {
  return (
    <span className={showLineNumbers ? LINE_NUMBER_CLASSES : "block"}>
      {line.length === 0
        ? "\n"
        : line.map((token, tokenIndex) => <TokenSpan key={tokenIndex} token={token} />)}
    </span>
  );
});

const CodeBlockBody = React.memo(
  ({
    className,
    showLineNumbers,
    tokenized,
    wrapLines,
  }: {
    className?: string;
    showLineNumbers: boolean;
    tokenized: TokenizedCode;
    wrapLines: boolean;
  }) => {
    const preStyle = React.useMemo(
      () => ({
        backgroundColor: tokenized.bg,
        color: tokenized.fg,
      }),
      [tokenized.bg, tokenized.fg],
    );

    return (
      <pre
        className={cn(
          "m-0 p-3 text-sm",
          wrapLines ? "whitespace-pre-wrap" : "whitespace-pre",
          className,
        )}
        style={preStyle}
      >
        <code
          className={cn(
            "font-mono leading-relaxed",
            showLineNumbers && "[counter-increment:line_0] [counter-reset:line]",
          )}
        >
          {tokenized.tokens.map((line, lineIndex) => (
            <CodeLine key={lineIndex} line={line} showLineNumbers={showLineNumbers} />
          ))}
        </code>
      </pre>
    );
  },
  (prevProps, nextProps) =>
    prevProps.className === nextProps.className &&
    prevProps.showLineNumbers === nextProps.showLineNumbers &&
    prevProps.wrapLines === nextProps.wrapLines &&
    prevProps.tokenized === nextProps.tokenized,
);

CodeBlockBody.displayName = "CodeBlockBody";

function CodeBlockContainer({
  className,
  language,
  style,
  ...props
}: HTMLAttributes<HTMLDivElement> & { language: string }) {
  return (
    <div
      className={cn("code-block group relative w-full overflow-hidden", className)}
      data-language={language}
      style={style}
      {...props}
    />
  );
}

// Chromeless highlighted code body (shared by compact tool cards/drawers): Shiki highlight only.
// className styles the wrapper (max-height/scroll/margin); preClassName styles <pre> (font-size/padding;
// needs ! prefix to override unlayered .code-block-content pre in markdown.css).


function CodeBlockContent({
  code,
  language,
  showLineNumbers = false,
  wrapLines = false,
  className,
  preClassName,
}: {
  code: string;
  language: BundledLanguage | null;
  showLineNumbers?: boolean;
  wrapLines?: boolean;
  className?: string;
  preClassName?: string;
}) {
  // Fix 2 for bug3: reuse previous frame's line array references on the plain-text fallback path
  // so CodeLine memo stays effective during streaming before highlighting finishes.
  
  
  const rawLinesRef = React.useRef<{ source: string[]; lines: ThemedToken[][] }>({
    source: [],
    lines: [],
  });
  const rawTokens = React.useMemo<TokenizedCode>(() => {
    const source = code.split("\n");
    const previous = rawLinesRef.current;
    const lines = source.map((text, index) =>
      previous.source[index] === text
        ? previous.lines[index]!
        : text === ""
          ? []
          : [{ color: "inherit", content: text } as ThemedToken],
    );
    rawLinesRef.current = { source, lines };
    return { bg: "transparent", fg: "inherit", tokens: lines };
  }, [code]);
  const shouldHighlight = Boolean(language) && code.length <= MAX_SHIKI_CODE_LENGTH;

  // H-a (Topic 2): per-instance line-level incremental tokenizer; only re-tokenizes the unfinished
  // tail line during streaming (~0.02ms vs ~40ms full re-tokenize).
  
  const tokenizerRef = React.useRef<{
    language: BundledLanguage;
    tokenizer: StreamingTokenizer;
  } | null>(null);
  const lastResultRef = React.useRef<{ cacheKey: string; result: TokenizedCode } | null>(null);

  // Sync highlight entry: full-text cache -> incremental tokenizer -> null (highlighter not loaded yet).
  const highlightSync = React.useCallback(
    (codeText: string, lang: BundledLanguage): TokenizedCode | null => {
      const cacheKey = getTokensCacheKey(codeText, lang);
      const cached = readTokensFromCache(cacheKey);
      if (cached) {
        // Full-text cache hit (static block / Virtuoso remount): skip incremental tokenizer and unmount writeback.
        tokenizerRef.current = null;
        lastResultRef.current = null;
        return cached;
      }
      const resolved = resolvedHighlighters.get(lang);
      if (!resolved) return null;
      let entry = tokenizerRef.current;
      if (!entry || entry.language !== lang) {
        entry = {
          language: lang,
          tokenizer: createStreamingTokenizer(resolved, lang, {
            light: SHIKI_THEME_LIGHT,
            dark: SHIKI_THEME_DARK,
          }),
        };
        tokenizerRef.current = entry;
      }
      const { result, wasFullTokenize } = entry.tokenizer.tokenize(codeText);
      // Only write full-text cache on full from-scratch tokenization; skip intermediate streaming frames to avoid cache pollution.
      
      if (wasFullTokenize) writeTokensToCache(cacheKey, result);
      lastResultRef.current = { cacheKey, result };
      return result;
    },
    [],
  );

  const [tokenized, setTokenized] = React.useState<TokenizedCode>(() => {
    if (!shouldHighlight || !language) {
      return rawTokens;
    }

    // First mount frame only reads full-text cache (zero flicker on switch); cache misses are deferred
    // to the idle scheduler in the effect below.
    return readTokensFromCache(getTokensCacheKey(code, language)) ?? rawTokens;
  });

  React.useEffect(() => {
    if (!shouldHighlight || !language) {
      setTokenized(rawTokens);
      return;
    }

    // Streaming incremental path: instance tokenizer already exists, synchronously re-tokenize tail line only.
    
    if (tokenizerRef.current?.language === language) {
      const sync = highlightSync(code, language);
      if (sync) {
        setTokenized(sync);
        return;
      }
    } else {
      const cached = readTokensFromCache(getTokensCacheKey(code, language));
      if (cached) {
        tokenizerRef.current = null;
        lastResultRef.current = null;
        setTokenized(cached);
        return;
      }
    }

    // Cache miss: defer tokenization to idle slices, feeding ~8KB line-aligned chunks progressively
    // so colored lines appear immediately while the remaining tail stays plain text.
    
    
    let cancelled = false;
    const tokensCacheKey = getTokensCacheKey(code, language);
    const onHighlighted = (result: TokenizedCode) => {
      if (!cancelled) {
        setTokenized(result);
      }
    };

    const feedChunk = (from: number) => {
      scheduleIdleHighlight(() => {
        if (cancelled) return;
        if (!resolvedHighlighters.get(language)) {
          // Highlighter not loaded: load & subscribe (post-load tokenization still runs in idle slice).
          const nextTokenized = highlightCode(code, language, onHighlighted);
          if (nextTokenized) {
            setTokenized(nextTokenized);
          }
          return;
        }
        let end = code.length;
        if (from + HIGHLIGHT_CHUNK_CHARS < code.length) {
          const newline = code.indexOf("\n", from + HIGHLIGHT_CHUNK_CHARS);
          end = newline === -1 ? code.length : newline + 1;
        }
        const sync = highlightSync(code.slice(0, end), language);
        if (!sync) return;
        if (end >= code.length) {
          setTokenized(sync);
          return;
        }
        // Prefix ends with \n: drop the trailing empty unfinished line from sync.tokens and pad with plain tail lines.
        
        const doneLines = sync.tokens.length - 1;
        setTokenized({
          bg: sync.bg,
          fg: sync.fg,
          tokens: [...sync.tokens.slice(0, doneLines), ...rawTokens.tokens.slice(doneLines)],
        });
        feedChunk(end);
      });
    };
    feedChunk(0);

    return () => {
      cancelled = true;
      const subs = subscribers.get(tokensCacheKey);
      subs?.delete(onHighlighted);
      if (subs && subs.size === 0) {
        subscribers.delete(tokensCacheKey);
      }
    };
  }, [code, language, rawTokens, shouldHighlight, highlightSync]);

  // Write final tokens to full-text cache on unmount for zero-cost restore after Virtuoso remount.
  React.useEffect(
    () => () => {
      const last = lastResultRef.current;
      if (last && tokenizerRef.current) {
        writeTokensToCache(last.cacheKey, last.result);
      }
    },
    [],
  );

  return (
    <div
      className={cn(
        "code-block-content relative",
        wrapLines ? "overflow-y-auto overflow-x-hidden" : "overflow-auto",
        className,
      )}
    >
      <CodeBlockBody
        className={cn("dark:!bg-[var(--shiki-dark-bg)] dark:!text-[var(--shiki-dark)]", preClassName)}
        showLineNumbers={showLineNumbers}
        tokenized={tokenized}
        wrapLines={wrapLines}
      />
    </div>
  );
}

// -- Header action buttons: icon-only with tooltip, brief checkmark on success --

type CodeBlockActionButtonProps = ComponentProps<typeof Button>;

function CodeBlockCopyButton({ className, ...props }: CodeBlockActionButtonProps) {
  const { t } = useTranslation("markdown");
  const [isCopied, setIsCopied] = React.useState(false);
  const timeoutRef = React.useRef<number>(0);
  const { code } = React.useContext(CodeBlockContext);

  const copyToClipboard = React.useCallback(async () => {
    if (isCopied) {
      return;
    }

    try {
      await copyTextToClipboard(code);
      setIsCopied(true);
      timeoutRef.current = window.setTimeout(() => {
        setIsCopied(false);
      }, 2000);
    } catch {
      toast.error(t("code_block.clipboard_not_available"));
    }
  }, [code, isCopied, t]);

  React.useEffect(
    () => () => {
      window.clearTimeout(timeoutRef.current);
    },
    [],
  );

  return (
    <Button
      aria-label={t("code_block.copy_code")}
      title={t("code_block.copy_code")}
      className={cn("code-block-icon-button", className)}
      onClick={copyToClipboard}
      size="icon-xs"
      type="button"
      variant="ghost"
      {...props}
    >
      {isCopied ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
    </Button>
  );
}

function CodeBlockOpenButton({ className, ...props }: CodeBlockActionButtonProps) {
  const { t } = useTranslation("markdown");
  const { code, language } = React.useContext(CodeBlockContext);
  const [isOpened, setIsOpened] = React.useState(false);
  const timeoutRef = React.useRef<number>(0);

  const handleOpen = React.useCallback(async () => {
    if (isOpened) return;

    try {
      if (isDesktopShell()) {
        // Desktop shell: WebView2 blocks window.open(blob:); backend writes a temp file and opens it with OS default app.
        
        await openCodePreviewFile(code, language);
      } else {
        const normalized = language.trim().toLowerCase();
        const mime =
          normalized === "html"
            ? "text/html;charset=utf-8"
            : normalized === "svg"
              ? "image/svg+xml;charset=utf-8"
              : "text/plain;charset=utf-8";
        const blob = new Blob([code], { type: mime });
        const url = window.URL.createObjectURL(blob);
        window.open(url, "_blank", "noopener,noreferrer");
        window.setTimeout(() => window.URL.revokeObjectURL(url), 60_000);
      }
      setIsOpened(true);
      timeoutRef.current = window.setTimeout(() => {
        setIsOpened(false);
      }, 2000);
    } catch {
      toast.error(t("code_block.open_failed"));
    }
  }, [code, isOpened, language, t]);

  React.useEffect(
    () => () => {
      window.clearTimeout(timeoutRef.current);
    },
    [],
  );

  return (
    <Button
      aria-label={t("code_block.open_in_browser")}
      title={t("code_block.open_in_browser")}
      className={cn("code-block-icon-button", className)}
      onClick={handleOpen}
      size="icon-xs"
      type="button"
      variant="ghost"
      {...props}
    >
      {isOpened ? (
        <Check className="size-3.5 text-success" />
      ) : (
        <ExternalLink className="size-3.5" />
      )}
    </Button>
  );
}

function CodeBlockDownloadButton({ className, ...props }: CodeBlockActionButtonProps) {
  const { t } = useTranslation("markdown");
  const { code, language } = React.useContext(CodeBlockContext);
  const [isDownloaded, setIsDownloaded] = React.useState(false);
  const timeoutRef = React.useRef<number>(0);

  const handleDownload = React.useCallback(() => {
    if (isDownloaded) return;

    const fileName = toDownloadFileName(language);
    const blob = new Blob([code], { type: "text/plain;charset=utf-8" });
    const url = window.URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = fileName;
    document.body.append(link);
    link.click();
    link.remove();
    window.URL.revokeObjectURL(url);
    setIsDownloaded(true);
    timeoutRef.current = window.setTimeout(() => {
      setIsDownloaded(false);
    }, 2000);
    toast.success(t("code_block.downloaded_toast", { name: fileName }), {
      duration: 5000,
    });
  }, [code, isDownloaded, language, t]);

  React.useEffect(
    () => () => {
      window.clearTimeout(timeoutRef.current);
    },
    [],
  );

  return (
    <Button
      aria-label={t("code_block.download_code")}
      title={t("code_block.download_code")}
      className={cn("code-block-icon-button", className)}
      onClick={handleDownload}
      size="icon-xs"
      type="button"
      variant="ghost"
      {...props}
    >
      {isDownloaded ? (
        <Check className="size-3.5 text-success" />
      ) : (
        <Download className="size-3.5" />
      )}
    </Button>
  );
}

// Preview/Source segmented toggle. Disabled while streaming to avoid constant iframe reloads.

function CodeBlockModeSwitch({
  mode,
  disabled,
  onModeChange,
}: {
  mode: "source" | "preview";
  disabled?: boolean;
  onModeChange: (mode: "source" | "preview") => void;
}) {
  const { t } = useTranslation("markdown");
  const options = [
    { value: "preview" as const, label: t("code_block.preview") },
    { value: "source" as const, label: t("code_block.source") },
  ];
  return (
    <div
      className={cn(
        "ml-1 flex shrink-0 items-center rounded-full bg-muted p-0.5",
        disabled && "pointer-events-none opacity-50",
      )}
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          disabled={disabled}
          aria-pressed={mode === option.value}
          onClick={() => onModeChange(option.value)}
          className={cn(
            "rounded-full px-2 py-0.5 text-xs transition-colors",
            mode === option.value
              ? "bg-background text-foreground shadow-sm"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

// Lazy-loaded Markdown preview. Must be module-level singleton to avoid Suspense fallback flicker on remount.

const LazyMarkdown = React.lazy(() => import("./markdown"));

// Source and preview share the same max block height (internal scroll). Keep both literals in sync.

const CODE_BLOCK_BODY_MAX_HEIGHT_CLASS = "max-h-[420px]";
const CODE_BLOCK_PREVIEW_IFRAME_HEIGHT_CLASS = "h-[420px]";

/** Chromeless highlighted code body for compact contexts (tool cards/drawers);
 *  shares font/theme with CodeBlock. className styles wrapper; preClassName styles <pre> (needs ! prefix). */

export function HighlightedCode({
  code,
  language,
  wrapLines = false,
  className,
  preClassName,
}: {
  code: string;
  language: string;
  wrapLines?: boolean;
  className?: string;
  preClassName?: string;
}) {
  const shikiLanguage = React.useMemo(() => resolveShikiLanguage(language), [language]);
  return (
    <CodeBlockContent
      code={code}
      language={shikiLanguage}
      wrapLines={wrapLines}
      className={className}
      preClassName={preClassName}
    />
  );
}

/** Message body code block: card shell + language header + action buttons + highlighted body. */
export function CodeBlock({
  className,
  code,
  language,
  isAnimating = false,
  showLineNumbers = false,
  wrapLines = false,
  ...props
}: CodeBlockProps) {
  const { t } = useTranslation("markdown");
  const displayLanguage = language || "text";
  const previewLanguage = React.useMemo(() => getCodePreviewLanguage(language), [language]);
  const canPreview = Boolean(previewLanguage);
  const shikiLanguage = React.useMemo(() => resolveShikiLanguage(language), [language]);
  const contextValue = React.useMemo(
    () => ({ code, language: displayLanguage }),
    [code, displayLanguage],
  );

  // Show source while streaming (avoid iframe/Markdown reload thrash); default to preview when complete.
  // Derived initially rather than only via transition effect in case remount misses isAnimating true->false.
  
  
  const [mode, setMode] = React.useState<"source" | "preview">(() =>
    !isAnimating && canPreview ? "preview" : "source",
  );
  const prevAnimatingRef = React.useRef(isAnimating);
  React.useEffect(() => {
    if (isAnimating) {
      setMode("source");
    } else if (prevAnimatingRef.current && canPreview) {
      setMode("preview");
    }
    prevAnimatingRef.current = isAnimating;
  }, [isAnimating, canPreview]);

  const [collapsed, setCollapsed] = React.useState(false);

  // Pin scroll to bottom while streaming; pause if user scrolls up, resume when scrolled back to bottom.
  
  
  const bodyRef = React.useRef<HTMLDivElement>(null);
  const pinnedRef = React.useRef(true);
  const handleBodyScroll = React.useCallback(() => {
    const el = bodyRef.current;
    if (!el) return;
    pinnedRef.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 48;
  }, []);
  const showPreview = mode === "preview" && canPreview;
  React.useEffect(() => {
    if (!isAnimating || showPreview) return;
    const el = bodyRef.current;
    if (!el) return;
    const pin = () => {
      if (pinnedRef.current) el.scrollTop = el.scrollHeight;
    };
    pin();
    // Follow actual content growth via ResizeObserver so scrollHeight reflects post-layout height.
    
    
    const observer = new ResizeObserver(pin);
    for (const child of el.children) observer.observe(child);
    return () => observer.disconnect();
  }, [isAnimating, showPreview]);

  const iframeDoc = React.useMemo(() => {
    if (!previewLanguage) return "";
    if (previewLanguage === "html" || previewLanguage === "svg") {
      return buildInlinePreviewDocument(code, previewLanguage);
    }
    if (previewLanguage === "mermaid") {
      const encodedCode = encodeURIComponent(code);
      return `<!doctype html>
<html>
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <style>
      html, body { margin: 0; padding: 0; background: #ffffff; color: #1f2937; font-family: ui-sans-serif, system-ui, sans-serif; }
      #container { min-height: 100vh; box-sizing: border-box; padding: 16px; display: flex; justify-content: center; }
      #diagram { width: 100%; }
      #error { display: none; width: 100%; white-space: pre-wrap; color: #b91c1c; background: #fef2f2; border: 1px solid #fecaca; border-radius: 8px; padding: 12px; font-size: 12px; }
    </style>
  </head>
  <body>
    <div id="container">
      <div id="diagram"></div>
      <pre id="error"></pre>
    </div>
    <script type="module">
      import mermaid from "https://esm.sh/mermaid@11";

      const source = decodeURIComponent("${encodedCode}");
      const diagram = document.getElementById("diagram");
      const errorEl = document.getElementById("error");

      mermaid.initialize({ startOnLoad: false, securityLevel: "loose" });
      try {
        const id = "mermaid-" + Math.random().toString(36).slice(2);
        const result = await mermaid.render(id, source.trim());
        if (diagram) diagram.innerHTML = result.svg;
      } catch (error) {
        if (errorEl) {
          errorEl.style.display = "block";
          errorEl.textContent = error instanceof Error ? error.message : String(error);
        }
      }
    </script>
  </body>
</html>`;
    }
    return "";
  }, [code, previewLanguage]);

  return (
    <CodeBlockContext.Provider value={contextValue}>
      <CodeBlockContainer className={className} language={displayLanguage} {...props}>
        <div className="code-block-header">
          <button
            type="button"
            aria-expanded={!collapsed}
            aria-label={collapsed ? t("code_block.expand_code") : t("code_block.collapse_code")}
            title={collapsed ? t("code_block.expand_code") : t("code_block.collapse_code")}
            onClick={() => setCollapsed((current) => !current)}
            className="flex min-w-0 items-center gap-1 rounded-md px-1 py-0.5 text-muted-foreground transition-colors hover:text-foreground"
          >
            <ChevronDown
              data-export-ignore="true"
              className={cn("size-3.5 shrink-0 transition-transform duration-200", collapsed && "-rotate-90")}
            />
            <span className="code-block-language truncate">{displayLanguage}</span>
          </button>
          {/* code-block-actions: excluded by share-export-dialog screenshot filter */}
          <div className="code-block-actions flex shrink-0 items-center gap-0.5">
            <CodeBlockCopyButton />
            <CodeBlockOpenButton />
            <CodeBlockDownloadButton />
            {canPreview ? (
              <CodeBlockModeSwitch mode={mode} disabled={isAnimating} onModeChange={setMode} />
            ) : null}
          </div>
        </div>
        <div
          ref={bodyRef}
          onScroll={handleBodyScroll}
          className={cn(
            "code-block-body overflow-auto",
            CODE_BLOCK_BODY_MAX_HEIGHT_CLASS,
            collapsed && "hidden",
          )}
        >
          {showPreview ? (
            previewLanguage === "markdown" ? (
              <React.Suspense
                fallback={
                  <div className="flex h-[180px] items-center justify-center text-sm text-muted-foreground">
                    {t("code_block.preview_loading")}
                  </div>
                }
              >
                <div className="p-4">
                  <LazyMarkdown content={code} />
                </div>
              </React.Suspense>
            ) : (
              <iframe
                title={`${displayLanguage} preview`}
                sandbox="allow-scripts"
                srcDoc={iframeDoc}
                className={cn(
                  "block w-full border-0",
                  CODE_BLOCK_PREVIEW_IFRAME_HEIGHT_CLASS,
                )}
              />
            )
          ) : (
            <CodeBlockContent
              code={code}
              language={shikiLanguage}
              showLineNumbers={showLineNumbers}
              wrapLines={wrapLines}
            />
          )}
        </div>
      </CodeBlockContainer>
    </CodeBlockContext.Provider>
  );
}
