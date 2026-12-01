import { PROPOSE_PLAN_TOOL_NAME, proposePlanToolSchema, parseProposePlanInput, formatProposePlanResult } from "../tools/propose-plan";
// pi-engine/general-tools.ts — Register general tools and MCP bridge as pi customTools
// Mounts search_web, scrape_web, save_memory, ask_user, and enabled mcp__* tools,
// reusing declarations, execution, approval, and result formatting from tools/.

import type { ToolDefinition } from "../../pi/packages/coding-agent/src/core/extensions/types.ts";
import type { Assistant, Conversation, JsonValue, Model, ToolOutputEntry } from "../foundation/types";
import type { GenerationEventSink, GenerationTarget } from "../inference-engine/events";
import { openAiLocalTools, openAiMcpTools, openAiSearchTools } from "../tools/bound";
import { SubAgentToolPolicies } from "../subagents/policy";
import { executeToolCall, realizeToolResult, toolResultToParts } from "../tools/execution";
import { openAiToolOutput } from "../tools/format";
import { initialApprovalState } from "../tools/approval";
import { gateToolApproval } from "../inference-engine/approval-flow";
import { gateAskUser } from "../inference-engine/ask-user-flow";
import { normalizeAskUserQuestions, serializeAskUserAnswer, ASK_USER_TOOL_NAME } from "../tools/ask-user";

type PiToolParameters = ToolDefinition["parameters"];
type PiToolResult = Awaited<ReturnType<ToolDefinition["execute"]>>;

export interface PiGeneralToolsContext {
  conversation: Conversation;
  assistant: Assistant;
  sink: GenerationEventSink;
  /** Source node getter for save_memory pending queue (read dynamically for steer splits). */
  target?: GenerationTarget;
  /** Active model for search_web built-in deduplication gating. */
  model?: Model | null;
}

/** Convert tool result entries to pi AgentToolResult (attaching details.app only when needed). */
function toGeneralPiToolResult(entries: ToolOutputEntry[]): PiToolResult {
  const text = openAiToolOutput(entries);
  const isPlainSingleText = entries.length === 1 && entries[0]?.type === "text";
  return {
    content: [{ type: "text", text }],
    details: isPlainSingleText ? {} : { app: { output: entries } },
  } as PiToolResult;
}

function buildGeneralTool(
  declaration: { name: string; description: string; parameters: Record<string, unknown> },
  ctx: PiGeneralToolsContext,
): ToolDefinition {
  const { name } = declaration;
  return {
    name,
    label: name,
    description: declaration.description,
    // Omit promptSnippet so general tools stay out of pi's coding-tool prompt list.
    parameters: declaration.parameters as unknown as PiToolParameters,
    // Sequential execution matches workspace tools (one approval card at a time).
    executionMode: "sequential",
    async execute(toolCallId, params, signal) {
      const args = (params ?? {}) as Record<string, JsonValue>;
      const argsJson = JSON.stringify(args);
      const approval = initialApprovalState(name, ctx.assistant, ctx.conversation, argsJson);
      // Build human-readable approval summary from url/query or tool name.
      const approvalTarget = args.url ?? args.query ?? args.content ?? args.path ?? args.command;
      const approvalSummary =
        typeof approvalTarget === "string" && approvalTarget.trim() ? approvalTarget.trim().slice(0, 120) : undefined;
      await gateToolApproval(approval, {
        conversationId: ctx.conversation.id,
        toolCallId,
        sink: ctx.sink,
        signal,
        toolName: name,
        ...(approvalSummary ? { summary: approvalSummary } : {}),
      });
      const raw = await executeToolCall(
        { id: toolCallId, function: { name, arguments: argsJson } },
        ctx.assistant,
        {
          conversationId: ctx.conversation.id,
          conversationTitle: ctx.conversation.title,
          messageNodeId: ctx.target?.node.id,
          signal,
        },
      );
      const entries = await realizeToolResult(await toolResultToParts(raw));
      return toGeneralPiToolResult(entries);
    },
  };
}

/** Dedicated ask_user tool constructor using gateAskUser for run-and-suspend answers. */
function buildAskUserTool(
  declaration: { name: string; description: string; parameters: Record<string, unknown> },
  ctx: PiGeneralToolsContext,
): ToolDefinition {
  return {
    name: declaration.name,
    label: declaration.name,
    description: declaration.description,
    parameters: declaration.parameters as unknown as PiToolParameters,
    executionMode: "sequential",
    async execute(toolCallId, params, signal) {
      const args = (params ?? {}) as Record<string, JsonValue>;
      const normalized = normalizeAskUserQuestions(args.questions);
      if ("error" in normalized) throw new Error(normalized.error);
      const summary = normalized.questions[0]?.question.trim().slice(0, 120);
      const resolution = await gateAskUser({
        conversationId: ctx.conversation.id,
        toolCallId,
        sink: ctx.sink,
        signal,
        ...(summary ? { summary } : {}),
      });
      // Denied/aborted paths throw inside gateAskUser; reaching here means answered.
      if (resolution.kind !== "answered") throw new Error("ask_user did not resolve to an answer");
      const entries: ToolOutputEntry[] = [{ type: "text", text: serializeAskUserAnswer(resolution.answers) }];
      return toGeneralPiToolResult(entries);
    },
  };
}

/** Assemble enabled general and MCP custom tools for a pi session. */

function buildProposePlanTool(ctx: PiGeneralToolsContext): ToolDefinition {
  return {
    name: PROPOSE_PLAN_TOOL_NAME,
    label: PROPOSE_PLAN_TOOL_NAME,
    description: proposePlanToolSchema.function.description,
    parameters: proposePlanToolSchema.function.parameters as unknown as PiToolParameters,
    executionMode: "sequential",
    async execute(toolCallId, params, signal) {
      const input = parseProposePlanInput(params);
      const summary = `Plan: ${input.title}`;
      await gateToolApproval(
        { type: "pending" },
        {
          conversationId: ctx.conversation.id,
          toolCallId,
          sink: ctx.sink,
          signal,
          toolName: PROPOSE_PLAN_TOOL_NAME,
          summary,
        },
      );
      const entries = formatProposePlanResult(true);
      return toGeneralPiToolResult(entries);
    },
  };
}

export function createPiGeneralTools(ctx: PiGeneralToolsContext): ToolDefinition[] {
  const allDeclarations = [
    ...openAiSearchTools(ctx.model),
    ...openAiLocalTools(ctx.assistant).filter(
      (tool) => tool.function.name === "save_memory" || tool.function.name === ASK_USER_TOOL_NAME,
    ),
    ...openAiMcpTools(ctx.assistant),
  ];
  const declarations = SubAgentToolPolicies.isSubAgent(ctx.conversation.id)
    ? allDeclarations.filter((d) => SubAgentToolPolicies.permits(ctx.conversation.id, String(d.function.name)))
    : allDeclarations;
  const tools = declarations.map((decl) => {
    const shaped = {
      name: String(decl.function.name),
      description: String(decl.function.description ?? ""),
      parameters: (decl.function.parameters ?? { type: "object", properties: {} }) as Record<string, unknown>,
    };
    return shaped.name === ASK_USER_TOOL_NAME ? buildAskUserTool(shaped, ctx) : buildGeneralTool(shaped, ctx);
  });
  if (ctx.conversation.workspaceId || ctx.conversation.agentMode === "plan") {
    tools.push(buildProposePlanTool(ctx));
  }
  return tools;
}
