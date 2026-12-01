// inference-engine/parts.ts — Streaming message part mutation helpers.
// Purely mutates a single Message's parts without persisting state or broadcasting SSE.

import type { JsonValue, Message, ReasoningPart, ToolPart } from "../foundation/types";
import { isRecord } from "../foundation/utils";

export function setMessageLoading(msg: Message, label = "正在生成回复") {
  if (msg.parts.length > 0) return;
  msg.parts = [{ type: "loading", label }];
}

/** Remove loading placeholder (inverse of setMessageLoading). Idempotent. */
export function stripLoadingPlaceholder(msg: Message) {
  if (!msg.parts.some((part) => isRecord(part) && part.type === "loading")) return;
  msg.parts = msg.parts.filter((part) => !(isRecord(part) && part.type === "loading"));
}

export function finishReasoningParts(msg: Message) {
  const now = new Date().toISOString();
  msg.parts = msg.parts.map((part) => {
    if (part && typeof part === "object" && !Array.isArray(part) && part.type === "reasoning" && !part.finishedAt) {
      return { ...part, finishedAt: now };
    }
    return part;
  });
}

export function hasOpenReasoningPart(msg: Message) {
  return msg.parts.some((part) =>
    part && typeof part === "object" && !Array.isArray(part) && part.type === "reasoning" && !part.finishedAt
  );
}

/** Finalize tool cards (#59): backfill metadata.toolFinishedAt for completed tools missing it; skips pending cards. */
export function finishToolParts(msg: Message) {
  const now = new Date().toISOString();
  msg.parts = msg.parts.map((part) => {
    if (!isRecord(part) || part.type !== "tool") return part;
    if (!Array.isArray(part.output) || part.output.length === 0) return part;
    if (isRecord(part.approvalState) && String(part.approvalState.type ?? "") === "pending") return part;
    if (isRecord(part.metadata) && typeof part.metadata.toolFinishedAt === "string") return part;
    return { ...part, metadata: { ...(isRecord(part.metadata) ? part.metadata : {}), toolFinishedAt: now } };
  });
}

/** Replace loading / placeholder reasoning with a tool part (called on tool_call_created). */
export function replaceLoadingReasoningWithTool(msg: Message, toolPart: ToolPart) {
  markStreamFirstContent(msg);
  msg.parts = msg.parts.filter((part) => !(
    part &&
    typeof part === "object" &&
    !Array.isArray(part) &&
    (part.type === "loading" || (part.type === "reasoning" && part.reasoning === "正在生成回复"))
  ));
  msg.parts.push(toolPart);
}

const streamStartedMessages = new WeakSet<Message>();

export { streamStartedMessages };

export function markStreamFirstContent(msg: Message | undefined) {
  if (!msg) return;
  if (streamStartedMessages.has(msg)) return;
  streamStartedMessages.add(msg);
  msg.createdAt = new Date().toISOString();
}

export function ensureReasoningPart(hooks: { message?: Message }, metadata?: Record<string, JsonValue>) {
  if (!hooks.message) return null;
  hooks.message.parts = hooks.message.parts.filter((part) => !(
    part &&
    typeof part === "object" &&
    !Array.isArray(part) &&
    (part.type === "loading" || (part.type === "reasoning" && part.reasoning === "正在生成回复"))
  ));
  const last = hooks.message.parts[hooks.message.parts.length - 1];
  if (last && typeof last === "object" && !Array.isArray(last) && last.type === "reasoning") {
    if (metadata && Object.keys(metadata).length > 0) {
      last.metadata = { ...(isRecord(last.metadata) ? last.metadata : {}), ...metadata };
    }
    return last;
  }
  const next: ReasoningPart = {
    type: "reasoning",
    reasoning: "",
    createdAt: new Date().toISOString(),
    finishedAt: null,
    ...(metadata && Object.keys(metadata).length > 0 ? { metadata } : {}),
  };
  hooks.message.parts.push(next);
  return next;
}

export function appendReasoningDelta(hooks: { message?: Message; sink?: (event: any) => void }, text: string, metadata?: Record<string, JsonValue>) {
  if (!hooks.message) return;
  if (hooks.sink) {
    hooks.sink({ kind: "reasoning_delta", text, metadata });
    return;
  }
  markStreamFirstContent(hooks.message);
  const part = ensureReasoningPart(hooks, metadata);
  if (part && text) part.reasoning = String(part.reasoning ?? "") + text;
}

export function normalizeGeneratedImageUrl(value: string) {
  const text = value.trim();
  if (!text || text.startsWith("data:") || /^https?:\/\//i.test(text)) return text;
  return `data:image/png;base64,${text}`;
}

export function addStreamImage(hooks: { message?: Message; sink?: (event: any) => void } | undefined, url: string, metadata: Record<string, JsonValue> = {}) {
  if (!hooks?.message) return;
  if (hooks.sink) {
    hooks.sink({ kind: "image_delta", url, metadata });
    return;
  }
  const normalized = normalizeGeneratedImageUrl(url);
  if (!normalized) return;
  markStreamFirstContent(hooks.message);
  hooks.message.parts.push({ type: "image", url: normalized, metadata });
}

export function addStreamText(hooks: { message?: Message; sink?: (event: any) => void } | undefined, text: string) {
  if (!hooks?.message || !text) return;
  if (hooks.sink) {
    hooks.sink({ kind: "text_delta", text });
    return;
  }
  markStreamFirstContent(hooks.message);
  const hadOpenReasoning = hasOpenReasoningPart(hooks.message);
  hooks.message.parts = hooks.message.parts.filter((part) => !(
    part &&
    typeof part === "object" &&
    !Array.isArray(part) &&
    (part.type === "loading" || (part.type === "reasoning" && part.reasoning === "正在生成回复"))
  ));
  if (hadOpenReasoning) {
    finishReasoningParts(hooks.message);
  }
  const last = hooks.message.parts[hooks.message.parts.length - 1];
  if (last && isRecord(last) && last.type === "text") {
    last.text = String(last.text ?? "") + text;
  } else {
    hooks.message.parts.push({ type: "text", text });
  }
}

export function isEmptyAssistantPlaceholder(msg: Message | undefined): boolean {
  if (!msg || msg.role !== "ASSISTANT") return false;
  return !msg.parts.some((part) => {
    if (!isRecord(part)) return false;
    const t = part.type;
    if (t === "tool" || t === "image" || t === "document" || t === "audio" || t === "video") return true;
    if (t === "text") return String(part.text ?? "").trim().length > 0;
    if (t === "reasoning") return String(part.reasoning ?? "").trim().length > 0;
    return false;
  });
}
