// inference-engine/conversation-encoding.ts — Conversation -> three-provider request body encoding layer
// (template variables, prompt injection, OpenAI messages / Responses API input / Google contents building)
// Rule: moved verbatim from server.ts (Phase 5.3d), behavior unchanged.

import type { ApiMessage, Assistant, Conversation, JsonValue, Message, Model } from "../foundation/types";
import { applyPlaceholders, cloneJson, getStringArray, message, renderTemplate, textFromParts } from "../foundation/utils";
import { state } from "../persistence/json-store";
import { frozenContextBlocks } from "./context-snapshots";
import { buildSearchContext } from "../search";
import { findModel } from "../model-providers";
import { listSkills } from "../tools/skills";
import { conversationFunctionTools } from "../tools/bound";
import { GOOGLE_SAFETY_SETTINGS, apiContentFromParts, apiContentText, appendAssistantApiMessages, googleContentsFromApiMessages, googleFunctionDeclarations, googleGenerationConfig, hasBuiltInTool, hostOfProvider, responseApiMessagesFromUiMessages, supportsAbility, supportsOutputModality } from "./message-builder";
import { responsesHistoryReasoningAllowed } from "../model-providers/request-dialect";
import { isEmptyAssistantPlaceholder } from "./parts";
import { enrichMessages, templateVariables } from "./message-enrichment";
import { SubAgentToolPolicies, DEFAULT_SUBAGENT_SYSTEM_PROMPT } from "../subagents/policy";

// Message templates / time reminders / lorebook+mode injection / hysteresis truncation now live in message-enrichment.ts
// (engine-agnostic layer); this file only encodes enriched output into the three provider request bodies.

function buildSkillsContext(assistant: Assistant) {
  const enabled = new Set(getStringArray(assistant.enabledSkills));
  const available = listSkills().filter((skill) => enabled.has(skill.name));
  if (available.length === 0) return "";
  const body = available
    .map((skill) => `  <skill>\n    <name>${skill.name}</name>\n    <description>${skill.description}</description>\n  </skill>`)
    .join("\n");
  return `**Skills**
You have access to the following skills. Use the \`use_skill\` tool to load a skill's instructions when the user's request matches.
<available_skills>
${body}
</available_skills>`;
}

export function buildGoogleRequestBody(messagesForApi: ApiMessage[], modelItem: Model, assistant: Assistant) {
  const systemContent = messagesForApi.find((item) => item.role === "system")?.content;
  const hasImageOutput = supportsOutputModality(modelItem, "IMAGE");
  const functionTools = supportsAbility(modelItem, "TOOL")
    ? conversationFunctionTools(assistant, modelItem)
    : [];
  const functionDeclarations = googleFunctionDeclarations(functionTools);
  // Built-in tools (googleSearch/urlContext) are mutually exclusive with function tools, prioritizing built-ins to mirror Android
  // buildCompletionRequestBody:446-468 (model.tools overrides functionDeclarations).
  const builtInTools: Record<string, JsonValue>[] = [];
  if (hasBuiltInTool(modelItem, "search")) builtInTools.push({ googleSearch: {} });
  if (hasBuiltInTool(modelItem, "url_context") || hasBuiltInTool(modelItem, "urlContext")) {
    builtInTools.push({ urlContext: {} });
  }
  const tools = builtInTools.length
    ? builtInTools
    : functionDeclarations.length
      ? [{ functionDeclarations }]
      : undefined;
  const body: Record<string, JsonValue> = {
    // Do not send system for image-output models, aligned with Android buildCompletionRequestBody:352.
    ...(systemContent && !hasImageOutput
      ? { systemInstruction: { parts: [{ text: apiContentText(systemContent) }] } }
      : {}),
    generationConfig: googleGenerationConfig(modelItem, assistant),
    contents: googleContentsFromApiMessages(messagesForApi),
    ...(tools ? { tools } : {}),
    safetySettings: GOOGLE_SAFETY_SETTINGS,
  };
  return body;
}

// Group ASSISTANT message parts by tool boundary. Mirrors Android
// ai/src/main/java/me/rerere/ai/provider/providers/ProviderMessageUtils.kt
// groupPartsByToolBoundary: consecutive executed tool parts are grouped with their preceding
// content (including reasoning) into one assistant message, avoiding clearing reasoning
// prematurely across multiple tool flushes — required by DeepSeek V4 thinking mode where every
// assistant message with tool_calls must carry reasoning_content.
//
// This function now only handles routing + system assembly + empty-placeholder stripping; message enrichment (templates/reminders/injection/truncation)
// is delegated to message-enrichment.enrichMessages — pi workspace engine consumes the same result.
function conversationTransformedMessages(conversation: Conversation, assistant: Assistant) {
  const picked = findModel(assistant.chatModelId ?? state.settings.chatModelId);
  // 1.5.0 follows Android Migration_16_17: truncateIndex ("clear context" divider) is deprecated;
  // context trimming now uses only two orthogonal mechanisms — assistant contextMessageLimit slicing + conversation compaction.
  const visibleNodes = conversation.messages;
  // Strip trailing empty "generating" ASSISTANT placeholder before enrichment; see isEmptyAssistantPlaceholder
  // (issue #16 + tool recovery compatibility).
  const contextNodes = visibleNodes.filter((node, index) => {
    if (index !== visibleNodes.length - 1) return true;
    const selected = node.messages[node.selectIndex] ?? node.messages[0];
    return !isEmptyAssistantPlaceholder(selected);
  });
  const selectedMessages = contextNodes
    .map((node) => node.messages[node.selectIndex] ?? node.messages[0])
    .filter(Boolean)
    .map((msg) => cloneJson(msg));

  const isSubAgent = SubAgentToolPolicies.isSubAgent(conversation.id);
  const effectiveSystemPrompt = isSubAgent
    ? (String(conversation.systemPrompt ?? "").trim() || DEFAULT_SUBAGENT_SYSTEM_PROMPT)
    : (assistant.allowConversationSystemPrompt ? String(conversation.systemPrompt ?? "").trim() : "") || assistant.systemPrompt.trim();

  const permitsMemory = isSubAgent
    ? (SubAgentToolPolicies.permits(conversation.id, "memory_tool") || SubAgentToolPolicies.permits(conversation.id, "save_memory"))
    : true;
  const contextBlocks = isSubAgent
    ? (permitsMemory ? frozenContextBlocks(assistant, conversation.id) : [])
    : frozenContextBlocks(assistant, conversation.id);

  // Topic 11-P1-2: system sections ordered from stable to volatile. Topic 12 freezes memory/recent conversations
  // into conversation-level snapshots (context-snapshots.ts). P6 retired: former leading workspace section removed —
  // active workspaces always use pi sessions (agent identity is carried by pi system prompt + appendSystemPrompt).
  const systemParts = [
    effectiveSystemPrompt
      ? renderTemplate(effectiveSystemPrompt, templateVariables("", "system", assistant, picked.model))
      : "",
    isSubAgent ? "" : buildSkillsContext(assistant),
    isSubAgent ? "" : buildSearchContext(),
    ...contextBlocks,
  ].filter(Boolean);

  const systemMessage = systemParts.length
    ? message("SYSTEM", [{ type: "text", text: systemParts.join("\n\n") }])
    : null;

  const enriched = enrichMessages(selectedMessages, {
    conversation,
    assistant,
    model: picked.model,
    // Chat engine has no persistent summary or compaction anchor; workspace engine passes effectiveEngineCompaction anchor (P9).
    timeReminderAnchor: systemMessage ?? undefined,
  });

  // System-position injections (before/after_system_prompt) merge into system: before first, after last,
  // matching Android PromptInjectionTransformer system semantics; standalone if no system prompt exists.
  const systemWithInjections = [
    enriched.systemInjectionBefore,
    systemMessage ? textFromParts(systemMessage.parts) : "",
    enriched.systemInjectionAfter,
  ].filter(Boolean).join("\n");

  const internalMessages: Message[] = [];
  if (systemWithInjections) {
    internalMessages.push(message("SYSTEM", [{ type: "text", text: systemWithInjections }]));
  }
  internalMessages.push(...enriched.messages);
  return { messages: internalMessages, picked };
}

export function conversationMessagesForApi(
  conversation: Conversation,
  assistant: Assistant,
  // Aligned with Android commit e63d017: OpenAI providerSetting.includeHistoryReasoning
  // controls whether historical assistant reasoning_content is sent back upstream. Defaults to true,
  // matching Android ChatCompletionsAPI.buildMessages.
  includeHistoryReasoning: boolean = true,
) {
  const { messages: transformedMessages, picked } = conversationTransformedMessages(conversation, assistant);

  const items: ApiMessage[] = [];
  for (const selected of transformedMessages) {
    const role = selected.role === "SYSTEM" ? "system" : selected.role === "TOOL" ? "tool" : selected.role === "ASSISTANT" ? "assistant" : "user";
    if (selected.role === "ASSISTANT") {
      appendAssistantApiMessages(items, selected, includeHistoryReasoning);
      continue;
    }
    const rawContent = textFromParts(selected.parts);
    const content = apiContentFromParts(selected.parts, rawContent, picked.model);
    if (!content) continue;
    items.push({ role, content });
  }
  return items;
}

/** Historical assistant parts for Interactions API: aligned by index with assistant messages in messagesForApi
 *  (both come from the same conversationTransformedMessages enrichment pass, so order matches).
 *  Provider signatures (interactions_signature) only live in persisted part metadata — chat-completions
 *  shaped messagesForApi cannot carry them, so stateless Interactions replay must read from source. */
export function conversationAssistantHistoryParts(
  conversation: Conversation,
  assistant: Assistant,
  messagesForApi: ApiMessage[],
): Array<Record<string, unknown>[]> {
  const expected = messagesForApi.filter((item) => item?.role === "assistant").length;
  const { messages: transformedMessages } = conversationTransformedMessages(conversation, assistant);
  const parts: Array<Record<string, unknown>[]> = [];
  for (const selected of transformedMessages) {
    if (selected.role !== "ASSISTANT") continue;
    parts.push(selected.parts as unknown as Array<Record<string, unknown>>);
    if (parts.length >= expected) break;
  }
  return parts;
}

export function conversationResponseApiInput(conversation: Conversation, assistant: Assistant) {  const { messages: transformedMessages, picked } = conversationTransformedMessages(conversation, assistant);
  // Historical reasoning replay dialect: official OpenAI hosts only (third-party Responses endpoints vary; Volcengine
  // returns 400, see responsesHistoryReasoningAllowed header); also respects provider-level
  // includeHistoryReasoning toggle (same semantics as chat-completions e63d017 —
  // only openai-type providers reach Responses path, no need to re-check type).
  const includeReasoningItems = responsesHistoryReasoningAllowed(hostOfProvider(picked.provider))
    && picked.provider.includeHistoryReasoning !== false;
  return responseApiMessagesFromUiMessages(transformedMessages, picked.model, includeReasoningItems);
}

export function conversationResponseApiInstructions(conversation: Conversation, assistant: Assistant) {
  const { messages: transformedMessages, picked } = conversationTransformedMessages(conversation, assistant);
  return transformedMessages
    .filter((item) => item.role === "SYSTEM")
    .map((item) =>
      applyPlaceholders(
        textFromParts(item.parts),
        templateVariables(textFromParts(item.parts), "system", assistant, picked.model),
      )
    )
    .filter(Boolean)
    .join("\n");
}
