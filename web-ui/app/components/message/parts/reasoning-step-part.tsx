import * as React from "react";
import { Sparkles } from "lucide-react";
import { useTranslation } from "react-i18next";

import Markdown from "~/components/markdown/markdown";
import type { ReasoningPart as UIReasoningPart } from "~/types";
import Think from "~/assets/think.svg?react";
import { extractThinkingTitle } from "~/lib/utils";
import { useElapsedSeconds } from "~/hooks/use-elapsed-since";

import { useSettingsStore } from "~/stores";

import { ControlledChainOfThoughtStep } from "../chain-of-thought";

interface ReasoningStepPartProps {
  reasoning: UIReasoningPart;
  /** Message-level generating flag (server real-time truth). Drives active thinking state;
   *  inferring from `reasoning.finishedAt == null` caused orphaned cards from killed processes
   *  to spin and tick forever. */
  
  messageLoading?: boolean;
  isFirst?: boolean;
  isLast?: boolean;
}

enum ReasoningCardState {
  Collapsed = "collapsed",
  Preview = "preview",
  Expanded = "expanded",
}

export function ReasoningStepPart({
  reasoning,
  messageLoading,
  isFirst,
  isLast,
}: ReasoningStepPartProps) {
  const loading = Boolean(messageLoading) && reasoning.finishedAt == null;
  const { t } = useTranslation("message");
  const displaySetting = useSettingsStore((state) => state.settings?.displaySetting);
  const [expandState, setExpandState] = React.useState<ReasoningCardState>(
    ReasoningCardState.Collapsed,
  );
  // Title is only shown while streaming; skip scanning completed historical messages.
  const thinkingTitle = React.useMemo(
    () => (loading ? extractThinkingTitle(reasoning.reasoning) : null),
    [loading, reasoning.reasoning],
  );
  const showThinkingTitle = loading && thinkingTitle != null;

  React.useEffect(() => {
    if (loading) {
      // Always expand preview while streaming (showThinkingContent is kept for backup pass-through only).
      setExpandState((state) =>
        state === ReasoningCardState.Collapsed ? ReasoningCardState.Preview : state,
      );
      return;
    }

    setExpandState((state) => {
      if (state === ReasoningCardState.Collapsed) return state;
      return (displaySetting?.autoCloseThinking ?? true)
        ? ReasoningCardState.Collapsed
        : ReasoningCardState.Expanded;
    });
  }, [loading, reasoning.reasoning, displaySetting?.autoCloseThinking]);

  const onExpandedChange = (nextExpanded: boolean) => {
    if (loading) {
      setExpandState(nextExpanded ? ReasoningCardState.Expanded : ReasoningCardState.Preview);
      return;
    }

    setExpandState(nextExpanded ? ReasoningCardState.Expanded : ReasoningCardState.Collapsed);
  };

  // Shared elapsed timer (useElapsedSeconds): silent <1s, rounds up to 1s on settle, 1s tick.
  // live=loading: orphaned thinking cards without finishedAt do not tick against wall clock.
  const duration = useElapsedSeconds(reasoning.createdAt, reasoning.finishedAt, loading);

  const preview = expandState === ReasoningCardState.Preview;

  return (
    <div data-part="reasoning" data-reasoning-loading={loading || undefined}>
      <ControlledChainOfThoughtStep
        expanded={expandState === ReasoningCardState.Expanded}
        onExpandedChange={onExpandedChange}
        isFirst={isFirst}
        isLast={isLast}
        active={loading}
        icon={
          loading ? (
            <Sparkles className="h-4 w-4 animate-pulse text-primary" />
          ) : (
            <Think className="h-4 w-4 text-primary" />
          )
        }
        label={
          <span className="text-foreground text-xs font-medium">
            {showThinkingTitle
              ? thinkingTitle
              : duration !== null
                ? t("message_parts.thinking_seconds", { seconds: duration })
                : t("message_parts.deep_thinking")}
          </span>
        }
        extra={
          showThinkingTitle && duration !== null ? (
            <span className="text-muted-foreground text-xs">{duration}s</span>
          ) : undefined
        }
        contentVisible={expandState !== ReasoningCardState.Collapsed}
      >
        {/* Fix 3 for bug3: pin preview scroll to bottom with pure CSS (column-reverse) instead of
            reading scrollHeight / writing scrollTop on every delta frame (which forced synchronous reflow
            on large code-block subtrees and yanked the user back down when scrolling up). */}
            
            
        <div
          className={
            preview ? "styled-scrollbar relative flex max-h-24 flex-col-reverse overflow-y-auto" : undefined
          }
        >
          <div>
            <Markdown
              content={reasoning.reasoning}
              className="reasoning-markdown text-xs !leading-[1.03125rem] [&_*]:!leading-[1.03125rem] [&_li]:mt-1 [&_ol]:my-2 [&_p+p]:mt-2 [&_p]:my-1 [&_ul]:my-2"
              isAnimating={loading}
            />
          </div>
        </div>
      </ControlledChainOfThoughtStep>
    </div>
  );
}
