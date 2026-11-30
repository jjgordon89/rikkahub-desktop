import * as React from "react";
import { useTranslation } from "react-i18next";

import type { UIMessagePart } from "~/types";
import type { AssistantProfile } from "~/types";

import { ChainOfThought, type ChainOfThoughtProps } from "./chain-of-thought";
import { AudioPart } from "./parts/audio-part";
import { DocumentPart } from "./parts/document-part";
import { ImagePart } from "./parts/image-part";
import { ReasoningStepPart } from "./parts/reasoning-step-part";
import { TextPart } from "./parts/text-part";
import { ToolPart as ToolStepPart, PendingToolAttentionCard } from "./parts/tool-part";
import { WorkspaceActionCard, WorkspaceActionStep } from "./parts/workspace-tool-part";
import { VideoPart } from "./parts/video-part";
import { TypingIndicator } from "~/components/ui/typing-indicator";
import { applyAssistantRegexes } from "~/lib/assistant-regex";
// Grouping rules: consecutive reasoning/tool calls merge into one thinking card;
// only items requiring user attention (pending approval / failed workspace action) break out.
// Pure functions and block types live in lib/message-grouping.ts.
import { groupMessageParts, thinkingBlockKey, type ThinkingStep } from "~/lib/message-grouping";
import { isWorkspaceActionTool } from "~/lib/workspace-tool-model";
import { useChainExpandStore } from "~/stores/chain-expand-store";

// User-owned expand/collapse state: once toggled by the user, automatic events or remounts
// never reset it. Stored in session store keyed by messageId:blockKey with per-key subscription.


function ThinkingChainBlock({
  expandKey,
  ...chainProps
}: Omit<ChainOfThoughtProps<ThinkingStep>, "expanded" | "onExpandedChange"> & {
  expandKey: string;
}) {
  const expanded = useChainExpandStore((state) => state.expandedByKey[expandKey] ?? false);
  const setExpanded = useChainExpandStore((state) => state.setExpanded);
  return (
    <ChainOfThought
      {...chainProps}
      expanded={expanded}
      onExpandedChange={(next) => setExpanded(expandKey, next)}
    />
  );
}

interface MessagePartsProps {
  parts: UIMessagePart[];
  /** Namespace for expand-state store key; optional, avoids cross-message key collisions. */
  messageId?: string;
  /** Domain 3-1 elapsed timer baseline: message-level timestamps (start=first content, end=terminal). */
  messageCreatedAt?: string;
  messageFinishedAt?: string | null;
  /** Session-level awaiting_approval flag — liveness signal for pending tool card timers.
   *  See ToolPartProps.awaitingApproval. */
  awaitingApproval?: boolean;
  loading?: boolean;
  assistant?: AssistantProfile | null;
  role?: "USER" | "ASSISTANT" | "SYSTEM" | "TOOL";
  onToolApproval?: (
    toolCallId: string,
    approved: boolean,
    reason: string,
    answer?: string,
  ) => void | Promise<void>;
  onClickCitation?: (id: string) => void;
  citationOrdinalMap?: Map<string, number>;
}

function renderContentPart(
  part: UIMessagePart,
  t: (key: string, options?: Record<string, unknown>) => string,
  loading?: boolean,
  onClickCitation?: (id: string) => void,
  assistant?: AssistantProfile | null,
  role?: "USER" | "ASSISTANT" | "SYSTEM" | "TOOL",
  citationOrdinalMap?: Map<string, number>,
) {
  switch (part.type) {
    case "text":
      return (
        <TextPart
          text={applyAssistantRegexes(
            part.text,
            assistant,
            role === "USER" ? "USER" : "ASSISTANT",
            true,
          )}
          isAnimating={loading}
          onClickCitation={onClickCitation}
          citationOrdinalMap={citationOrdinalMap}
        />
      );
    case "image":
      return <ImagePart url={part.url} metadata={part.metadata} />;
    case "video":
      return <VideoPart url={part.url} />;
    case "audio":
      return <AudioPart url={part.url} />;
    case "document":
      return <DocumentPart url={part.url} fileName={part.fileName} mime={part.mime} />;
    case "tool":
      return (
        <div className="text-xs text-muted-foreground">{t("message_parts.tool_step_hint")}</div>
      );
    case "loading":
      return <TypingIndicator className="px-1 py-2" />;
  }
}

export const MessageParts = React.memo(
  ({
    parts,
    messageId,
    messageCreatedAt,
    messageFinishedAt,
    awaitingApproval,
    loading = false,
    assistant,
    role,
    onToolApproval,
    onClickCitation,
    citationOrdinalMap,
  }: MessagePartsProps) => {
    const { t } = useTranslation("message");
    const groupedParts = React.useMemo(() => groupMessageParts(parts), [parts]);
    const hasContentPart = React.useMemo(
      () =>
        parts.some((part) => {
          if (part.type === "text") return part.text.trim().length > 0;
          if (part.type === "image" || part.type === "video" || part.type === "audio")
            return part.url.trim().length > 0;
          if (part.type === "document")
            return part.url.trim().length > 0 || part.fileName.trim().length > 0;
          if (part.type === "loading") return false;
          return false;
        }),
      [parts],
    );
    // The backend inserts a `{type:"loading"}` placeholder while waiting for the first chunk; that
    // part already renders a TypingIndicator below, so the fallback waiting indicator would double
    // up when the only "part" is the placeholder. Treat the placeholder as the visible indicator.
    const hasLoadingPart = React.useMemo(
      () => parts.some((part) => part.type === "loading"),
      [parts],
    );
    const showWaitingIndicator = loading && !hasContentPart && !hasLoadingPart;

    return (
      <>
        {loading && parts.length === 0 ? <TypingIndicator className="px-1 py-2" /> : null}
        {groupedParts.map((block) => {
          if (block.type === "pendingTool") {
            // Pending tool extracted from thinking chain into a standalone attention card.
            // ask_user has its own card in ToolStepPart; wrap other pending tools with an approval banner.
            
            
            return (
              <PendingToolAttentionCard
                key={`pending-tool-${block.tool.toolCallId || block.index}`}
                tool={block.tool}
                loading={loading && block.tool.output.length === 0}
                messageCreatedAt={messageCreatedAt}
                messageFinishedAt={messageFinishedAt}
                awaitingApproval={awaitingApproval}
                onToolApproval={onToolApproval}
              />
            );
          }

          if (block.type === "failedWorkspaceAction") {
            // Terminal failed workspace action: top-level red card. Running/succeeded actions stay in thinking chain.
            
            return (
              <WorkspaceActionCard
                key={`workspace-action-${block.tool.toolCallId || block.index}`}
                tool={block.tool}
                loading={loading}
                messageCreatedAt={messageCreatedAt}
                messageFinishedAt={messageFinishedAt}
              />
            );
          }

          if (block.type === "thinking") {
            if (block.steps.length === 0) return null;

            // Use stable block identity (leading step ID) for both render key and expand-state key
            // so existing blocks survive splits without losing instance or expand state.
            const blockKey = thinkingBlockKey(block);
            return (
              <ThinkingChainBlock
                key={`thinking-${blockKey}`}
                expandKey={`${messageId ?? "msg"}:${blockKey}`}
                className="my-1"
                collapseLabel={t("message_parts.collapse_work_steps")}
                showMoreLabel={(hiddenCount) =>
                  t("message_parts.expand_work_steps", { count: hiddenCount })
                }
                steps={block.steps}
                renderStep={(step, stepIndex, { isFirst, isLast }) => {
                  if (step.type === "reasoning") {
                    const stepKey = step.reasoning.createdAt ?? `part-${step.partIndex}`;
                    return (
                      <ReasoningStepPart
                        key={stepKey}
                        reasoning={step.reasoning}
                        messageLoading={loading}
                        isFirst={isFirst}
                        isLast={isLast}
                      />
                    );
                  }

                  const stepKey = step.tool.toolCallId || `part-${step.partIndex}`;
                  if (isWorkspaceActionTool(step.tool.toolName)) {
                    // Workspace action step: pass message-level loading (streaming bash is still running
                    // until structured exitCode arrives).
                    return (
                      <WorkspaceActionStep
                        key={stepKey}
                        tool={step.tool}
                        loading={loading}
                        messageCreatedAt={messageCreatedAt}
                        messageFinishedAt={messageFinishedAt}
                        isFirst={isFirst}
                        isLast={isLast}
                      />
                    );
                  }
                  return (
                    <ToolStepPart
                      key={stepKey}
                      tool={step.tool}
                      loading={loading && step.tool.output.length === 0}
                      messageCreatedAt={messageCreatedAt}
                      messageFinishedAt={messageFinishedAt}
                      awaitingApproval={awaitingApproval}
                      onToolApproval={onToolApproval}
                      isFirst={isFirst}
                      isLast={isLast}
                    />
                  );
                }}
              />
            );
          }

          return (
            <React.Fragment key={`content-${block.index}`}>
              {renderContentPart(
                block.part,
                t,
                loading,
                onClickCitation,
                assistant,
                role,
                citationOrdinalMap,
              )}
            </React.Fragment>
          );
        })}
        {showWaitingIndicator && parts.length > 0 ? (
          <TypingIndicator className="px-1 py-2" />
        ) : null}
      </>
    );
  },
);
