// lib/message-grouping.ts — Pure display grouping for message part streams (extracted from message-part.tsx).
//
// Grouping rules:
// - Consecutive reasoning/tool calls not separated by body text merge into one ChainOfThought
//   card with a sliding tail window to keep vertical height compact.
// - Items promoted to standalone cards are those requiring user attention:
//   * pending approval/questions (never hidden inside a collapsed drawer);
//   * failed workspace actions (rejected/error/non-zero bash exit).
// - Body content (text/media/loading) terminates the current thinking block.

import type { ReasoningPart, ToolPart, UIMessagePart } from "~/types";

import { isFailedWorkspaceAction } from "./workspace-tool-model";

export type ThinkingStep =
  | {
      type: "reasoning";
      reasoning: ReasoningPart;
      /** Index of this step in message.parts: fallback render key (stable on tail appends). */
      partIndex: number;
    }
  | {
      type: "tool";
      tool: ToolPart;
      partIndex: number;
    };

export type MessagePartBlock =
  | {
      type: "thinking";
      steps: ThinkingStep[];
      /** Index of the first step in message.parts (fallback identity for thinkingBlockKey). */
      firstPartIndex: number;
    }
  | {
      type: "content";
      part: UIMessagePart;
      index: number;
    }
  | {
      // Extract pending tool calls as standalone attention blocks so they are never hidden
      // inside a collapsed ChainOfThought drawer while waiting for user approval.
      type: "pendingTool";
      tool: ToolPart;
      index: number;
    }
  | {
      // Promote failed workspace actions (write/edit/bash) to top-level cards; running/succeeded
      // actions stay compact inside the ChainOfThought group.
      type: "failedWorkspaceAction";
      tool: ToolPart;
      index: number;
    };

export function isPendingTool(tool: ToolPart): boolean {
  return tool.approvalState?.type === "pending";
}

export function groupMessageParts(parts: UIMessagePart[]): MessagePartBlock[] {
  const result: MessagePartBlock[] = [];
  let currentThinkingSteps: ThinkingStep[] = [];
  let currentThinkingStartIndex = 0;

  const flushThinkingSteps = () => {
    if (currentThinkingSteps.length === 0) return;
    result.push({
      type: "thinking",
      steps: currentThinkingSteps,
      firstPartIndex: currentThinkingStartIndex,
    });
    currentThinkingSteps = [];
  };

  const pushThinkingStep = (step: ThinkingStep, index: number) => {
    if (currentThinkingSteps.length === 0) currentThinkingStartIndex = index;
    currentThinkingSteps.push(step);
  };

  parts.forEach((part, index) => {
    if (part.type === "loading") {
      flushThinkingSteps();
      result.push({ type: "content", part, index });
      return;
    }

    if (part.type === "reasoning") {
      pushThinkingStep({ type: "reasoning", reasoning: part, partIndex: index }, index);
      return;
    }

    if (part.type === "tool") {
      if (isPendingTool(part)) {
        flushThinkingSteps();
        result.push({ type: "pendingTool", tool: part, index });
        return;
      }
      if (isFailedWorkspaceAction(part)) {
        flushThinkingSteps();
        result.push({ type: "failedWorkspaceAction", tool: part, index });
        return;
      }
      pushThinkingStep({ type: "tool", tool: part, partIndex: index }, index);
      return;
    }

    flushThinkingSteps();
    result.push({ type: "content", part, index });
  });

  flushThinkingSteps();
  return result;
}

/** Stable identity for a thinking block: uses the first step's unique ID (toolCallId or
 *  reasoning createdAt), decoupled from block index/length so streaming appends or promoted
 *  cards do not remount subtrees or reset user-controlled expand state. Falls back to the
 *  first part index when no ID is present. */
export function thinkingBlockKey(block: Extract<MessagePartBlock, { type: "thinking" }>): string {
  const first = block.steps[0];
  if (first?.type === "tool" && first.tool.toolCallId) return `tool-${first.tool.toolCallId}`;
  if (first?.type === "reasoning" && first.reasoning.createdAt) {
    return `reasoning-${first.reasoning.createdAt}`;
  }
  return `part-${block.firstPartIndex}`;
}
