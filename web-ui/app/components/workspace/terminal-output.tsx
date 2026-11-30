import * as React from "react";
import { useTranslation } from "react-i18next";

import { CopyButton } from "~/components/ui/copy-button";
import { cn } from "~/lib/utils";

// Streaming terminal output block for bash tool cards.
// Renders only the last MAX_VISIBLE_LINES in a plain <pre> (no Markdown/shiki) with
// auto-follow scroll (pauses when user scrolls up); hover copy button copies full raw output.

const MAX_VISIBLE_LINES = 200;

export function TerminalOutput({
  text,
  running,
  className,
}: {
  text: string;
  running?: boolean;
  className?: string;
}) {
  const { t } = useTranslation("message");
  const scrollRef = React.useRef<HTMLDivElement | null>(null);
  const followRef = React.useRef(true);

  const { visible, hiddenLines } = React.useMemo(() => {
    const lines = text.split("\n");
    if (lines.length <= MAX_VISIBLE_LINES) return { visible: text, hiddenLines: 0 };
    return {
      visible: lines.slice(lines.length - MAX_VISIBLE_LINES).join("\n"),
      hiddenLines: lines.length - MAX_VISIBLE_LINES,
    };
  }, [text]);

  React.useEffect(() => {
    const el = scrollRef.current;
    if (el && followRef.current) el.scrollTop = el.scrollHeight;
  }, [visible]);

  return (
    <div className={cn("group/terminal relative min-w-0", className)}>
      {hiddenLines > 0 ? (
        <div className="border-b border-border/40 bg-muted/30 px-3 py-1 text-mini text-muted-foreground">
          {t("workspace_tool.terminal_hidden_lines", { count: hiddenLines })}
        </div>
      ) : null}
      <div
        ref={scrollRef}
        onScroll={(event) => {
          const el = event.currentTarget;
          followRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
        className="max-h-64 overflow-auto px-3 py-2"
      >
        <pre className="whitespace-pre-wrap break-all font-mono text-xs leading-5 text-foreground/90">
          {visible}
          {running ? <span className="ml-0.5 inline-block h-3 w-1.5 animate-pulse bg-foreground/70 align-middle" /> : null}
        </pre>
      </div>
      {text ? (
        <CopyButton
          text={text}
          label={t("workspace_tool.copy_output")}
          copiedLabel={t("workspace_tool.copied")}
          className="absolute right-1.5 top-1.5 bg-background/80 opacity-0 shadow-sm backdrop-blur transition-opacity group-hover/terminal:opacity-100"
        />
      ) : null}
    </div>
  );
}
