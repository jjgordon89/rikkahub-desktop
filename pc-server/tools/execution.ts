// tools/execution.ts — Tool execution dispatcher (search/skills/local/memory/MCP, UI parts, binary file saves).
// Rule: pure move from server.ts (phase 5.3e), behavior unchanged.

import { existsSync, readFileSync, statSync } from "node:fs";
import { bumpAnalyticsMcpCount, bumpAnalyticsSearchCount } from "../app-config/analytics";
import { join } from "node:path";
import type { Assistant, JsonValue, MessagePart, StoredFile, ToolOutputEntry } from "../foundation/types";
import type { ToolResult } from "../inference-engine/events";
import { extensionFromMime, getStringArray, isRecord } from "../foundation/utils";
import { filesDir } from "../foundation/paths";
import { saveState, state } from "../persistence/json-store";
import { addLog } from "../api/logs";
import { broadcastMemoryUpdate } from "../api/sse";
import { memoryStore } from "../memory";
import { runScrapeWeb, runSearchWeb } from "../search";
import { callMcpTool, resolveMcpToolServer } from "./mcp";
import { ensureFreshMcpToken } from "./mcp-oauth";
import { mcpToolFailureError } from "./mcp-health";
import { runAskUserTool, runClipboardTool, runGetTimeInfoTool, runTextToSpeechTool } from "./local";
import { readSkillBody, safeSkillFile } from "./skills";
import { isWorkspaceToolName } from "../workspace/approval";
import { runWorkspaceTool } from "../workspace/runtime";
import { SubAgentToolPolicies } from "../subagents/policy";
import { executeSubAgentTool } from "./subagent-tools";
import { executeAutomationTool, isAutomationTool } from "./automation-tools";
import { executeBrowserTool, isBrowserTool } from "./browser-tools";
import { executeSshTool, isSshTool } from "./ssh-tools";
import { executeTelegramTool, isTelegramTool } from "./telegram-tools";

/** Execute save_memory tool (1.3.2): routes to assistant/global store or pending queue per writeStrategy.
 *  Does not pause generation (unlike ask_user approval suspension). */
async function runSaveMemoryTool(
  assistant: Assistant,
  args: Record<string, JsonValue>,
  context?: { conversationId?: string; conversationTitle?: string; messageNodeId?: string },
): Promise<Record<string, JsonValue>> {
  const content = String(args.content ?? "").trim();
  if (!content) throw new Error("content is required");
  const ms = state.settings.memorySettings;
  const strategy = ms.writeStrategy;

  if (strategy === "always_assistant" && assistant.enableMemory) {
    const mem = memoryStore.addMemory({ scope: "assistant", assistantId: assistant.id, content, source: "ai" });
    broadcastMemoryUpdate();
    return { status: "saved", scope: "assistant", content: mem.content };
  }
  if (strategy === "always_global" && ms.globalEnabled) {
    const mem = memoryStore.addMemory({ scope: "global", content, source: "ai" });
    broadcastMemoryUpdate();
    return { status: "saved", scope: "global", content: mem.content };
  }

  // Enqueue for user confirmation with optional conversation context for source attribution.
  const result = await memoryStore.enqueuePending({
    conversationId: context?.conversationId ?? "",
    conversationTitle: context?.conversationTitle,
    assistantId: assistant.id,
    assistantName: assistant.name,
    content,
    messageNodeId: context?.messageNodeId,
  });
  broadcastMemoryUpdate();
  if (result === null) return { status: "deduped" };       // M7: identical to existing pending item
  if (result === "overflow") return { status: "overflow" }; // M7: pending queue full
  return { status: "queued", pendingId: result.pendingId };
}

export async function executeToolCall(
  toolCall: any,
  assistant: Assistant,
  context?: import("../inference-engine/events").ToolContext,
) {
  const name = String(toolCall.function?.name ?? "");
  let args: Record<string, JsonValue> = {};
  try {
    const parsedArgs = JSON.parse(String(toolCall.function?.arguments ?? "{}").trim() || "{}");
    if (!isRecord(parsedArgs) || Array.isArray(parsedArgs)) {
      throw new Error("tool arguments must be a JSON object");
    }
    args = parsedArgs as Record<string, JsonValue>;
  } catch (err) {
    throw new Error(`Invalid tool arguments JSON for ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (context?.conversationId && !SubAgentToolPolicies.permits(context.conversationId, name)) {
    throw new Error(`Tool '${name}' is not permitted in this sub-agent run.`);
  }
  if (name.startsWith("subagent_")) {
    return executeSubAgentTool(name, args, {
      conversationId: context?.conversationId,
      assistantId: assistant.id,
    });
  }
  if (isAutomationTool(name)) {
    return executeAutomationTool(name, args, assistant?.id);
  }
  if (isBrowserTool(name)) {
    return executeBrowserTool(name, args);
  }
  if (isSshTool(name)) {
    return executeSshTool(name, args);
  }
  if (isTelegramTool(name)) {
    return executeTelegramTool(name, args);
  }
  if (name === "save_memory") return runSaveMemoryTool(assistant, args, context);
  // Workspace tools (pi port): requires bound workspace; guards live in runtime.
  if (isWorkspaceToolName(name)) return runWorkspaceTool(name, args, context);
  // Guard web search against historical tool_call invocations when enableWebSearch is off.
  if (name === "search_web") {
    if (!state.settings.enableWebSearch) {
      throw new Error(
        "Web search is currently disabled. Stop calling search_web and answer from your own knowledge, or ask the user to re-enable web search.",
      );
    }
    bumpAnalyticsSearchCount();
    return runSearchWeb(args);
  }
  if (name === "scrape_web") {
    if (!state.settings.enableWebSearch) {
      throw new Error("Web search is currently disabled. Stop calling scrape_web.");
    }
    bumpAnalyticsSearchCount();
    return runScrapeWeb(args);
  }
  if (name === "get_time_info") return runGetTimeInfoTool();
  if (name === "clipboard_tool") return runClipboardTool(args);
  if (name === "text_to_speech") return runTextToSpeechTool(args);
  if (name === "ask_user") return runAskUserTool(args);
  if (name === "use_skill") {
    const skillName = String(args.name ?? "").trim();
    if (!getStringArray(assistant.enabledSkills).includes(skillName)) {
      throw new Error(`Skill '${skillName}' is not available. Available skills: ${getStringArray(assistant.enabledSkills).join(", ")}`);
    }
    const path = String(args.path ?? "").trim();
    const content = path ? (() => {
      const target = safeSkillFile(skillName, path);
      if (!target || !existsSync(target)) throw new Error(`File '${path}' not found in skill '${skillName}'`);
      return readFileSync(target, "utf8");
    })() : readSkillBody(skillName);
    if (!content) throw new Error(`Skill '${skillName}' not found`);
    return { name: skillName, content };
  }
  if (name.startsWith("mcp__")) {
    bumpAnalyticsMcpCount();
    // Topic 9 MCP OAuth 2.1 + D13: refresh only the target server's expiring token before invocation.
    const target = resolveMcpToolServer(assistant, name, state.settings.mcpServers);
    if (target) await ensureFreshMcpToken(target.server);
    try {
      return await callMcpTool(assistant, name, args, state.settings.mcpServers, addLog);
    } catch (err) {
      // Decision 4 (7.2): convert MCP failures into structured diagnostics for the model and report to Supervisor.
      throw mcpToolFailureError(target?.server ?? null, name, err);
    }
  }
  throw new Error(`Unknown tool: ${name}`);
}

async function saveToolBinaryContent(data: string, mime: string, prefix: string) {
  const fileId = state.nextFileId++;
  const fileName = `${prefix}-${Date.now()}-${fileId}${extensionFromMime(mime)}`;
  const target = join(filesDir, fileName);
  await Bun.write(target, Buffer.from(data, "base64"));
  const fileEntry: StoredFile = { id: fileId, path: target, fileName, mime, size: statSync(target).size };
  state.files.push(fileEntry);
  saveState();
  return `/api/files/${fileId}/content`;
}

/** Normalize raw tool outputs to ToolResult; MCP images are returned as fileCreations descriptors for the orchestrator. */
export async function toolResultToParts(toolResult: unknown): Promise<ToolResult> {
  if (isRecord(toolResult) && Array.isArray(toolResult.output)) {
    const fileCreations: Array<{ data: string; mime: string; prefix: string }> = [];
    if (Array.isArray(toolResult.fileCreations)) {
      for (const fc of toolResult.fileCreations) {
        if (isRecord(fc)) {
          fileCreations.push({
            data: String(fc.data ?? ""),
            mime: String(fc.mime ?? ""),
            prefix: String(fc.prefix ?? ""),
          });
        }
      }
    }
    return { output: toolResult.output as ToolOutputEntry[], ...(fileCreations.length ? { fileCreations } : {}) };
  }
  if (typeof toolResult === "string") return { output: [{ type: "text", text: toolResult }] };
  if (isRecord(toolResult) && Array.isArray(toolResult.content)) {
    const parts: MessagePart[] = [];
    const fileCreations: Array<{ data: string; mime: string; prefix: string }> = [];
    for (const item of toolResult.content) {
      if (!isRecord(item)) continue;
      const type = String(item.type ?? "").toLowerCase();
      if (type === "text") {
        parts.push({ type: "text", text: String(item.text ?? "") });
        continue;
      }
      if (type === "image") {
        const data = String(item.data ?? item.base64 ?? "");
        const mime = String(item.mimeType ?? item.mime_type ?? "image/png");
        if (data) {
          // Hand off descriptor to orchestrator to persist and generate /api/files/{id}/content URL.
          fileCreations.push({ data, mime, prefix: "mcp-image" });
        }
        continue;
      }
      if (type === "resource" && isRecord(item.resource)) {
        const resource = item.resource;
        const text = String(resource.text ?? "");
        if (text) parts.push({ type: "text", text });
        else parts.push({ type: "text", text: JSON.stringify(item) });
        continue;
      }
      parts.push({ type: "text", text: JSON.stringify(item) });
    }
    return { output: parts, ...(fileCreations.length ? { fileCreations } : {}) };
  }
  return { output: [{ type: "text", text: JSON.stringify(toolResult) }] };
}

/** Persist ToolResult fileCreations to disk and append corresponding image parts. */
export async function realizeToolResult(result: ToolResult): Promise<ToolOutputEntry[]> {
  const extra: MessagePart[] = [];
  if (result.fileCreations) {
    for (const fc of result.fileCreations) {
      const url = await saveToolBinaryContent(fc.data, fc.mime, fc.prefix);
      extra.push({ type: "image", url, metadata: { source: "mcp", mime: fc.mime } });
    }
  }
  return [...result.output, ...extra];
}

export async function executeRegisteredTool(
  name: string,
  args: Record<string, unknown>,
  assistant?: Assistant,
  context?: import("../inference-engine/events").ToolContext,
): Promise<unknown> {
  const asst = assistant || (state?.settings?.assistants?.[0] as Assistant);
  return executeToolCall(
    {
      id: "call_auto",
      type: "function",
      function: {
        name,
        arguments: JSON.stringify(args || {}),
      },
    },
    asst,
    context,
  );
}

