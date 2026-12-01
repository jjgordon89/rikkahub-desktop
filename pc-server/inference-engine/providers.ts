// inference-engine/providers.ts — LLM provider streaming implementation and parsing helpers
// Discipline: handles provider HTTP calls, stream parsing, and tool loops; never writes state.json / SQLite / SSE directly.
// Temporary reverse dependency on server.ts: still imports helper functions not yet extracted from server.ts.

import { readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import type { Assistant, JsonValue, Message, Provider, ApiMessage, ClaudeStreamRoundResult, GoogleStreamRoundResult, ToolPart } from "../foundation/types";
import { id, isRecord, reasoningFromParts, safeJsonParse, visibleReasoningFromMessage, visibleTextFromMessage } from "../foundation/utils";
import { MODELS_DEV_CACHE_PATH } from "../foundation/paths";
import { fetchWithTimeout, readWithIdleTimeout } from "../foundation/net";
import { initialApprovalState, toolNeedsApproval } from "../tools/approval";
import { toolArgumentsJson, toolExecutionErrorPayload, toolResultTextForApi } from "../tools/format";
import {
  claudeBlocksFromUiParts,
} from "./message-builder";
import { ensureReasoningPart, finishReasoningParts, normalizeGeneratedImageUrl } from "./parts";
import type { StreamHooksWithSink, ToolCall, ToolResult } from "./events";
import {
  findModel,
  jsonBody,
  textBody,
} from "../model-providers";
import { contextWindowFor } from "../model-providers/model-limits";
import { addLog } from "../api/logs";
import { touchStream } from "../api/sse";
import { MAX_TOOL_STEPS, mergeTokenUsage, runStreamingToolLoop, toolCallContext, STREAM_IDLE_TIMEOUT_MS, type ProviderRoundAdapter, type NormalizedToolCall } from "./tool-loop";
export { mergeTokenUsage } from "./tool-loop";

// P1-5: Tool loop skeleton moved to tool-loop.ts; re-exported here for existing importers.
export { MAX_TOOL_STEPS, toolCallContext };

/** In-stream upstream error (Claude error event / Gemini promptFeedback.blockReason).
 *  Audit 3-1: SSE frame parsing catch blocks must rethrow real upstream errors and only swallow
 *  malformed fragments — use instanceof instead of string prefix matching (prefix matching once
 *  swallowed Anthropic overloaded/rate_limit errors as fragments, saving truncated replies as complete). */
export class UpstreamStreamError extends Error {}

/** Unified message for non-2xx upstream responses (with 404 URL diagnostics). A 404 is almost
 *  always a wrong URL — missing/extra Base URL path segments (commonly missing /v1), typo in
 *  chatCompletionsPath, proxy API changes, or unknown model ID (Anthropic model not_found also
 *  returns 404). Response bodies are often HTML or empty, so include the final request URL.
 *  Other status codes (401/403 auth, 429 rate limit, 400 params) have clear vendor bodies. */
export function upstreamHttpError(providerItem: Provider, url: string, status: number, bodyText: string): Error {
  const body = bodyText.slice(0, 500);
  if (status !== 404) return new Error(`${providerItem.name} ${status}: ${body}`);
  return new Error(
    `${providerItem.name} 404: Endpoint not found. Request URL: ${url}\n` +
      `Check your Base URL (whether a path segment like /v1 is missing or duplicated) and verify the model ID exists.${body ? `\n${body}` : ""}`,
  );
}

// models.dev open-source model catalog cache — used to look up max context window for the chat stats bar
// (numerator = current context = promptTokens, denominator = model contextLimit).
// Source: https://models.dev/api.json, cached in pc-data with 1-day TTL; fetch failures degrade to empty.
// Strategy follows opencode models-dev.ts: disk cache + atomic write (tmp -> rename) + stale fallback on error.
const MODELS_DEV_URL = "https://models.dev/api.json";
const MODELS_DEV_TTL_MS = 24 * 60 * 60 * 1000; // 1 day
// 6-2: Hard total timeout for auxiliary streams (title/translation/suggestions/compaction).
// Outputs can be long (minutes for long-session compaction), so 10 min prevents hung promises.
const AUX_STREAM_TIMEOUT_MS = 600_000;
export let modelsDevCache: Record<string, any> | null = null;
let modelsDevLoading: Promise<void> | null = null;

// Triggered fire-and-forget at startup (see end of file), then served from memory. Logs on failure, never throws.
// When force=true, skips disk TTL and always fetches fresh data (e.g. user-initiated "Fetch models").
export async function loadModelsDev(force = false): Promise<void> {
  // Reuse in-flight load (avoid concurrent fetch) or existing in-memory cache when not forced.
  if (modelsDevLoading) return modelsDevLoading;
  if (!force && modelsDevCache !== null) return Promise.resolve();
  modelsDevLoading = (async () => {
    // 1. Use fresh disk cache when not forced
    if (!force) {
      try {
        const stat = statSync(MODELS_DEV_CACHE_PATH);
        if (Date.now() - stat.mtimeMs < MODELS_DEV_TTL_MS) {
          modelsDevCache = JSON.parse(readFileSync(MODELS_DEV_CACHE_PATH, "utf8"));
          return;
        }
      } catch {
        // Missing or corrupt cache file -> proceed to fetch
      }
    }
    // 2. fetch (10s timeout)
    try {
      const res = await fetch(MODELS_DEV_URL, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      const parsed = JSON.parse(text) as Record<string, any>;
      // 3. Atomic write: tmp -> rename to avoid partial files
      const tmp = `${MODELS_DEV_CACHE_PATH}.${process.pid}.tmp`;
      try {
        writeFileSync(tmp, text);
        renameSync(tmp, MODELS_DEV_CACHE_PATH);
      } catch {
        try { unlinkSync(tmp); } catch { /* best-effort */ }
      }
      modelsDevCache = parsed;
    } catch (err) {
      console.warn(
        "[models-dev] fetch failed, falling back to stale cache or empty:",
        err instanceof Error ? err.message : err,
      );
      try {
        modelsDevCache = JSON.parse(readFileSync(MODELS_DEV_CACHE_PATH, "utf8"));
      } catch {
        modelsDevCache = {};
      }
    } finally {
      modelsDevLoading = null;
    }
  })();
  return modelsDevLoading;
}

// Model limit lookup moved to model-providers/model-limits.ts (endpoint-scoped lookup + output cap
// consistency check). Previously, first-match search by provider type + name was harmless for the
// stats denominator, but caused hard 400s when used for outbound max_tokens (2026-09-09 Zhipu GLM-5.3).
// fillContextLimit stays here as a usage backfill helper relying on findModel/modelsDevCache.

// Populate message.usage.contextLimit from models.dev via msg.modelId. Sets null if cache is unloaded
// or unmatched (frontend degrades to showing numerator only). Skips if already populated.
export function fillContextLimit(msg: Message) {
  if (!msg.usage || typeof msg.usage !== "object") return;
  const usage = msg.usage as Record<string, unknown>;
  if (usage.contextLimit !== undefined) return;
  if (!msg.modelId || !modelsDevCache) {
    usage.contextLimit = null;
    return;
  }
  const found = findModel(msg.modelId);
  if (!found) {
    usage.contextLimit = null;
    return;
  }
  usage.contextLimit = contextWindowFor(modelsDevCache, found.provider, found.model.modelId);
}

export function appendUsageFromRaw(msg: Message | undefined, raw: any) {
  if (!msg) return;
  // Chat Completions usage is in raw.usage; Responses API usage is in raw.response.usage
  // (nested under response in response.completed events).
  const usage = raw?.usage ?? raw?.response?.usage;
  if (!usage || typeof usage !== "object") return;
  // Cache hit field varies by vendor (aligned with Android #1576): OpenAI/DeepSeek nested
  // prompt_tokens_details.cached_tokens → Responses API input_tokens_details →
  // Moonshot top-level cached_tokens -> legacy DeepSeek prompt_cache_hit_tokens.
  msg.usage = mergeTokenUsage(msg.usage, {
    promptTokens: Number(usage.prompt_tokens ?? usage.input_tokens ?? usage.promptTokens ?? 0),
    completionTokens: Number(usage.completion_tokens ?? usage.output_tokens ?? usage.completionTokens ?? 0),
    totalTokens: Number(usage.total_tokens ?? usage.totalTokens ?? 0),
    cachedTokens: Number(
      usage.prompt_tokens_details?.cached_tokens
        ?? usage.input_tokens_details?.cached_tokens
        ?? usage.cached_tokens
        ?? usage.prompt_cache_hit_tokens
        ?? usage.cachedTokens
        ?? 0,
    ),
  });
  fillContextLimit(msg);
}

export async function fetchText(
  url: string,
  headers: Record<string, string>,
  body: JsonValue | object,
  providerItem: Provider,
  pick: (raw: any) => string | undefined,
  signal?: AbortSignal,
) {
  const started = Date.now();
  const response = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal });
  const rawText = await response.text();
  let raw: any = {};
  try {
    raw = rawText ? JSON.parse(rawText) : {};
  } catch {
    raw = { text: rawText };
  }
  addLog({
    providerId: providerItem.id,
    providerName: providerItem.name,
    url,
    ok: response.ok,
    status: response.status,
    kind: "provider:chat",
    durationMs: Date.now() - started,
    method: "POST",
    requestHeaders: headers,
    responseHeaders: Object.fromEntries(response.headers.entries()),
    requestBody: jsonBody(body),
    responseBody: textBody(rawText),
    error: response.ok ? undefined : textBody(rawText),
  });
  if (!response.ok) throw upstreamHttpError(providerItem, url, response.status, rawText);
  return pick(raw)?.trim() || "(empty response)";
}

export function claudeTextFromContent(content: any[]) {
  return content
    .map((item) => {
      if (!isRecord(item)) return "";
      if (typeof item.text === "string") return item.text;
      if (typeof item.thinking === "string") return "";
      return "";
    })
    .join("")
    .trim();
}

// Claude usage merge: aligned with Android ClaudeProvider.parseTokenUsage + Usage.merge.
//
// Two pitfalls:
// 1) Claude usage.input_tokens only counts cache-miss tokens; true input tokens must also include
//    cache_read_input_tokens + cache_creation_input_tokens. In multi-turn chats where history mostly
//    hits cache, input_tokens can be single digits (e.g. input=17 / cache_read=754 -> real prompt 771).
// 2) message_delta only carries output_tokens (no input_tokens / cache_*); overwriting directly would
//    zero out promptTokens from message_start. Per Android merge: adopt new value only if > 0, else keep previous.
export function mergeClaudeUsage(
  u: any,
  prev: Message["usage"] | undefined,
): Message["usage"] | undefined {
  if (!u || typeof u !== "object") return prev;
  const inputTokens = Number(u.input_tokens ?? 0);
  const cacheRead = Number(u.cache_read_input_tokens ?? 0);
  const cacheCreation = Number(u.cache_creation_input_tokens ?? 0);
  const promptTokens = inputTokens + cacheRead + cacheCreation;
  const completionTokens = Number(u.output_tokens ?? 0);
  const mergedPrompt = promptTokens > 0 ? promptTokens : ((prev as any)?.promptTokens ?? 0);
  const mergedCompletion =
    completionTokens > 0 ? completionTokens : ((prev as any)?.completionTokens ?? 0);
  return {
    promptTokens: mergedPrompt,
    completionTokens: mergedCompletion,
    totalTokens: mergedPrompt + mergedCompletion,
    cachedTokens: cacheRead > 0 ? cacheRead : ((prev as any)?.cachedTokens ?? 0),
  };
}

export async function readClaudeStreamingRound(
  response: Response,
  hooks: StreamHooksWithSink,
  assistant: Assistant,
  signal?: AbortSignal,
): Promise<ClaudeStreamRoundResult> {
  const reader = response.body?.getReader();
  if (!reader) {
    return { blocks: [], textOut: "", thinkingOut: "", stopReason: null, usage: undefined, raw: "" };
  }
  const decoder = new TextDecoder();
  let buffer = "";
  let raw = "";
  // Index-keyed accumulators for the active content blocks. Claude emits content_block_start
  // with an index, then deltas with the same index, then content_block_stop. We mirror that
  // structure here so concurrent text + thinking + tool_use blocks all reconstruct correctly.
  const blocks = new Map<number, Record<string, any>>();
  let textOut = "";
  let thinkingOut = "";
  let stopReason: string | null = null;
  let usage: Message["usage"] | undefined;
  const setUsage = (u: any) => {
    usage = mergeClaudeUsage(u, usage);
  };
  const handleEvent = (eventName: string, dataJson: any) => {
    if (!dataJson || typeof dataJson !== "object") return;
    if (eventName === "message_start") {
      const u = dataJson.message?.usage;
      // Anthropic semantics: message_start.usage.output_tokens is an initial count (often 1); final
      // value comes from message_delta. Compatible endpoints like Kimi coding omit usage in message_delta;
      // trusting the initial value leaves completionTokens=1, blocking ensureUsage estimation and showing ~0 TPS.
      // Absorb only input-side fields in message_start; leave output-side to message_delta.
      if (u) setUsage({ ...u, output_tokens: 0 });
      return;
    }
    if (eventName === "message_delta") {
      if (dataJson.delta?.stop_reason) stopReason = String(dataJson.delta.stop_reason);
      if (dataJson.usage) setUsage(dataJson.usage);
      return;
    }
    if (eventName === "message_stop") return;
    if (eventName === "error") {
      const errMessage = dataJson.error?.message ?? "Claude stream error";
      throw new UpstreamStreamError(String(errMessage));
    }
    const index = typeof dataJson.index === "number" ? dataJson.index : -1;
    if (eventName === "content_block_start") {
      const block = dataJson.content_block ?? {};
      blocks.set(index, { ...block, _inputBuffer: "" });
      const type = String(block.type ?? "");
      if (type === "tool_use") {
        // Insert/refresh a Tool part immediately so the user sees the tool card appear right
        // when Claude announces the call, even before the input_json_delta arrives.
        if (hooks.message) {
          finishReasoningParts(hooks.message);
          hooks.sink?.({
            kind: "tool_call_created",
            toolCallId: String(block.id ?? ""),
            toolName: String(block.name ?? ""),
            input: "",
            approvalState: initialApprovalState(String(block.name ?? ""), assistant, hooks.conversation),
          });
          touchStream(hooks);
        }
      } else if (type === "text" && block.text) {
        textOut += block.text;
        hooks.sink?.({ kind: "text_delta", text: String(block.text) });
      } else if (type === "thinking" && block.thinking) {
        thinkingOut += block.thinking;
        hooks.sink?.({ kind: "reasoning_delta", text: String(block.thinking) });
      }
      return;
    }
    if (eventName === "content_block_delta") {
      const delta = dataJson.delta ?? {};
      const dtype = String(delta.type ?? "");
      const block = blocks.get(index) ?? {};
      if (dtype === "text_delta" && typeof delta.text === "string") {
        textOut += delta.text;
        hooks.sink?.({ kind: "text_delta", text: delta.text });
      } else if (dtype === "thinking_delta" && typeof delta.thinking === "string") {
        thinkingOut += delta.thinking;
        hooks.sink?.({ kind: "reasoning_delta", text: delta.thinking });
      } else if (dtype === "signature_delta" && typeof delta.signature === "string") {
        block.signature = String(block.signature ?? "") + delta.signature;
        blocks.set(index, block);
      } else if (dtype === "input_json_delta" && typeof delta.partial_json === "string") {
        block._inputBuffer = String(block._inputBuffer ?? "") + delta.partial_json;
        blocks.set(index, block);
        // Stream the partial input into the tool part so users see argument JSON taking shape.
        if (hooks.message && block.type === "tool_use") {
          const targetId = String(block.id ?? "");
          if (targetId) {
            if (hooks.sink) {
              hooks.sink({ kind: "tool_input_delta", toolCallId: targetId, input: block._inputBuffer });
            } else {
              hooks.message.parts = hooks.message.parts.map((part) => {
                if (!isRecord(part) || part.type !== "tool" || part.toolCallId !== targetId) return part;
                return { ...part, input: block._inputBuffer };
              });
            }
            touchStream(hooks);
          }
        }
      }
      return;
    }
    if (eventName === "content_block_stop") {
      const block = blocks.get(index);
      if (!block) return;
      if (block.type === "tool_use" && block._inputBuffer) {
        // Finalize tool input as parsed object.
        try {
          block.input = JSON.parse(block._inputBuffer);
        } catch {
          block.input = block._inputBuffer;
        }
      }
      delete block._inputBuffer;
      blocks.set(index, block);
      return;
    }
  };
  for (;;) {
    if (signal?.aborted) throw new DOMException("Generation stopped", "AbortError");
    // R3-1: Idle watchdog (previously OpenAI-only) to prevent reader.read() from hanging forever.
    const { done, value } = await readWithIdleTimeout(() => reader.read(), STREAM_IDLE_TIMEOUT_MS);
    if (done) break;
    const chunk = decoder.decode(value, { stream: true });
    raw += chunk;
    buffer += chunk;
    // SSE frames are separated by a blank line. Inside a frame, lines starting with `event:`
    // set the event type and `data:` lines contribute payload (concatenated). Anthropic
    // always uses single-line data, but we handle the general case.
    const frames = buffer.split(/\r?\n\r?\n/);
    buffer = frames.pop() ?? "";
    for (const frame of frames) {
      let eventName = "message";
      const dataLines: string[] = [];
      for (const line of frame.split(/\r?\n/)) {
        if (line.startsWith("event:")) eventName = line.slice(6).trim() || "message";
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
      }
      const data = dataLines.join("\n");
      if (!data || data === "[DONE]") continue;
      try {
        handleEvent(eventName, JSON.parse(data));
      } catch (err) {
        if (err instanceof UpstreamStreamError) throw err;
        // Ignore malformed fragments — Anthropic occasionally pings.
      }
    }
  }
  // Drain the trailing partial frame if any.
  if (buffer.trim()) {
    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of buffer.split(/\r?\n/)) {
      if (line.startsWith("event:")) eventName = line.slice(6).trim() || "message";
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    const data = dataLines.join("\n");
    if (data && data !== "[DONE]") {
      try {
        handleEvent(eventName, JSON.parse(data));
      } catch (err) {
        if (err instanceof UpstreamStreamError) throw err;
        // ignore malformed trailing fragment
      }
    }
  }
  const orderedBlocks = [...blocks.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, block]) => block);
  return { blocks: orderedBlocks, textOut, thinkingOut, stopReason, usage, raw };
}

// Topic 9: Claude non-streaming single round (used when streaming is disabled on the assistant).
// Response is a complete messages object with content blocks isomorphic to streamed blocks
// (text/thinking/tool_use); emits events in one pass and creates tool cards just like the stream reader.
export async function readClaudeJsonRound(
  response: Response,
  hooks: StreamHooksWithSink,
  assistant: Assistant,
): Promise<ClaudeStreamRoundResult> {
  const rawText = await response.text();
  let raw: any = {};
  try {
    raw = rawText ? JSON.parse(rawText) : {};
  } catch {
    throw new Error(`Claude non-streaming response is not valid JSON: ${rawText.slice(0, 200)}`);
  }
  const blocks: Array<Record<string, any>> = Array.isArray(raw.content) ? raw.content.filter(isRecord) : [];
  let textOut = "";
  let thinkingOut = "";
  for (const block of blocks) {
    const type = String(block.type ?? "");
    if (type === "thinking" && typeof block.thinking === "string" && block.thinking) {
      thinkingOut += block.thinking;
      hooks.sink?.({ kind: "reasoning_delta", text: block.thinking });
    } else if (type === "text" && typeof block.text === "string" && block.text) {
      textOut += block.text;
      hooks.sink?.({ kind: "text_delta", text: block.text });
    } else if (type === "tool_use" && hooks.message) {
      const name = String(block.name ?? "");
      const inputJson = JSON.stringify(isRecord(block.input) ? block.input : {});
      finishReasoningParts(hooks.message);
      hooks.sink?.({
        kind: "tool_call_created",
        toolCallId: String(block.id ?? id()),
        toolName: name,
        input: inputJson,
        approvalState: initialApprovalState(name, assistant, hooks.conversation, inputJson),
      });
      touchStream(hooks);
    }
  }
  return {
    blocks,
    textOut,
    thinkingOut,
    stopReason: typeof raw.stop_reason === "string" ? raw.stop_reason : null,
    usage: mergeClaudeUsage(raw.usage, undefined),
    raw: rawText,
  };
}

export async function streamClaudeChatWithTools(
  url: string,
  headers: Record<string, string>,
  body: Record<string, any>,
  providerItem: Provider,
  assistant: Assistant,
  signal: AbortSignal | undefined,
  hooks: StreamHooksWithSink,
) {
  // P1-5: Loop skeleton unified in runStreamingToolLoop; this function only keeps the Claude Round Adapter.
  let messages = Array.isArray(body.messages) ? [...body.messages] : [];
  const initialBody: Record<string, unknown> = { ...body, messages, stream: true };

  const adapter: ProviderRoundAdapter = {
    providerItem,
    logUrl: url,
    logHeaders: headers,
    fetchRound: (requestBody, _round, sig, nonStream) => fetch(url, {
      method: "POST",
      headers: nonStream ? headers : { ...headers, Accept: "text/event-stream" },
      body: JSON.stringify(requestBody),
      signal: sig,
      // Note: No need to pass Bun timeout here. The net.ts fetch interceptor injects timeout:0 for all
      // globalThis.fetch calls (disabling Bun's 300s socket idle timer); headerTimeoutMs governs timing.
    }),
    // R3-1: Unified 600s header timeout for both streaming and non-streaming (non-streaming headers
    // wait for full generation, which often exceeds 5 min on long-thinking models).
    headerTimeoutMs: () => 600_000,
    makeNonStreamBody: (requestBody) => ({ ...requestBody, stream: false }),
    async readRound(response, sig, nonStream) {
      const round = nonStream
        ? await readClaudeJsonRound(response, hooks, assistant)
        : await readClaudeStreamingRound(response, hooks, assistant, sig);
      const toolCalls: NormalizedToolCall[] = round.blocks
        .filter((block) => block.type === "tool_use")
        .map((toolUse) => {
          const toolInput = isRecord(toolUse.input)
            ? toolUse.input
            : (typeof toolUse.input === "string" && toolUse.input ? safeJsonParse(toolUse.input) : {});
          return {
            id: String(toolUse.id ?? id()),
            name: String(toolUse.name ?? ""),
            arguments: JSON.stringify(toolInput ?? {}),
          };
        });
      return { text: round.textOut, usage: round.usage, toolCalls, replay: round };
    },
    encodeNextTurn(result, toolResults) {
      const round = result.replay as ClaudeStreamRoundResult;
      const toolResultBlocks = toolResults.map(({ call, output }) => ({
        type: "tool_result",
        tool_use_id: call.id,
        content: claudeBlocksFromUiParts(output) as unknown as JsonValue,
      }));
      // Anthropic requires us to echo the assistant's content blocks verbatim (including the
      // tool_use entries) before sending the tool_result user turn. Strip our internal markers
      // and pass the rest through.
      const assistantBlocksForReplay = round.blocks
        .filter((block) => block && (block.type === "text" || block.type === "thinking" || block.type === "tool_use"))
        .map((block) => {
          if (block.type === "tool_use") {
            return { type: "tool_use", id: block.id, name: block.name, input: block.input ?? {} };
          }
          if (block.type === "thinking") {
            return block.signature
              ? { type: "thinking", thinking: block.thinking ?? "", signature: block.signature }
              : { type: "thinking", thinking: block.thinking ?? "" };
          }
          return { type: "text", text: block.text ?? "" };
        });
      // On final-round steer continuation (no tool results), replay only the assistant turn: Anthropic
      // rejects empty-content user turns, and steering text is added as its own user turn by appendSteeringUserTurns.
      messages = [
        ...messages,
        { role: "assistant", content: assistantBlocksForReplay },
        ...(toolResultBlocks.length > 0 ? [{ role: "user", content: toolResultBlocks }] : []),
      ];
      return { ...body, messages, stream: true };
    },
    logResponseBody(result) {
      return textBody((result.replay as ClaudeStreamRoundResult).raw);
    },
    joinTextWithNewline: true,
    toolCardsCreatedInStream: true,
    finishReasoningOnFinal: true,
    exhaustedError: "Too many consecutive Claude tool calls without final assistant content",
    // Steering injection: Claude requires strict role alternation, and encodeNextTurn already ended with
    // {role:"user", content:[tool_result...]}. Append steering text to that user turn's content
    // (tool_result blocks first, text block last) rather than starting a new user turn (which triggers 400).
    // Multiple steering messages are joined by blank lines. Fallback: append a new user turn if the last
    // message is unexpectedly not a user turn.
    appendSteeringUserTurns: (requestBody, texts) => {
      const messagesArr = [...(Array.isArray(requestBody.messages) ? requestBody.messages : [])];
      const last = messagesArr[messagesArr.length - 1] as { role?: string; content?: unknown } | undefined;
      if (last && last.role === "user" && Array.isArray(last.content)) {
        messagesArr[messagesArr.length - 1] = {
          ...last,
          content: [...last.content, { type: "text", text: texts.join("\n\n") }],
        };
      } else {
        messagesArr.push({ role: "user", content: [{ type: "text", text: texts.join("\n\n") }] });
      }
      return { ...requestBody, messages: messagesArr, stream: true };
    },
  };
  return runStreamingToolLoop(adapter, initialBody, assistant, signal, hooks);
}

export async function fetchClaudeTextWithTools(
  url: string,
  headers: Record<string, string>,
  body: Record<string, any>,
  providerItem: Provider,
  assistant: Assistant,
  signal?: AbortSignal,
  hooks?: StreamHooksWithSink,
) {
  let messages = Array.isArray(body.messages) ? [...body.messages] : [];
  let currentBody = { ...body, messages, stream: false };
  let allContent = "";

  for (let round = 0; round < MAX_TOOL_STEPS; round += 1) {
    // R3-4: Non-streaming path also checks for abort at the start of each round.
    if (signal?.aborted) throw new DOMException("Generation stopped", "AbortError");
    const started = Date.now();
    const response = await fetch(url, { method: "POST", headers, body: JSON.stringify(currentBody), signal });
    const rawText = await response.text();
    let raw: any = {};
    try {
      raw = rawText ? JSON.parse(rawText) : {};
    } catch {
      raw = { text: rawText };
    }
    addLog({
      providerId: providerItem.id,
      providerName: providerItem.name,
      url,
      ok: response.ok,
      status: response.status,
      kind: round === 0 ? "provider:chat" : "provider:chat:tool_result",
      durationMs: Date.now() - started,
      method: "POST",
      requestHeaders: headers,
      responseHeaders: Object.fromEntries(response.headers.entries()),
      requestBody: jsonBody(currentBody),
      responseBody: textBody(rawText),
      error: response.ok ? undefined : textBody(rawText),
    });
    if (!response.ok) throw upstreamHttpError(providerItem, url, response.status, rawText);

    const content: JsonValue[] = Array.isArray(raw.content) ? raw.content : [];
    const text = claudeTextFromContent(content);
    if (text) {
      allContent += `${allContent ? "\n" : ""}${text}`;
      hooks?.sink?.({ kind: "text_delta", text });
    }
    const toolUses = content.filter((item: JsonValue): item is Record<string, JsonValue> => isRecord(item) && item.type === "tool_use");
    if (toolUses.length === 0) return allContent.trim() || "(empty response)";

    const toolResultBlocks = [];
    const dispatchCtx = toolCallContext(hooks);
    // Same rationale as the stream path: bail out of the turn if any tool needs approval so
    // we don't end up sending an unanswered tool_use to Anthropic on the next turn.
    const hasPendingInBatch = toolUses.some((toolUse) =>
      toolNeedsApproval(String(toolUse.name ?? ""), assistant, hooks?.conversation, JSON.stringify(isRecord(toolUse.input) ? toolUse.input : {})),
    );
    for (const toolUse of toolUses) {
      // R3-4: Do not execute remaining tools after abort.
      if (signal?.aborted) throw new DOMException("Generation stopped", "AbortError");
      const toolCall = {
        id: String(toolUse.id ?? id()),
        type: "function",
        function: {
          name: String(toolUse.name ?? ""),
          arguments: JSON.stringify(isRecord(toolUse.input) ? toolUse.input : {}),
        },
      };
      const toolPart: ToolPart = {
        type: "tool",
        toolCallId: toolCall.id,
        toolName: toolCall.function.name,
        input: toolCall.function.arguments,
        output: [],
        approvalState: initialApprovalState(toolCall.function.name, assistant, hooks?.conversation, toolCall.function.arguments),
      };
      if (hooks?.message) {
        finishReasoningParts(hooks.message);
        hooks.sink?.({
          kind: "tool_call_created",
          toolCallId: String(toolPart.toolCallId),
          toolName: String(toolPart.toolName),
          input: String(toolPart.input),
          approvalState: toolPart.approvalState,
        });
        touchStream(hooks);
      }
      if (hasPendingInBatch) {
        // Tool card is in pending state; skip execution and let the rest of the batch land
        // as pending cards too (so the UI shows the full set of decisions to approve/deny).
        continue;
      }
      let toolResult: ToolResult;
      try {
        toolResult = await dispatchCtx!.executeTool!(toolCall as ToolCall, dispatchCtx);
      } catch (err) {
        toolResult = { output: [toolExecutionErrorPayload(err)] };
      }
      const outputParts = toolResult.output;
      if (hooks?.sink) {
        hooks.sink({ kind: "tool_result", toolCallId: toolCall.id, output: outputParts });
      } else {
        toolPart.output = outputParts;
        touchStream(hooks);
      }
      toolResultBlocks.push({
        type: "tool_result",
        tool_use_id: toolCall.id,
        content: claudeBlocksFromUiParts(outputParts),
      });
    }
    if (hasPendingInBatch) {
      return allContent.trim() || "";
    }

    messages = [
      ...messages,
      { role: "assistant", content },
      { role: "user", content: toolResultBlocks },
    ];
    currentBody = { ...body, messages, stream: false };
  }

  throw new Error("Too many consecutive Claude tool calls without final assistant content");
}

export function googleUsageFromMeta(meta: any): Message["usage"] | undefined {
  if (!meta || typeof meta !== "object") return undefined;
  const promptTokens = Number(meta.promptTokenCount ?? 0);
  const thoughtTokens = Number(meta.thoughtsTokenCount ?? 0);
  const candidatesTokens = Number(meta.candidatesTokenCount ?? 0);
  return {
    promptTokens,
    completionTokens: candidatesTokens + thoughtTokens,
    totalTokens: Number(meta.totalTokenCount ?? 0),
    cachedTokens: Number(meta.cachedContentTokenCount ?? 0),
  };
}

// Parse a single generateContent-shaped response into round result + live events. Shared by
// streaming (per SSE chunk) and non-streaming (full payload) to avoid part-walk drift.
function applyGoogleRoundChunk(
  raw: any,
  result: GoogleStreamRoundResult,
  hooks: StreamHooksWithSink,
  assistant: Assistant,
) {
  if (!raw || typeof raw !== "object") return;
  const blockReason = raw.promptFeedback?.blockReason;
  if (blockReason) throw new UpstreamStreamError(`Gemini blocked: ${blockReason}`);
  const meta = raw.usageMetadata;
  // P1-3: Merge instead of overwrite — Google's final stream chunk usageMetadata may omit
  // cachedContentTokenCount, and overwriting would zero out hits reported in earlier chunks.
  if (meta) result.usage = mergeTokenUsage(result.usage ?? null, googleUsageFromMeta(meta) ?? null) ?? undefined;
  const candidate = raw.candidates?.[0];
  const parts = candidate?.content?.parts;
  if (!Array.isArray(parts)) return;
  for (const part of parts) {
    if (!isRecord(part)) continue;
    if (typeof part.text === "string" && part.text) {
      if (part.thought === true) {
        result.thinkingOut += part.text;
        hooks.sink?.({ kind: "reasoning_delta", text: part.text });
      } else {
        result.textOut += part.text;
        result.modelParts.push({ text: part.text });
        hooks.sink?.({ kind: "text_delta", text: part.text });
      }
    } else if (isRecord(part.inlineData)) {
      const mime = String((part.inlineData as any).mimeType ?? "image/png");
      const data = String((part.inlineData as any).data ?? "");
      if (part.thought === true) {
        // Ignore draft images inside thinking parts, aligned with Android parseMessagePart.
        continue;
      }
      if (data && mime.startsWith("image/")) {
        hooks.sink?.({ kind: "image_delta", url: `data:${mime};base64,${data}` });
      }
    } else if (isRecord(part.functionCall)) {
      const fc = part.functionCall as any;
      const name = String(fc.name ?? "");
      if (!name) continue;
      const args = isRecord(fc.args) ? (fc.args as Record<string, JsonValue>) : {};
      const thoughtSignature = part.thoughtSignature != null ? String(part.thoughtSignature) : undefined;
      const callId = id();
      result.functionCalls.push({ id: callId, name, args, thoughtSignature });
      result.modelParts.push({
        functionCall: { name, args },
        ...(thoughtSignature ? { thoughtSignature } : {}),
      });
      if (hooks.message) {
        finishReasoningParts(hooks.message);
        hooks.sink?.({
          kind: "tool_call_created",
          toolCallId: callId,
          toolName: name,
          input: JSON.stringify(args),
          // Gemini function calls arrive complete; create card directly with full arguments and final approval state
          approvalState: initialApprovalState(name, assistant, hooks.conversation, JSON.stringify(args)),
        });
        touchStream(hooks);
      }
    }
  }
}

// Topic 9: Gemini non-streaming single round (generateContent), used when streaming is disabled.
// Response is a complete generateContent object; reuse shared parser to emit events in one pass.
export async function readGoogleJsonRound(
  response: Response,
  hooks: StreamHooksWithSink,
  assistant: Assistant,
): Promise<GoogleStreamRoundResult> {
  const rawText = await response.text();
  const result: GoogleStreamRoundResult = {
    textOut: "",
    thinkingOut: "",
    functionCalls: [],
    modelParts: [],
    usage: undefined,
    raw: rawText,
  };
  let raw: any = {};
  try {
    raw = rawText ? JSON.parse(rawText) : {};
  } catch {
    throw new Error(`Gemini non-streaming response is not valid JSON: ${rawText.slice(0, 200)}`);
  }
  applyGoogleRoundChunk(raw, result, hooks, assistant);
  return result;
}

export async function readGoogleStreamingRound(
  response: Response,
  hooks: StreamHooksWithSink,
  assistant: Assistant,
  signal?: AbortSignal,
): Promise<GoogleStreamRoundResult> {
  const reader = response.body?.getReader();
  const result: GoogleStreamRoundResult = {
    textOut: "",
    thinkingOut: "",
    functionCalls: [],
    modelParts: [],
    usage: undefined,
    raw: "",
  };
  if (!reader) return result;
  const decoder = new TextDecoder();
  let buffer = "";

  const handleChunk = (raw: any) => applyGoogleRoundChunk(raw, result, hooks, assistant);

  for (;;) {
    if (signal?.aborted) throw new DOMException("Generation stopped", "AbortError");
    // R3-1: Idle watchdog (previously OpenAI-only) to prevent reader.read() from hanging forever.
    const { done, value } = await readWithIdleTimeout(() => reader.read(), STREAM_IDLE_TIMEOUT_MS);
    if (done) break;
    const chunk = decoder.decode(value, { stream: true });
    result.raw += chunk;
    buffer += chunk;
    const frames = buffer.split(/\r?\n\r?\n/);
    buffer = frames.pop() ?? "";
    for (const frame of frames) {
      for (const payload of parseSseChunks(frame)) {
        if (!payload || payload === "[DONE]") continue;
        try {
          handleChunk(JSON.parse(payload));
        } catch (err) {
          if (err instanceof UpstreamStreamError) throw err;
          // Ignore occasional non-JSON lines from Gemini
        }
      }
    }
  }
  if (buffer.trim()) {
    for (const payload of parseSseChunks(buffer)) {
      if (!payload || payload === "[DONE]") continue;
      try {
        handleChunk(JSON.parse(payload));
      } catch (err) {
        if (err instanceof UpstreamStreamError) throw err;
        // ignore malformed trailing fragment
      }
    }
  }
  return result;
}

// Drives Gemini streaming tool loop, mirroring Android GenerationHandler step loop + GoogleProvider.streamText:
// executes tools on functionCall, appends functionResponse as a user message, and repeats until no
// more tool calls are requested. Auxiliary calls without hooks do not enter here.
export async function streamGoogleChatWithTools(
  baseUrl: string,
  headers: Record<string, string>,
  modelId: string,
  body: Record<string, any>,
  providerItem: Provider,
  assistant: Assistant,
  signal: AbortSignal | undefined,
  hooks: StreamHooksWithSink,
) {
  // P1-5: Loop skeleton unified in runStreamingToolLoop; this function only keeps the Google Round Adapter.
  // issue10: Auth moved to x-goog-api-key header (set by caller); URL no longer carries ?key=.
  const streamUrl = `${baseUrl.replace(/\/+$/, "")}/models/${modelId}:streamGenerateContent?alt=sse`;
  // Topic 9: Use generateContent when streaming is disabled; Gemini differs by URL rather than body,
  // so makeNonStreamBody is identity and fetchRound switches the endpoint based on nonStream.
  const jsonUrl = `${baseUrl.replace(/\/+$/, "")}/models/${modelId}:generateContent`;
  let contents = Array.isArray(body.contents) ? [...body.contents] : [];
  const initialBody: Record<string, unknown> = { ...body, contents };

  const adapter: ProviderRoundAdapter = {
    providerItem,
    logUrl: streamUrl,
    logHeaders: headers,
    fetchRound: (requestBody, _round, sig, nonStream) => fetch(nonStream ? jsonUrl : streamUrl, {
      method: "POST",
      headers: nonStream ? headers : { ...headers, Accept: "text/event-stream" },
      body: JSON.stringify(requestBody),
      signal: sig,
      // Bun timeout:0 is injected by the net.ts fetch interceptor (see Claude adapter comment).
    }),
    // R3-1: Unified 600s header timeout for streaming and non-streaming (see Claude/OpenAI adapter comments).
    headerTimeoutMs: () => 600_000,
    makeNonStreamBody: (requestBody) => requestBody,
    async readRound(response, sig, nonStream) {
      const round = nonStream
        ? await readGoogleJsonRound(response, hooks, assistant)
        : await readGoogleStreamingRound(response, hooks, assistant, sig);
      const toolCalls: NormalizedToolCall[] = round.functionCalls.map((fc) => ({
        id: fc.id,
        name: fc.name,
        arguments: JSON.stringify(fc.args ?? {}),
      }));
      return { text: round.textOut, usage: round.usage, toolCalls, replay: round };
    },
    encodeNextTurn(result, toolResults) {
      const round = result.replay as GoogleStreamRoundResult;
      // Project result text via toolResultTextForApi (unified with OpenAI/Claude):
      // 1) Empty output gets a deterministic placeholder so model behavior stays consistent across providers;
      // 2) Outputs without text parts (e.g. image-only) fall back to openAiToolOutput serialization.
      const responseParts = toolResults.map(({ call, output }) => ({
        functionResponse: { name: call.name, response: { result: toolResultTextForApi({ output }) } },
      }));
      // Gemini requires replaying the model turn parts (including functionCall) verbatim, then appending
      // the user functionResponse. On final-round steer continuation (no tool results), replay only the
      // model turn since empty user parts are rejected; appendSteeringUserTurns adds the user turn.
      contents = [
        ...contents,
        { role: "model", parts: round.modelParts.length ? round.modelParts : [{ text: round.textOut }] },
        ...(responseParts.length > 0 ? [{ role: "user", parts: responseParts }] : []),
      ];
      return { ...body, contents };
    },
    logResponseBody(result) {
      return textBody((result.replay as GoogleStreamRoundResult).raw);
    },
    joinTextWithNewline: true,
    toolCardsCreatedInStream: true,
    finishReasoningOnFinal: true,
    exhaustedError: "Too many consecutive Gemini tool calls without final assistant content",
    // Steering injection: Gemini has no strict alternation constraint, so append steering text to the
    // previous user turn's parts (alongside functionResponse) to match Claude semantics: mid-task user
    // interjection rather than a separate turn. Multiple steering messages are joined by blank lines.
    appendSteeringUserTurns: (requestBody, texts) => {
      const contentsArr = [...(Array.isArray(requestBody.contents) ? requestBody.contents : [])] as Array<{ role?: string; parts?: unknown[] }>;
      const last = contentsArr[contentsArr.length - 1];
      const textPart = { text: texts.join("\n\n") };
      if (last && last.role === "user" && Array.isArray(last.parts)) {
        contentsArr[contentsArr.length - 1] = { ...last, parts: [...last.parts, textPart] };
      } else {
        contentsArr.push({ role: "user", parts: [textPart] });
      }
      return { ...requestBody, contents: contentsArr };
    },
  };
  return runStreamingToolLoop(adapter, initialBody, assistant, signal, hooks);
}

// functionResponse result text: join tool output text parts into plain text, aligned with Android
// toFunctionResponsePart.
export async function fetchOpenAiText(
  url: string,
  headers: Record<string, string>,
  body: Record<string, any>,
  providerItem: Provider,
  assistant: Assistant,
  signal?: AbortSignal,
  hooks?: StreamHooksWithSink,
) {
  let messages = Array.isArray(body.messages) ? [...body.messages] : [];
  let currentBody = { ...body, messages, stream: false };
  let allContent = "";
  for (let round = 0; round < MAX_TOOL_STEPS; round += 1) {
    // R3-4: Non-streaming path also checks for abort at the start of each round.
    if (signal?.aborted) throw new DOMException("Generation stopped", "AbortError");
    const started = Date.now();
    const response = await fetch(url, { method: "POST", headers, body: JSON.stringify(currentBody), signal });
    const rawText = await response.text();
    let raw: any = {};
    try {
      raw = rawText ? JSON.parse(rawText) : {};
    } catch {
      raw = { text: rawText };
    }
    addLog({
      providerId: providerItem.id,
      providerName: providerItem.name,
      url,
      ok: response.ok,
      status: response.status,
      kind: round === 0 ? "provider:chat" : "provider:chat:tool_result",
      durationMs: Date.now() - started,
      method: "POST",
      requestHeaders: headers,
      responseHeaders: Object.fromEntries(response.headers.entries()),
      requestBody: jsonBody(currentBody),
      responseBody: textBody(rawText),
      error: response.ok ? undefined : textBody(rawText),
    });
    if (!response.ok) throw upstreamHttpError(providerItem, url, response.status, rawText);

    const assistantMessage = raw.choices?.[0]?.message ?? {};
    const content = completionMessageText(raw);
    if (content) {
      allContent += content;
      hooks?.sink?.({ kind: "text_delta", text: content });
    }
    const toolCalls = Array.isArray(assistantMessage.tool_calls) ? assistantMessage.tool_calls : [];
    if (toolCalls.length === 0) return allContent.trim() || "(empty response)";

    const toolMessages = [];
    const hasPendingInBatch = toolCalls.some((toolCall: any) =>
      toolNeedsApproval(String(toolCall?.function?.name ?? ""), assistant, hooks?.conversation, toolArgumentsJson(toolCall?.function?.arguments)),
    );
    const dispatchCtx = toolCallContext(hooks);
    for (const toolCall of toolCalls) {
      // R3-4: Do not execute remaining tools after abort.
      if (signal?.aborted) throw new DOMException("Generation stopped", "AbortError");
      // Normalize arguments via toolArgumentsJson ("" -> "{}"): non-compliant upstreams may return "";
      // nullish coalescing misses it, and empty arguments cause 400 on strict endpoints in the next round.
      const toolArguments = toolArgumentsJson(toolCall.function?.arguments);
      const toolPart: ToolPart = {
        type: "tool",
        toolCallId: String(toolCall.id ?? id()),
        toolName: String(toolCall.function?.name ?? ""),
        input: toolArguments,
        output: [],
        approvalState: initialApprovalState(String(toolCall.function?.name ?? ""), assistant, hooks?.conversation, toolArguments),
      };
      if (hooks?.message) {
        finishReasoningParts(hooks.message);
        hooks.sink?.({
          kind: "tool_call_created",
          toolCallId: String(toolPart.toolCallId),
          toolName: String(toolPart.toolName),
          input: String(toolPart.input),
          approvalState: toolPart.approvalState,
        });
        touchStream(hooks);
      }
      if (hasPendingInBatch) {
        continue;
      }
      let toolResult: ToolResult;
      try {
        toolResult = await dispatchCtx!.executeTool!(toolCall as ToolCall, dispatchCtx);
      } catch (err) {
        toolResult = { output: [toolExecutionErrorPayload(err)] };
      }
      const outputParts = toolResult.output;
      // Always record output on local toolPart: the sink branch updates the message card, but the result
      // projection below reads this local object — omitting it would fall back to the interrupted placeholder.
      toolPart.output = outputParts;
      if (hooks?.sink) {
        hooks.sink({ kind: "tool_result", toolCallId: String((toolPart as Record<string, JsonValue>).toolCallId), output: outputParts });
      } else {
        touchStream(hooks);
      }
      toolMessages.push({
        role: "tool",
        tool_call_id: (toolPart as Record<string, JsonValue>).toolCallId,
        content: toolResultTextForApi(toolPart),
      });
    }
    if (hasPendingInBatch) {
      return allContent.trim() || "";
    }
    messages = [
      ...messages,
      compactAssistantToolMessage(
        content,
        toolCalls,
        String(assistantMessage.reasoning_content ?? assistantMessage.reasoning ?? ""),
      ),
      ...toolMessages,
    ];
    currentBody = { ...body, messages, stream: false };
  }
  throw new Error("Too many consecutive tool calls without final assistant content");
}

export function responseMessageText(raw: any): string {
  const chunks: string[] = [];
  const walk = (value: any) => {
    if (value == null) return;
    if (typeof value === "string") {
      chunks.push(value);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (typeof value !== "object") return;
    const type = String(value.type ?? "");
    if (
      typeof value.text === "string" &&
      (!type || type === "text" || type === "output_text" || type === "message")
    ) {
      chunks.push(value.text);
    }
    if (type === "image_generation_call" && typeof value.result === "string") {
      chunks.push(`\n\n![generated image](${normalizeGeneratedImageUrl(value.result)})\n\n`);
    }
    if (typeof value.content === "string") chunks.push(value.content);
    if (value.content) walk(value.content);
    if (value.output_text) walk(value.output_text);
  };
  if (typeof raw.output_text === "string") chunks.push(raw.output_text);
  walk(raw.output);
  return chunks.join("").trim();
}

export function completionMessageText(raw: any): string {
  const message = raw.choices?.[0]?.message ?? raw.choices?.[0]?.delta ?? {};
  const content = message.content;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((item: any) => typeof item === "string" ? item : String(item?.text ?? item?.content ?? ""))
      .join("")
      .trim();
  }
  return responseMessageText(raw);
}

export function parseSseChunks(text: string) {
  return text
    // Accept CRLF event separators (consistent with stream readers; see readOpenAiStream comment).
    .split(/\r?\n\r?\n/)
    .flatMap((block) => {
      const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .filter(Boolean)
        .join("\n")
        .trim();
      if (!data) return [];
      if (data === "[DONE]") return [data];
      // R3-7: SSE allows multi-line data fields — join them for the full payload (matching
      // readClaudeStreamingRound). Single-line payloads behave identically; if joined text is not valid
      // JSON, fall back to per-line parsing for non-compliant upstreams that pack multiple JSON events in one block.
      if (!data.includes("\n")) return [data];
      try {
        JSON.parse(data);
        return [data];
      } catch {
        return data
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
      }
    });
}

export function responseEventToDelta(raw: any) {
  const type = String(raw.type ?? "");
  if (type === "response.output_text.delta") return { content: String(raw.delta ?? "") };
  if (type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") {
    return { reasoning_content: String(raw.delta ?? "") };
  }
  if (type === "response.output_item.added") {
    const item = raw.item ?? {};
    if (item.type === "image_generation_call") {
      return {
        image_url: "",
        metadata: { openai_image_call_id: String(item.id ?? "") },
      };
    }
    if (item.type === "reasoning") {
      return {
        reasoning_content: "",
        metadata: {
          reasoning_id: String(item.id ?? ""),
          encrypted_content: String(item.encrypted_content ?? ""),
        },
      };
    }
    if (item.type === "function_call") {
      return {
        tool_calls: [{
          index: Number(raw.output_index ?? 0),
          // Prefer call_id (required pairing id per spec); fall back to item.id (fc_...) only for broken
          // proxies missing call_id. Use truthiness (not ??) so empty strings also fall back.
          id: String(item.call_id || item.id || ""),
          type: "function",
          function: {
            name: String(item.name ?? ""),
            arguments: String(item.arguments ?? ""),
          },
        }],
      };
    }
  }
  if (type === "response.output_item.done") {
    const item = raw.item ?? {};
    if (item.type === "image_generation_call") {
      return {
        image_url: String(item.result ?? ""),
        metadata: { openai_image_call_id: String(item.id ?? "") },
      };
    }
    if (item.type === "reasoning") {
      const summary = Array.isArray(item.summary)
        ? item.summary.map((part: any) => String(part?.text ?? "")).join("")
        : "";
      return {
        reasoning_content: summary,
        metadata: {
          reasoning_id: String(item.id ?? ""),
          encrypted_content: String(item.encrypted_content ?? ""),
        },
        _rikkahubSnapshot: true,
      };
    }
  }
  // Argument frames must only read call_id, never item_id — Responses API function_call has two distinct
  // ids: item.id (output item id, fc_...) and item.call_id (tool pairing id, call_...). arguments.delta/done
  // frames only carry item_id; using it would overwrite call_... with fc_..., starving the existing card of
  // tool_input_delta and creating a duplicate empty-arg card that triggers 400 on strict endpoints.
  // Slot matching already uses output_index, so id is redundant here.
  if (type === "response.function_call_arguments.delta") {
    return {
      tool_calls: [{
        index: Number(raw.output_index ?? 0),
        id: String(raw.call_id ?? ""),
        type: "function",
        function: { name: "", arguments: String(raw.delta ?? "") },
      }],
    };
  }
  if (type === "response.function_call_arguments.done") {
    return {
      tool_calls: [{
        index: Number(raw.output_index ?? 0),
        id: String(raw.call_id ?? ""),
        type: "function",
        function: { name: "", arguments: String(raw.arguments ?? "") },
        _rikkahubSnapshot: true,
      }],
    };
  }
  return null;
}

export function deltaTextContent(delta: any) {
  if (typeof delta.content === "string") return delta.content;
  if (typeof delta.text === "string") return delta.text;
  if (typeof delta.output_text === "string") return delta.output_text;
  if (Array.isArray(delta.content)) {
    return delta.content
      .map((item: any) => {
        if (typeof item === "string") return item;
        if (typeof item?.text === "string") return item.text;
        if (typeof item?.delta === "string") return item.delta;
        return "";
      })
      .join("");
  }
  return "";
}

export function deltaReasoningContent(delta: any) {
  const direct = delta.reasoning_content ?? delta.reasoning ?? delta.thinking ?? delta.reasoning_text ?? delta.reasoning_summary;
  if (typeof direct === "string") return direct;
  if (Array.isArray(delta.content)) {
    return delta.content
      .map((item: any) => {
        if (typeof item?.thinking === "string") return item.thinking;
        if (Array.isArray(item?.thinking)) return item.thinking.map((x: any) => String(x?.text ?? "")).join("");
        if (item?.type === "reasoning" && typeof item?.text === "string") return item.text;
        return "";
      })
      .join("");
  }
  return "";
}

export async function readOpenAiStream(
  response: Response,
  onDelta: (delta: any, raw?: any) => { content?: string } | void,
  signal?: AbortSignal,
) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let buffer = "";
  let full = "";
  for (;;) {
    if (signal?.aborted) throw new DOMException("Generation stopped", "AbortError");
    // R3-1/R3-5: Use shared idle watchdog helper across all three providers.
    const { done, value } = await readWithIdleTimeout(() => reader.read(), STREAM_IDLE_TIMEOUT_MS);
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    // Accept CRLF SSE event separators: HTTP/SSE allows \r\n\r\n, which the old /\n\n+/ regex failed
    // to split, buffering the entire stream until EOF. Aligned with Claude/Google readers.
    const parts = buffer.split(/\r?\n\r?\n/);
    buffer = parts.pop() ?? "";
    for (const part of parts) {
      for (const payload of parseSseChunks(part)) {
        if (payload === "[DONE]") continue;
        try {
          const raw = JSON.parse(payload);
          const delta = raw.choices?.[0]?.delta ?? raw.choices?.[0]?.message ?? responseEventToDelta(raw) ?? {};
          // Call onDelta even when delta is empty: final usage chunks in OpenAI Chat Completions
          // (empty choices) and Responses API response.completed events carry usage in empty-delta frames.
          const applied = onDelta(delta, raw);
          if (Object.keys(delta).length > 0) {
            full += (applied as any)?.content ?? deltaTextContent(delta);
          }
        } catch {
          // Ignore malformed stream fragments.
        }
      }
    }
  }
  for (const payload of parseSseChunks(buffer)) {
    if (payload === "[DONE]") continue;
    try {
      const raw = JSON.parse(payload);
      const delta = raw.choices?.[0]?.delta ?? raw.choices?.[0]?.message ?? responseEventToDelta(raw) ?? {};
      const applied = onDelta(delta, raw);
      if (Object.keys(delta).length > 0) {
        full += (applied as any)?.content ?? deltaTextContent(delta);
      }
    } catch {
      // Ignore malformed trailing stream fragments.
    }
  }
  return full;
}

export function applyOpenAiDelta(
  delta: any,
  rawEvent: any,
  hooks: StreamHooksWithSink,
  toolCalls: any[],
  assistant?: Assistant,
) {
  appendUsageFromRaw(hooks.message, rawEvent);
  let content = "";
  let reasoning = "";
  const isSnapshot = !!rawEvent?.choices?.[0]?.message;
  const deltaMetadata = isRecord(delta.metadata) ? delta.metadata as Record<string, JsonValue> : undefined;
  if (deltaMetadata && (deltaMetadata.reasoning_id || deltaMetadata.encrypted_content)) {
    ensureReasoningPart(hooks, deltaMetadata);
  }
  const reasoningDelta = deltaReasoningContent(delta);
  if (reasoningDelta) {
    const currentReasoning = (isSnapshot || delta._rikkahubSnapshot) ? visibleReasoningFromMessage(hooks.message) : "";
    const nextReasoning = (isSnapshot || delta._rikkahubSnapshot) && currentReasoning && reasoningDelta.startsWith(currentReasoning)
      ? reasoningDelta.slice(currentReasoning.length)
      : reasoningDelta;
    if (nextReasoning) {
      reasoning += nextReasoning;
      hooks.sink?.({ kind: "reasoning_delta", text: nextReasoning, metadata: deltaMetadata });
    }
  }
  const contentDelta = deltaTextContent(delta);
  if (contentDelta) {
    const currentText = isSnapshot ? visibleTextFromMessage(hooks.message) : "";
    const nextContent = isSnapshot && currentText && contentDelta.startsWith(currentText)
      ? contentDelta.slice(currentText.length)
      : contentDelta;
    if (nextContent) {
      content += nextContent;
      hooks.sink?.({ kind: "text_delta", text: nextContent });
    }
  }
  if (typeof delta.image_url === "string") {
    hooks.sink?.({ kind: "image_delta", url: delta.image_url, metadata: isRecord(delta.metadata) ? delta.metadata as Record<string, JsonValue> : {} });
  }
  if (Array.isArray(delta.tool_calls)) {
    const mode = isSnapshot || delta.tool_calls.some((call: any) => call?._rikkahubSnapshot) ? "snapshot" : "delta";
    mergeToolCallDeltas(toolCalls, delta.tool_calls, mode);
    // In streaming (delta) mode, create tool cards immediately and stream arguments (aligned with Claude
    // content_block_start / input_json_delta). Once id + name are present, announce the card (with
    // lower-bound approval state, upgraded by loop pre-scan) and stream deltas via tool_input_delta.
    // Snapshot (non-streaming/replay) mode still creates cards in the loop layer.
    if (mode === "delta" && hooks.sink && hooks.message) {
      for (const call of toolCalls) {
        if (!call || typeof call !== "object") continue;
        const callId = String(call.id ?? "");
        const callName = String(call.function?.name ?? "");
        if (!callId || !callName) continue;
        const args = String(call.function?.arguments ?? "");
        if (!call._announced) {
          call._announced = true;
          finishReasoningParts(hooks.message);
          hooks.sink({
            kind: "tool_call_created",
            toolCallId: callId,
            toolName: callName,
            input: args,
            approvalState: assistant
              ? initialApprovalState(callName, assistant, hooks.conversation)
              : { type: "auto" },
          });
        } else if (args) {
          hooks.sink({ kind: "tool_input_delta", toolCallId: callId, input: args });
        }
      }
    }
  }
  return { content, reasoning };
}

export async function fetchOpenAiAuxiliaryStream(
  url: string,
  headers: Record<string, string>,
  body: Record<string, any>,
  providerItem: Provider,
  onDelta: (text: string) => void,
  signal?: AbortSignal,
) {
  const started = Date.now();
  const response = await fetchWithTimeout(url, { method: "POST", headers: { ...headers, Accept: "text/event-stream" }, body: JSON.stringify(body), timeoutMs: AUX_STREAM_TIMEOUT_MS, signal });
  let text = "";
  if (response.ok) {
    text = await readOpenAiStream(response, (delta) => {
      const content = deltaTextContent(delta);
      onDelta(content);
      return { content };
    });
  } else {
    text = await response.text();
  }
  addLog({
    providerId: providerItem.id,
    providerName: providerItem.name,
    url,
    ok: response.ok,
    status: response.status,
    kind: "provider:aux:stream",
    durationMs: Date.now() - started,
    method: "POST",
    requestHeaders: headers,
    responseHeaders: Object.fromEntries(response.headers.entries()),
    requestBody: jsonBody(body),
    responseBody: textBody(text),
    error: response.ok ? undefined : textBody(text),
  });
  if (!response.ok) throw upstreamHttpError(providerItem, url, response.status, text);
  return text.trim() || "(empty response)";
}

export async function fetchClaudeAuxiliaryStream(
  url: string,
  headers: Record<string, string>,
  body: Record<string, any>,
  providerItem: Provider,
  onDelta: (text: string) => void,
  signal?: AbortSignal,
) {
  const started = Date.now();
  const response = await fetchWithTimeout(url, { method: "POST", headers: { ...headers, Accept: "text/event-stream" }, body: JSON.stringify(body), timeoutMs: AUX_STREAM_TIMEOUT_MS, signal });
  if (!response.ok) {
    const text = await response.text();
    addLog({
      providerId: providerItem.id,
      providerName: providerItem.name,
      url,
      ok: false,
      status: response.status,
      kind: "provider:aux:stream",
      durationMs: Date.now() - started,
      method: "POST",
      requestHeaders: headers,
      responseHeaders: Object.fromEntries(response.headers.entries()),
      requestBody: jsonBody(body),
      responseBody: textBody(text),
      error: textBody(text),
    });
    throw upstreamHttpError(providerItem, url, response.status, text);
  }
  const text = await readClaudeStream(response, (content) => {
    onDelta(content);
  });
  addLog({
    providerId: providerItem.id,
    providerName: providerItem.name,
    url,
    ok: true,
    status: response.status,
    kind: "provider:aux:stream",
    durationMs: Date.now() - started,
    method: "POST",
    requestHeaders: headers,
    responseHeaders: Object.fromEntries(response.headers.entries()),
    requestBody: jsonBody(body),
    responseBody: textBody(text),
  });
  return text.trim() || "(empty response)";
}

export function claudeEventText(raw: any) {
  const type = String(raw?.type ?? "");
  const delta = raw?.delta ?? {};
  if (type === "content_block_delta") {
    if (delta.type === "text_delta") return String(delta.text ?? "");
    if (delta.type === "thinking_delta") return "";
  }
  if (type === "content_block_start") {
    const block = raw?.content_block ?? {};
    return block.type === "text" ? String(block.text ?? "") : "";
  }
  if (typeof delta.text === "string") return delta.text;
  return "";
}

export async function readClaudeStream(response: Response, onDelta: (text: string, raw?: any) => void, signal?: AbortSignal) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let buffer = "";
  let full = "";
  for (;;) {
    if (signal?.aborted) throw new DOMException("Generation stopped", "AbortError");
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    // Accept CRLF event separators (see readOpenAiStream comment).
    const parts = buffer.split(/\r?\n\r?\n/);
    buffer = parts.pop() ?? "";
    for (const part of parts) {
      for (const payload of parseSseChunks(part)) {
        try {
          const raw = JSON.parse(payload);
          const text = claudeEventText(raw);
          if (!text) continue;
          full += text;
          onDelta(text, raw);
        } catch {
          // Ignore malformed Anthropic stream fragments.
        }
      }
    }
  }
  for (const payload of parseSseChunks(buffer)) {
    try {
      const raw = JSON.parse(payload);
      const text = claudeEventText(raw);
      if (!text) continue;
      full += text;
      onDelta(text, raw);
    } catch {
      // Ignore malformed trailing Anthropic stream fragments.
    }
  }
  return full;
}

export async function fetchGoogleAuxiliaryStream(
  url: string,
  headers: Record<string, string>,
  body: JsonValue | object,
  providerItem: Provider,
  onDelta: (text: string) => void,
  signal?: AbortSignal,
) {
  const started = Date.now();
  const response = await fetchWithTimeout(url, { method: "POST", headers: { ...headers, Accept: "text/event-stream" }, body: JSON.stringify(body), timeoutMs: AUX_STREAM_TIMEOUT_MS, signal });
  const rawText = await response.text();
  addLog({
    providerId: providerItem.id,
    providerName: providerItem.name,
    url,
    ok: response.ok,
    status: response.status,
    kind: "provider:aux:stream",
    durationMs: Date.now() - started,
    method: "POST",
    requestHeaders: headers,
    responseHeaders: Object.fromEntries(response.headers.entries()),
    requestBody: jsonBody(body),
    responseBody: textBody(rawText),
    error: response.ok ? undefined : textBody(rawText),
  });
  if (!response.ok) throw upstreamHttpError(providerItem, url, response.status, rawText);
  const chunks = rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  let text = "";
  for (const chunk of chunks) {
    const delta = String(chunk?.candidates?.[0]?.content?.parts?.[0]?.text ?? "");
    if (!delta) continue;
    text += delta;
    onDelta(delta);
  }
  return text.trim() || "(empty response)";
}

export function readOpenAiSseTextIntoMessage(rawText: string, hooks: StreamHooksWithSink, toolCalls: any[], assistant?: Assistant) {
  let content = "";
  let reasoning = "";
  for (const payload of parseSseChunks(rawText)) {
    if (payload === "[DONE]") continue;
    try {
      const raw = JSON.parse(payload);
      const delta = raw.choices?.[0]?.delta ?? raw.choices?.[0]?.message ?? responseEventToDelta(raw) ?? {};
      if (Object.keys(delta).length === 0) {
        appendUsageFromRaw(hooks.message, raw);
        continue;
      }
      const applied = applyOpenAiDelta(delta, raw, hooks, toolCalls, assistant);
      content += applied.content;
      reasoning += applied.reasoning;
    } catch {
      // Ignore malformed stream fragments, matching the streaming reader.
    }
  }
  return { content, reasoning };
}

export function compactAssistantToolMessage(content: string, toolCalls: any[], reasoningContent = "") {
  const payload: ApiMessage = {
    role: "assistant",
    content: content || "",
    // Omit tool_calls when replaying a turn with no tool calls (final-round steer): strict endpoints reject [].
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
  };
  if (reasoningContent.trim()) payload.reasoning_content = reasoningContent.trim();
  return payload;
}

// ===== Streaming continuation replay discipline: consume only normalized dense arrays (RoundResult.toolCalls) =====
// Streamed toolCalls are indexed by upstream index/output_index and may be sparse (e.g. Responses API
// reasoning/built-in tools occupy earlier output_index slots). Holes serialize as null and trigger 400
// on strict endpoints, and missing ids break tool-result pairing. readRound normalizes out holes/unnamed
// entries and fills fallback ids; continuation branches must only consume via the two helpers below.

/** Responses API function_call replay items. Re-applies toolArgumentsJson (idempotent) so
 *  non-empty arguments are guaranteed locally even if a future provider omits normalization. */
export function responseApiToolCallItems(toolCalls: NormalizedToolCall[]) {
  return toolCalls.map((call) => ({
    type: "function_call",
    call_id: call.id,
    name: call.name,
    arguments: toolArgumentsJson(call.arguments),
  }));
}

/** Chat Completions tool_calls replay (nested OpenAI shape), with normalized arguments. */
export function chatToolCallsFromNormalized(toolCalls: NormalizedToolCall[]) {
  return toolCalls.map((call) => ({
    id: call.id,
    type: "function",
    function: { name: call.name, arguments: toolArgumentsJson(call.arguments) },
  }));
}



export function extractToolNameFromArguments(text: string) {
  const trimmed = text.trim();
  if (!trimmed) return "";
  try {
    const parsed = JSON.parse(trimmed);
    if (typeof parsed?.name === "string") return parsed.name;
    if (typeof parsed?.tool_name === "string") return parsed.tool_name;
  } catch {
    // Leave the original tool name unchanged if arguments are partial or non-JSON.
  }
  return "";
}

export function mergeToolCallDeltas(existing: any[], deltaCalls: any[], mode: "delta" | "snapshot" = "delta") {
  for (const delta of deltaCalls) {
    const index = Number(delta.index ?? existing.length);
    const current = existing[index] ?? { id: "", type: "function", function: { name: "", arguments: "" } };
    const incomingName = String(delta.function?.name ?? "");
    const incomingArguments = String(delta.function?.arguments ?? "");
    const currentName = String(current.function?.name ?? "");
    const currentArguments = String(current.function?.arguments ?? "");
    const nextArguments = mode === "snapshot"
      ? (incomingArguments || currentArguments)
      : currentArguments + incomingArguments;
    const inferredName = !currentName && !incomingName ? extractToolNameFromArguments(nextArguments) : "";
    existing[index] = {
      ...current,
      // Use truthiness (not ??): arguments.delta/done frames may have "" for id, and ?? would
      // overwrite the real call_id set by output_item.added, breaking continuation pairing (400).
      id: delta.id || current.id,
      type: delta.type ?? current.type,
      function: {
        name: incomingName || currentName || inferredName,
        arguments: nextArguments,
      },
    };
  }
}

export async function readOpenAiResponseIntoMessage(
  response: Response,
  hooks: StreamHooksWithSink,
  signal?: AbortSignal,
  assistant?: Assistant,
) {
  const toolCalls: any[] = [];
  const contentType = response.headers.get("content-type") ?? "";
  let content = "";
  let reasoning = "";
  let rawText = "";
  let raw: any = {};

  if (contentType.includes("text/event-stream")) {
    content = await readOpenAiStream(response, (delta, rawEvent) => {
      const applied = applyOpenAiDelta(delta, rawEvent, hooks, toolCalls, assistant);
      reasoning += applied.reasoning;
      return applied;
    }, signal);
  } else {
    rawText = await response.text();
    if (/^\s*data:/m.test(rawText)) {
      const streamed = readOpenAiSseTextIntoMessage(rawText, hooks, toolCalls, assistant);
      content = streamed.content;
      reasoning = streamed.reasoning;
      return { content, reasoning, toolCalls, rawText, raw };
    }
    try {
      raw = rawText ? JSON.parse(rawText) : {};
    } catch {
      raw = { text: rawText };
    }
    if (Array.isArray(raw.output)) {
      // Responses API non-streaming (Topic 9): output is a document-ordered array of items
      // (reasoning/message/function_call/image_generation_call); emit equivalent events per item.
      for (const item of raw.output) {
        if (!isRecord(item)) continue;
        const itemType = String(item.type ?? "");
        if (itemType === "reasoning") {
          const summary = Array.isArray(item.summary) ? item.summary : [];
          const text = summary.map((entry: any) => String(entry?.text ?? "")).filter(Boolean).join("\n");
          if (text) {
            reasoning += text;
            hooks.sink?.({ kind: "reasoning_delta", text });
          }
        } else if (itemType === "message") {
          const contentItems = Array.isArray(item.content) ? item.content : [];
          const text = contentItems
            .map((entry: any) => (isRecord(entry) && typeof entry.text === "string" ? entry.text : ""))
            .filter(Boolean)
            .join("");
          if (text) {
            content += text;
            hooks.sink?.({ kind: "text_delta", text });
          }
        } else if (itemType === "function_call") {
          mergeToolCallDeltas(toolCalls, [{
            index: toolCalls.length,
            // Same as streaming path: prefer call_id (pairing id), fall back to item.id only when missing.
            id: String(item.call_id || item.id || ""),
            type: "function",
            function: { name: String(item.name ?? ""), arguments: String(item.arguments ?? "{}") },
          }], "snapshot");
        } else if (itemType === "image_generation_call" && typeof item.result === "string" && item.result) {
          hooks.sink?.({ kind: "image_delta", url: normalizeGeneratedImageUrl(item.result) });
        }
      }
      appendUsageFromRaw(hooks.message, raw);
      return { content, reasoning, toolCalls, rawText, raw };
    }
    const message = raw.choices?.[0]?.message ?? {};
    content = completionMessageText(raw);
    reasoning = String(message.reasoning_content ?? message.reasoning ?? "").trim();
    if (reasoning) hooks.sink?.({ kind: "reasoning_delta", text: reasoning });
    if (content) hooks.sink?.({ kind: "text_delta", text: content });
    if (Array.isArray(message.tool_calls)) {
      mergeToolCallDeltas(toolCalls, message.tool_calls.map((call: any, index: number) => ({ ...call, index })), "snapshot");
    }
    appendUsageFromRaw(hooks.message, raw);
  }

  return { content, reasoning, toolCalls, rawText, raw };
}

export async function fetchOpenAiTextStreaming(
  url: string,
  headers: Record<string, string>,
  body: Record<string, any>,
  providerItem: Provider,
  assistant: Assistant,
  hooks: StreamHooksWithSink,
  signal?: AbortSignal,
) {
  // P1-5: Loop skeleton unified in runStreamingToolLoop; this function only keeps the OpenAI Round Adapter.
  const useResponseInput = Array.isArray(body.input) && !Array.isArray(body.messages);
  let messages = [...(useResponseInput ? body.input ?? [] : body.messages ?? [])];
  const initialBody: Record<string, unknown> = useResponseInput ? { ...body, input: messages } : { ...body, messages };

  type OpenAiRoundReplay = Awaited<ReturnType<typeof readOpenAiResponseIntoMessage>>;

  const adapter: ProviderRoundAdapter = {
    providerItem,
    logUrl: url,
    logHeaders: headers,
    fetchRound: (requestBody, _round, sig) => fetch(url, {
      method: "POST",
      headers: requestBody.stream === false ? headers : { ...headers, Accept: "text/event-stream" },
      body: JSON.stringify(requestBody),
      signal: sig,
      // Bun timeout:0 is injected by the net.ts fetch interceptor (see Claude adapter comment).
    }),
    // R3-1: Unified 600s header timeout for both streaming and non-streaming.
    headerTimeoutMs: () => 600_000,
    async readRound(response, sig) {
      const r = await readOpenAiResponseIntoMessage(response, hooks, sig, assistant);
      // Filter sparse holes and unnamed entries: Responses API slots by output_index, so mixing
      // function_call with server-side web_search_call leaves undefined holes. Unnamed entries are
      // phantom deltas from non-function items. Generate fallback ids during normalization.
      const normalized: NormalizedToolCall[] = [];
      for (const toolCall of r.toolCalls) {
        if (!toolCall || typeof toolCall !== "object") continue;
        if (!toolCall.function?.name) continue;
        // Fallback must cover empty strings (?? only catches null/undefined): stream frame ids are
        // normalized via String(... ?? ""), so missing ids are "" and would otherwise cause 400.
        const rawId = String(toolCall.id ?? "").trim();
        normalized.push({
          id: rawId || id(),
          name: String(toolCall.function?.name ?? ""),
          // Same empty-string issue as id: missing arguments arrive as "", so normalize to "{}"
          // (empty string is invalid JSON and fails strict endpoint validation).
          arguments: toolArgumentsJson(toolCall.function?.arguments),
        });
      }
      return { text: r.content, toolCalls: normalized, replay: r };
    },
    encodeNextTurn(result, toolResults) {
      const r = result.replay as OpenAiRoundReplay;
      const toolMessages = toolResults.map(({ call, output }) => {
        const toolPart: ToolPart = {
          type: "tool",
          toolCallId: call.id,
          toolName: call.name,
          input: call.arguments,
          output,
          approvalState: initialApprovalState(call.name, assistant, hooks.conversation),
        };
        return useResponseInput
          ? { type: "function_call_output", call_id: call.id, output: toolResultTextForApi(toolPart) }
          : { role: "tool", tool_call_id: call.id, content: toolResultTextForApi(toolPart) };
      });
      if (useResponseInput) {
        // Use normalized dense array (same call.id source as toolMessages; never use raw sparse r.toolCalls).
        // On final-round steer continuation (no tool calls), replay the assistant text so the model sees
        // its previous reply and does not repeat itself.
        const assistantItems = result.toolCalls.length === 0 && r.content ? [{ role: "assistant", content: r.content }] : [];
        messages = [...messages, ...assistantItems, ...responseApiToolCallItems(result.toolCalls), ...toolMessages];
        return { ...body, input: messages, stream: true };
      }
      messages = [
        ...messages,
        // Same discipline as responses branch: use normalized dense array so sparse holes never enter tool_calls.
        compactAssistantToolMessage(r.content, chatToolCallsFromNormalized(result.toolCalls), r.reasoning || reasoningFromParts(hooks.message?.parts ?? [])),
        ...toolMessages,
      ];
      return { ...body, messages, stream: true };
    },
    logResponseBody(result) {
      const r = result.replay as OpenAiRoundReplay;
      return textBody(r.rawText || r.content || JSON.stringify({
        toolCalls: r.toolCalls.map((toolCall: any) => ({
          id: toolCall?.id,
          name: toolCall?.function?.name,
          argumentsLength: String(toolCall?.function?.arguments ?? "").length,
        })),
        reasoningLength: r.reasoning.length,
      }));
    },
    joinTextWithNewline: false,
    toolCardsCreatedInStream: false,
    finishReasoningOnFinal: false,
    exhaustedError: "Too many consecutive tool calls without final assistant content",
    // Steering injection: append user turn after tool results in both Responses (input) and
    // Chat Completions (messages) request shapes, aligned with Codex pending_input drain point.
    appendSteeringUserTurns: (requestBody, texts) => {
      const userTurns = texts.map((text) => ({ role: "user", content: text }));
      if (useResponseInput) {
        const input = [...(Array.isArray(requestBody.input) ? requestBody.input : []), ...userTurns];
        return { ...requestBody, input };
      }
      const messagesArr = [...(Array.isArray(requestBody.messages) ? requestBody.messages : []), ...userTurns];
      return { ...requestBody, messages: messagesArr };
    },
    // Topic 9: Full non-streaming mode when streaming is disabled on the assistant.
    makeNonStreamBody: (requestBody) => ({ ...requestBody, stream: false, stream_options: undefined }),
    nonStreamFallback: {
      // stream_options: undefined is dropped by JSON.stringify, matching previous behavior
      makeBody: (requestBody) => ({ ...requestBody, stream: false, stream_options: undefined }),
      connectHint: "\nStreaming connection failed, retrying in non-streaming mode...",
      interruptHint: "\nStreaming connection interrupted, retrying in non-streaming mode...",
    },
  };
  return runStreamingToolLoop(adapter, initialBody, assistant, signal, hooks);
}
