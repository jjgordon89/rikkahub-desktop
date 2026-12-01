// inference-engine/message-enrichment.ts — Engine-agnostic message enrichment layer.
//
// Centralizes all text transformations from DB messages to model-visible messages
// (message templates, time reminders, lorebook/mode injections, context windowing)
// shared by both chat engine and pi workspace engine.
// Synthetic messages (reminders/injections) are never persisted to DB and are tracked
// via EnrichResult.syntheticIds; system-position injections are returned separately.

import type { Assistant, Conversation, JsonValue, Message, MessagePart, Model } from "../foundation/types";
import { applyPlaceholders, cloneJson, getStringArray, message, textFromParts } from "../foundation/utils";
import { state } from "../persistence/json-store";
import { SubAgentToolPolicies } from "../subagents/policy";
import {
  activePromptInjections as activePromptInjectionsCore,
  applyMessageTemplateToParts,
  applyPromptInjectionsToMessages,
  templateVariables as templateVariablesCore,
} from "../assistants";

// ---- Template variables (shared with conversation-encoding) ----

export function templateVariables(messageText: string, role: string, assistant: Assistant, modelItem: Model, at?: Date) {
  return templateVariablesCore(
    messageText,
    role,
    assistant,
    modelItem,
    String(state.settings.displaySetting.userNickname ?? "").trim() || "User",
    at,
  );
}

// ---- Time reminders (moved from conversation-encoding.timeReminderContent) ----

function messageTimestamp(msg: Message): Date | undefined {
  const parsed = Date.parse(String(msg.createdAt ?? ""));
  return Number.isFinite(parsed) ? new Date(parsed) : undefined;
}

// Insert a time reminder before a USER message when gap exceeds this threshold (always on first message).
// Hardcoded to 10min for desktop IM cadence.
const TIME_REMINDER_GAP_THRESHOLD_SECONDS = 10 * 60;

function timeReminderContent(current: Message, previous?: Message) {
  const currentTime = new Date(current.createdAt);
  const weekday = new Intl.DateTimeFormat(undefined, { weekday: "long" }).format(currentTime);
  const timeText = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" }).format(currentTime);
  if (!previous) return `<time_reminder>Current time: ${weekday}, ${timeText}</time_reminder>`;
  const gapSeconds = Math.floor((Date.parse(current.createdAt) - Date.parse(previous.createdAt)) / 1000);
  // Guard against NaN gapSeconds when createdAt is unparseable; 3 tiers match Android TimeReminderTransformer (min/h/d).
  if (!(gapSeconds > TIME_REMINDER_GAP_THRESHOLD_SECONDS)) return "";
  const gapText =
    gapSeconds < 3600
      ? `${Math.floor(gapSeconds / 60)} min`
      : gapSeconds < 86400
        ? `${Math.floor(gapSeconds / 3600)} h`
        : `${Math.floor(gapSeconds / 86400)} d`;
  return `<time_reminder>Current time: ${weekday}, ${timeText} (${gapText} since last message)</time_reminder>`;
}

/** Insert time reminders before USER messages (always on first, then when gap > 10min).
 *  Returns a new array; synthetic reminder IDs are exposed via EnrichResult.syntheticIds. */
export function applyTimeReminders(
  messages: Message[],
  assistant: Assistant,
  previousUserMessage?: Message,
): { messages: Message[]; syntheticIds: Set<string> } {
  if (!assistant.enableTimeReminder) return { messages, syntheticIds: new Set() };
  const out: Message[] = [];
  const syntheticIds = new Set<string>();
  let firstUserReminderInjected = false;
  let previous = previousUserMessage;
  for (const selected of messages) {
    if (selected.role === "USER") {
      const reminder = timeReminderContent(selected, firstUserReminderInjected ? previous : undefined);
      if (reminder) {
        const reminderMessage = message("USER", [{ type: "text", text: reminder }]);
        syntheticIds.add(reminderMessage.id);
        out.push(reminderMessage);
      }
      firstUserReminderInjected = true;
    }
    out.push(selected);
    previous = selected;
  }
  return { messages: out, syntheticIds };
}

// ---- Lorebook / mode injections ----

export interface ConversationInjectionOverride {
  modeInjectionIds: string[];
  lorebookIds: string[];
}

/** Resolve effective injection IDs (Topic 9: uses conversation-level bindings when enabled).
 *  Subagents run in isolated context and do not inherit parent mode injections or lorebooks. */
export function activePromptInjections(
  conversation: Conversation,
  assistant: Assistant,
  messages: Message[],
): Array<Record<string, JsonValue>> {
  if (SubAgentToolPolicies.isSubAgent(conversation.id)) {
    return [];
  }
  const override = assistant.allowConversationPromptInjection === true
    ? {
        modeInjectionIds: getStringArray(conversation.modeInjectionIds),
        lorebookIds: getStringArray(conversation.lorebookIds),
      }
    : undefined;
  return activePromptInjectionsCore(assistant, messages, state.settings.lorebooks, state.settings.modeInjections, override);
}

/** Split injections by position: system-position text is returned separately; chat-position
 *  injections are inserted into messages and tracked as synthetic. */
export function splitInjectionsByPlacement(injections: Array<Record<string, JsonValue>>) {
  const system = injections.filter((injection) => {
    const position = String(injection.position ?? "").toLowerCase();
    return position === "before_system_prompt" || position === "after_system_prompt";
  });
  const chat = injections.filter((injection) => {
    const position = String(injection.position ?? "").toLowerCase();
    return position !== "before_system_prompt" && position !== "after_system_prompt";
  });
  return { system, chat };
}

// ---- Message templates (placeholders + template wrapper, per message) ----

/** Apply placeholder expansion (non-ASSISTANT) and template wrapping to a single message. */
export function applyTemplateToMessage(
  selected: Message,
  template: string,
  role: string,
  assistant: Assistant,
  modelItem: Model,
): MessagePart[] {
  const rawContent = textFromParts(selected.parts);
  const messageAt = messageTimestamp(selected);
  if (selected.role === "ASSISTANT") {
    // Assistant messages skip placeholder expansion and only apply the template.
    return applyMessageTemplateToParts(selected.parts, "assistant", template, messageAt);
  }
  const placeholderParts = selected.parts.map((part) =>
    part.type === "text"
      ? { ...part, text: applyPlaceholders(String(part.text ?? ""), templateVariables(rawContent, role, assistant, modelItem, messageAt)) }
      : part,
  );
  return applyMessageTemplateToParts(placeholderParts, role, template, messageAt);
}

// ---- Hysteresis context truncation (Topic 11-P2-1) ----

/** Hysteresis window start index: advances in steps of ceil(limit * 0.2) when exceeding limit. */
export function truncationStartFor(messageCount: number, contextLimit: number): number {
  if (!(contextLimit > 0) || messageCount <= contextLimit) return 0;
  const step = Math.max(1, Math.ceil(contextLimit * 0.2));
  return Math.floor((messageCount - contextLimit) / step) * step;
}

/** Executed tool = has output (matches Android UIMessagePart.Tool.isExecuted). */
function toolPartExecuted(part: MessagePart): boolean {
  return part.type === "tool" && Array.isArray(part.output) && part.output.length > 0;
}

/** Walk truncation start index backward to a safe boundary so tool calls and results are never split
 *  (matches Android limitContext alignContextStart, preventing upstream 400 errors on orphan tool results).
 *  R1: executed tool -> walk back to its unexecuted call; R2: unexecuted call -> walk back to triggering USER. */
export function alignContextStart(messages: Message[], start: number): number {
  let adjusted = Math.min(start, messages.length);
  const visited = new Set<number>();
  let needsAdjustment = true;
  while (needsAdjustment && adjusted > 0) {
    needsAdjustment = false;
    if (visited.has(adjusted)) break; // guard against cycles
    visited.add(adjusted);
    const current = messages[adjusted];
    if (!current) break;
    const tools = current.parts.filter((p): p is Extract<MessagePart, { type: "tool" }> => p.type === "tool");
    // R1: executed tool -> find preceding unexecuted call
    if (tools.some((t) => toolPartExecuted(t))) {
      for (let i = adjusted - 1; i >= 0; i--) {
        if (messages[i].parts.some((p) => p.type === "tool" && !toolPartExecuted(p))) {
          adjusted = i;
          needsAdjustment = true;
          break;
        }
      }
    }
    // R2: unexecuted tool call -> walk back to nearest USER message
    if (messages[adjusted].parts.some((p) => p.type === "tool" && !toolPartExecuted(p))) {
      for (let i = adjusted - 1; i >= 0; i--) {
        if (messages[i].role === "USER") {
          adjusted = i;
          needsAdjustment = true;
          break;
        }
      }
    }
  }
  return adjusted;
}

// ---- Main orchestration: shared enrichment pipeline ----

export interface EnrichOptions {
  conversation: Conversation;
  assistant: Assistant;
  model: Model;
  /** Window anchor (P9): keep from this message onward (max with hysteresis start), used for engine compaction cutMessageId. */
  windowStartMessageId?: string;
  /** Baseline message before first USER for time reminders (system message in chat engine, omitted in pi). */
  timeReminderAnchor?: Message;
}

export interface EnrichResult {
  /** Enriched message sequence (excludes system-position injections). */
  messages: Message[];
  /** System-position injection text (before/after concatenated for caller's system prompt). */
  systemInjectionBefore: string;
  systemInjectionAfter: string;
  /** Matched injection entries (for diagnostics/tests). */
  injections: Array<Record<string, JsonValue>>;
  /** IDs of synthetic messages generated this turn (reminders/chat-position injections). */
  syntheticIds: Set<string>;
}

/** Main message enrichment pipeline: windowing -> templates/placeholders -> time reminders -> injections.
 *  Pure function; callers must not re-apply applyMessageTemplateToParts. */
export function enrichMessages(baseMessages: Message[], options: EnrichOptions): EnrichResult {
  const { conversation, assistant, model } = options;
  const template = assistant.messageTemplate?.trim() || "{{ message }}";

  // 1. Windowing: max of hysteresis truncation and compaction cut anchor.
  const hysteresisStart = truncationStartFor(baseMessages.length, assistant.contextMessageLimit);
  const anchorIndex = options.windowStartMessageId
    ? baseMessages.findIndex((msg) => msg.id === options.windowStartMessageId)
    : -1;
  // Align start index backward so tool call/result pairs are never split.
  const rawStart = Math.max(hysteresisStart, anchorIndex >= 0 ? anchorIndex : 0);
  const start = alignContextStart(baseMessages, rawStart);
  const windowed = start > 0 ? baseMessages.slice(start) : baseMessages;

  // 2. Render templates/placeholders per message.
  const templated = windowed.map((msg) => {
    const role = msg.role === "SYSTEM" ? "system" : msg.role === "TOOL" ? "tool" : msg.role === "ASSISTANT" ? "assistant" : "user";
    return { ...msg, parts: applyTemplateToMessage(msg, template, role, assistant, model) };
  });

  // 3. Time reminders (after templates, before injections).
  const { messages: withReminders, syntheticIds: reminderIds } = applyTimeReminders(
    templated,
    assistant,
    options.timeReminderAnchor,
  );

  // 4. Lorebook / mode injections (system-position extracted, chat-position inserted).
  const injections = activePromptInjections(conversation, assistant, withReminders);
  const { system, chat } = splitInjectionsByPlacement(injections);
  const withRemindersIds = new Set(withReminders.map((msg) => msg.id));
  const injected = applyPromptInjectionsToMessages(withReminders, chat);
  const syntheticIds = new Set(reminderIds);
  for (const msg of injected) {
    if (!withRemindersIds.has(msg.id)) syntheticIds.add(msg.id);
  }

  const systemTextOf = (position: string) =>
    system
      .filter((injection) => String(injection.position ?? "").toLowerCase() === position)
      .map((injection) => String(injection.content ?? "").trim())
      .filter(Boolean)
      .join("\n");

  return {
    messages: injected,
    systemInjectionBefore: systemTextOf("before_system_prompt"),
    systemInjectionAfter: systemTextOf("after_system_prompt"),
    injections,
    syntheticIds,
  };
}

/** For manual compaction only: strip synthetic messages so the summary only covers real conversation turns. */
export function encodableMessages(enriched: Message[], syntheticIds: Set<string>): Message[] {
  return enriched.filter((msg) => !syntheticIds.has(msg.id)).map((msg) => cloneJson(msg));
}
