// conversations/helpers.ts — Conversation & message domain helpers (creation, presets, usage, tool approval, abort/delete).
// Discipline: extracted from server.ts with identical behavior.

import type { Assistant, Conversation, JsonValue, Message, MessageNode, MessagePart } from "../foundation/types";
import { estimateTokens, getStringArray, id, isRecord, message, reasoningFromParts, textFromParts } from "../foundation/utils";
import { state } from "../persistence/json-store";
import { broadcastList, dropConversationSse } from "../api/sse";
import { deletePcConversations, flushConvDirtyNow, getConversation, persistConversation, selectedConversationMessages } from "./index";
import { registerConversation, removeConversations } from "./working-set";
import { abortGeneration, generating } from "./generation-state";
import { clearMessageQueue } from "./message-queue";
import { findAssistant as findAssistantCore } from "../assistants";
import { fillContextLimit } from "../inference-engine/providers";
import { finishToolParts } from "../inference-engine/parts";

/** Abort for conversation deletion (called only by deleteConversationsById): clears queue so
 *  the old stream teardown has nothing left to dispatch. */
export function abortConversationGeneration(conversationId: string) {
  const wasGenerating = abortGeneration(conversationId, "deleted");
  generating.delete(conversationId);
  // Mirror completeConversationGeneration: when the user manually stops generation,
  // the sidebar's per-conversation streaming indicator also needs to flip off, and
  // since broadcastNodeUpdateNow no longer calls broadcastList on every chunk we
  // have to refresh the list explicitly here.
  if (wasGenerating) broadcastList();
  // 1.2.6: reconcile live DB on user abort because generating is deleted early, causing
  // completeConversationGeneration to skip reconcile. Safe/idempotent even during delete.
  flushConvDirtyNow();
  const conv = getConversation(conversationId);
  if (conv) persistConversation(conv);
}

export function deleteConversationsById(ids: Set<string>) {
  for (const conversationId of ids) {
    abortConversationGeneration(conversationId);
    // R2-4+R2-6: close detail streams and clear pending node broadcasts
    dropConversationSse(conversationId);
    // Clear in-memory send queue when deleting conversation.
    clearMessageQueue(conversationId);
  }
  // P7: engine_compactions lives in the conversation row and cascades on delete.
  // Evict from working set before deleting from live DB so dirty flushes cannot re-upsert.
  removeConversations(ids);
  deletePcConversations(Array.from(ids));
  broadcastList();
}

export function findAssistant(idValue = state.settings.assistantId) {
  return findAssistantCore(state.settings.assistants, idValue);
}

/** Seed effective injection bindings from assistant defaults when creating a new conversation
 *  for an assistant with allowConversationPromptInjection enabled (since PC creates conversations
 *  lazily on first message, home-page toggles are stored on the assistant). */
export function seedConversationInjectionBinding(conversation: Conversation, assistant: Assistant): void {
  if (assistant.allowConversationPromptInjection !== true) return;
  conversation.modeInjectionIds = getStringArray(assistant.modeInjectionIds);
  conversation.lorebookIds = getStringArray(assistant.lorebookIds);
}

/** init applies only when creating a new conversation (existing ones are returned as-is);
 *  creation-time attributes like workspaceId cannot be rebound afterward. */
export function ensureConversation(idValue: string, init?: { workspaceId?: string | null }) {
  let conversation = getConversation(idValue);
  if (!conversation) {
    const now = Date.now();
    const assistant = findAssistant(state.settings.assistantId);
    conversation = {
      id: idValue,
      assistantId: assistant.id,
      systemPrompt: null,
      title: "",
      messages: presetMessageNodes(assistant),
      chatSuggestions: [],
      isPinned: false,
      createAt: now,
      updateAt: now,
      workspaceId: init?.workspaceId ?? null,
      workspaceCwd: null,
      engineCompactions: null,
    };
    seedConversationInjectionBinding(conversation, assistant);
    registerConversation(conversation); // New: register in-memory first so checkout won't load an empty tree from DB
    // 1.2.6: persist new conversation row immediately so subsequent node upserts satisfy FK.
    persistConversation(conversation);
  }
  return conversation;
}

export function roleFromPreset(value: unknown): Message["role"] {
  const role = String(value ?? "USER").toUpperCase();
  if (role === "ASSISTANT" || role === "SYSTEM" || role === "TOOL") return role;
  return "USER";
}

export function partsFromPreset(value: unknown): MessagePart[] {
  // Boundary cast: preset comes from settings JSON as UIMessagePart[] (matches frontend/Android)
  if (Array.isArray(value)) return value as MessagePart[];
  if (typeof value === "string") return [{ type: "text", text: value }];
  if (isRecord(value) && Array.isArray(value.parts)) return value.parts as MessagePart[];
  if (isRecord(value) && typeof value.content === "string") return [{ type: "text", text: value.content }];
  return [];
}

export function presetMessageNodes(assistant: Assistant): MessageNode[] {
  return (Array.isArray(assistant.presetMessages) ? assistant.presetMessages : [])
    .map((preset) => {
      if (!isRecord(preset)) return null;
      const msg = message(roleFromPreset(preset.role), partsFromPreset(preset), String(preset.modelId ?? "") || null);
      if (typeof preset.id === "string") msg.id = preset.id;
      if (typeof preset.createdAt === "string") msg.createdAt = preset.createdAt;
      if (typeof preset.finishedAt === "string" || preset.finishedAt === null) msg.finishedAt = preset.finishedAt as string | null;
      return { id: id(), messages: [msg], selectIndex: 0 };
    })
    .filter(Boolean) as MessageNode[];
}

export function finishMessage(msg: Message, parts: MessagePart[], usage: JsonValue | null = msg.usage) {
  msg.parts = parts;
  msg.finishedAt = new Date().toISOString();
  msg.usage = usage;
}

export function appendTextPart(msg: Message, text: string) {
  const last = msg.parts[msg.parts.length - 1];
  if (last && typeof last === "object" && !Array.isArray(last) && last.type === "text") {
    last.text = String(last.text ?? "") + text;
  } else {
    msg.parts.push({ type: "text", text });
  }
}

export function summaryAsText(msg: Message) {
  return `[${msg.role}]: ${textFromParts(msg.parts)}`;
}
/** Text length of tool parts (input JSON + text/error outputs) so tool-heavy sessions are
 *  not severely underestimated for compaction triggers and usage display. */
function toolPartsTextVolume(parts: MessagePart[]) {
  let volume = "";
  for (const part of parts) {
    if (!isRecord(part) || part.type !== "tool") continue;
    volume += String(part.input ?? "");
    if (!Array.isArray(part.output)) continue;
    for (const entry of part.output) {
      if (!isRecord(entry)) continue;
      const errorText = (entry as { error?: unknown }).error;
      if (entry.type === "text") volume += String(entry.text ?? "");
      else if (typeof errorText === "string") volume += errorText;
    }
  }
  return volume;
}

export function estimatePromptTokensForConversation(conversation: Conversation) {
  return selectedConversationMessages(conversation).reduce((sum, msg) => {
    // Preserve legacy heuristic: exclude assistant prose, but include tool round-trips.
    const textTokens = msg.role !== "ASSISTANT" ? estimateTokens(textFromParts(msg.parts)) : 0;
    return sum + textTokens + estimateTokens(toolPartsTextVolume(msg.parts));
  }, 0);
}

export function ensureUsage(msg: Message, conversation?: Conversation) {
  const existing = msg.usage as Record<string, unknown> | null | undefined;
  const usable = existing && typeof existing === "object" && !Array.isArray(existing);
  // Per-field fallback: some Anthropic-compatible endpoints (e.g. Kimi) report input_tokens in
  // message_start but omit usage in message_delta. Preserve real fields and estimate only missing (0) sides.
  const promptReal = usable && Number(existing.promptTokens ?? 0) > 0;
  // Check > 1 (not > 0) for completionTokens: Anthropic message_start emits an initial placeholder of 1,
  // which pi's vendored client retains when compatible endpoints omit message_delta usage.
  const completionReal = usable && Number(existing.completionTokens ?? 0) > 1;
  if (promptReal && completionReal) return;
  // Reasoning models output both prose and thinking; count both non-empty segments.
  const visibleText = textFromParts(msg.parts);
  const reasoningText = reasoningFromParts(msg.parts);
  const estimatedCompletion =
    (visibleText ? estimateTokens(visibleText) : 0) + (reasoningText ? estimateTokens(reasoningText) : 0);
  const promptTokens = promptReal
    ? Number(existing.promptTokens)
    : conversation ? estimatePromptTokensForConversation(conversation) : 0;
  const completionTokens = completionReal ? Number(existing.completionTokens) : estimatedCompletion;
  msg.usage = {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    // Preserve real upstream cache-hit counts.
    cachedTokens: usable ? Number(existing.cachedTokens ?? 0) : 0,
    // Mark estimated if either side was estimated.
    estimated: true,
    // Keep real measured generationMs alongside estimated tokens.
    ...(usable && Number(existing.generationMs ?? 0) > 0 ? { generationMs: Number(existing.generationMs) } : {}),
  };
  fillContextLimit(msg);
}

export function toolApprovalType(part: JsonValue) {
  return isRecord(part) && isRecord(part.approvalState) ? String(part.approvalState.type ?? "auto") : "auto";
}

export function hasToolParts(msg: Message) {
  return msg.parts.some((part) => isRecord(part) && part.type === "tool");
}

export function hasPendingToolApproval(msg: Message) {
  return msg.parts.some((part) => isRecord(part) && part.type === "tool" && toolApprovalType(part) === "pending");
}

export function canResumeToolExecution(part: JsonValue) {
  const type = toolApprovalType(part);
  return type === "approved" || type === "denied" || type === "answered";
}

export function hasResumableToolParts(msg: Message) {
  return msg.parts.some((part) =>
    isRecord(part) &&
    part.type === "tool" &&
    (!Array.isArray(part.output) || part.output.length === 0) &&
    canResumeToolExecution(part)
  );
}

// Detect an empty in-progress ASSISTANT placeholder (no text/reasoning/tool/media, only loading or empty)
// so it does not consume a contextMessageLimit slot (issue #16). Must check content rather than finishedAt
// because tool-resume assistant messages also have finishedAt=null.

// Mark any pending tools in the previous ASSISTANT message (e.g. unanswered ask_user when user sends
// a new message or regenerates) as cancelled so the next turn proceeds cleanly (matches Android 05c12488).
// Returns true if modified so caller can broadcast.
export function finishInterruptedPendingToolsInConversation(conversation: Conversation): boolean {
  const lastNode = conversation.messages[conversation.messages.length - 1];
  if (!lastNode) return false;
  const lastMessage = lastNode.messages[lastNode.selectIndex] ?? lastNode.messages[0];
  if (!lastMessage || lastMessage.role !== "ASSISTANT") return false;
  let changed = false;
  lastMessage.parts = lastMessage.parts.map((part) => {
    if (!isRecord(part) || part.type !== "tool") return part;
    if (toolApprovalType(part) !== "pending") return part;
    changed = true;
    return {
      ...part,
      approvalState: {
        type: "denied",
        reason: "User cancelled by sending a new message",
      },
      output: Array.isArray(part.output) && part.output.length > 0 ? part.output : [
        { type: "text", text: "Tool execution cancelled by user (new message sent)." },
      ],
    };
  });
  if (!changed) return false;
  // #59: stamp toolFinishedAt on interrupted pending cards and any other unstamped finished cards.
  finishToolParts(lastMessage);
  if (!lastMessage.finishedAt) lastMessage.finishedAt = new Date().toISOString();
  // Clean up leftover loading placeholders
  lastMessage.parts = lastMessage.parts.filter((part) =>
    !(isRecord(part) && part.type === "loading"),
  );
  return true;
}
