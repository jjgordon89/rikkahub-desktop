// inference-engine/interactions.ts — Gemini Interactions API(POST /interactions)
//
// Google Interactions API protocol surface (parallel to generateContent, mirroring Android InteractionsAPI.kt).
// Enabled per-provider via Provider.useInteractionsApi (google type only).
// Key differences from generateContent:
//   - Stateless input step array (store=false); no contents or safety_settings.
//   - Sampling/thinking under generation_config (thinking_level: minimal/low/medium/high).
//   - Flat tools array mixing function declarations and built-in google_search/url_context.
//   - thought/function_call carry encrypted signatures persisted in part metadata (interactions_signature).
// Streaming events: interaction.created -> step.start/step.delta/step.stop -> interaction.completed/error;
// unknown events/deltas are gracefully skipped.

import type { Assistant, JsonValue, Message, Model, Provider, ApiMessage } from "../foundation/types";
import { id, isRecord } from "../foundation/utils";
import { initialApprovalState } from "../tools/approval";
import { toolResultTextForApi } from "../tools/format";
import { appendReasoningDelta, finishReasoningParts } from "./parts";
import type { StreamHooksWithSink } from "./events";
import {
  apiContentText,
  googleFunctionDeclarations,
  hasBuiltInTool,
  parseDataUrl,
  supportsAbility,
  supportsOutputModality,
} from "./message-builder";
import { isThinkingLevelGeminiModel, reasoningLevelNormalized } from "../model-providers/request-dialect";
import { readWithIdleTimeout } from "../foundation/net";
import { STREAM_IDLE_TIMEOUT_MS, runStreamingToolLoop, type ProviderRoundAdapter } from "./tool-loop";
import { textBody } from "../model-providers";
import { groupAssistantPartsByToolBoundary } from "./message-builder";

export interface InteractionsStreamRoundResult {
  textOut: string;
  thinkingOut: string;
  functionCalls: Array<{ id: string; name: string; args: Record<string, JsonValue>; signature?: string }>;
  /** Replay payload: steps produced this round, appended verbatim to next round's stateless input. */
  replaySteps: Array<Record<string, JsonValue>>;
  usage: Message["usage"] | undefined;
  raw: string;
}

// -- Request body construction --

/** Single content element: text or image (base64 or uri). */
function interactionsContentElement(item: Record<string, JsonValue> | undefined): Record<string, JsonValue> | null {
  if (!item) return null;
  if (item.type === "text") {
    const text = String(item.text ?? "");
    return text ? { type: "text", text } : null;
  }
  if (item.type === "image_url") {
    const dataUrl = String((item.image_url as any)?.url ?? "");
    const parsed = parseDataUrl(dataUrl);
    if (parsed) return { type: "image", mime_type: parsed.mime, data: parsed.data };
    if (dataUrl) return { type: "image", uri: dataUrl };
    return null;
  }
  return null;
}

/** Map thinking level to Interactions enum (minimal/low/medium/high); xhigh/max -> high, off -> minimal (3/4) or low (2.5). */
export function interactionsThinkingLevelFor(modelId: string, level: string): string {
  if (level === "off") return isThinkingLevelGeminiModel(modelId) ? "minimal" : "low";
  if (level === "minimal") return "minimal";
  if (level === "low") return "low";
  if (level === "medium") return "medium";
  return "high";
}

/** Encode messagesForApi to Interactions input steps (history assistant turns use interactionsStepsFromParts). */
export function interactionsInputFromApiMessages(messages: ApiMessage[]): Array<Record<string, JsonValue>> {
  const steps: Array<Record<string, JsonValue>> = [];
  for (const item of messages) {
    if (item.role === "system") continue;
    const content = Array.isArray(item.content) ? item.content : [];
    const elements = (content as Array<Record<string, JsonValue>>)
      .map((part) => interactionsContentElement(part))
      .filter(Boolean) as Array<Record<string, JsonValue>>;
    if (item.role === "user" || item.role === "tool") {
      if (elements.length) steps.push({ type: "user_input", content: elements });
      continue;
    }
    // Assistant: text -> model_output; tool_calls -> function_call steps (unsigned).
    if (elements.length) steps.push({ type: "model_output", content: elements });
    const toolCalls = Array.isArray(item.tool_calls) ? item.tool_calls : [];
    for (const call of toolCalls) {
      const fn = (call as any)?.function ?? {};
      const name = String(fn.name ?? "");
      if (!name) continue;
      let args: Record<string, JsonValue> = {};
      if (typeof fn.arguments === "string" && fn.arguments) {
        try {
          const parsed = JSON.parse(fn.arguments);
          if (isRecord(parsed)) args = parsed as Record<string, JsonValue>;
        } catch {
          // Malformed args string: send empty object.
        }
      } else if (isRecord(fn.arguments)) {
        args = fn.arguments as Record<string, JsonValue>;
      }
      steps.push({ type: "function_call", id: String((call as any).id ?? id()), name, arguments: args });
    }
  }
  return steps;
}

/** Rebuild input steps from persisted parts, restoring interactions_signature from metadata. */
export function interactionsStepsFromParts(messageParts: Array<Record<string, unknown>>): Array<Record<string, JsonValue>> {
  const steps: Array<Record<string, JsonValue>> = [];
  for (const group of groupAssistantPartsByToolBoundary(messageParts as never)) {
    if (group.kind === "content") {
      const elements: Array<Record<string, JsonValue>> = [];
      let reasoning = "";
      let reasoningSignature: string | undefined;
      for (const part of group.parts) {
        if (!isRecord(part)) continue;
        if (part.type === "text") {
          const text = String(part.text ?? "");
          if (text) elements.push({ type: "text", text });
          continue;
        }
        if (part.type === "reasoning") {
          const text = String(part.reasoning ?? "").trim();
          if (text) reasoning += `${reasoning ? "\n" : ""}${text}`;
          const sig = isRecord(part.metadata) ? part.metadata.interactions_signature : undefined;
          if (typeof sig === "string" && sig) reasoningSignature = sig;
          continue;
        }
        // Historical image: replay uri.
        if (part.type === "image") {
          const url = String(part.url ?? "");
          if (url) elements.push({ type: "image", ...(url.startsWith("data:") ? dataUrlToInline(url) : { uri: url }) });
          continue;
        }
      }
      // Skip unsigned thoughts (only replay server-signed Interactions thoughts); emit non-empty model_output.
      if (reasoning && reasoningSignature) {
        steps.push({ type: "thought", signature: reasoningSignature, summary: [{ type: "text", text: reasoning }] });
      }
      if (elements.length) steps.push({ type: "model_output", content: elements });
      continue;
    }
    // Tools group: emit all function_call steps first (with signatures), then corresponding function_result steps.
    const calls: Array<Record<string, JsonValue>> = [];
    const results: Array<Record<string, JsonValue>> = [];
    for (const tool of group.tools) {
      if (!isRecord(tool)) continue;
      const callId = String(tool.toolCallId ?? id());
      const name = String(tool.toolName ?? "");
      if (!name) continue;
      let args: Record<string, JsonValue> = {};
      if (typeof tool.input === "string" && tool.input) {
        try {
          const parsed = JSON.parse(tool.input);
          if (isRecord(parsed)) args = parsed as Record<string, JsonValue>;
        } catch {
          // Empty/malformed args: send empty object.
        }
      }
      const sig = isRecord(tool.metadata) ? tool.metadata.interactions_signature : undefined;
      calls.push({
        type: "function_call",
        id: callId,
        name,
        arguments: args,
        ...(typeof sig === "string" && sig ? { signature: sig } : {}),
      });
      // Result must be non-empty; use placeholder for empty output.
      const resultText = toolResultTextForApi(tool as never) || " ";
      results.push({ type: "function_result", call_id: callId, name, result: [{ type: "text", text: resultText }] });
    }
    steps.push(...calls, ...results);
  }
  return steps;
}

function dataUrlToInline(url: string): Record<string, JsonValue> {
  const parsed = parseDataUrl(url);
  if (!parsed) return { uri: url };
  return { mime_type: parsed.mime, data: parsed.data };
}

/** Build full Interactions request body; historical assistant turns are rebuilt from persisted parts to preserve signatures. */
export function buildInteractionsRequestBody(
  messagesForApi: ApiMessage[],
  historyAssistantParts: Array<Record<string, unknown>>[],
  modelItem: Model,
  assistant: Assistant,
  functionTools: any[],
): Record<string, JsonValue> {
  const systemContent = messagesForApi.find((item) => item.role === "system")?.content;
  const hasImageOutput = supportsOutputModality(modelItem, "IMAGE");

  // Rebuild historical assistant turns at tool boundaries; encode remaining turns via messagesForApi.
  const input: Array<Record<string, JsonValue>> = [];
  let historyIndex = 0;
  for (const item of messagesForApi) {
    if (item.role === "assistant") {
      input.push(...interactionsStepsFromParts(historyAssistantParts[historyIndex] ?? []));
      historyIndex += 1;
      continue;
    }
    const elements = contentElementsFromApiItem(item);
    if (elements) input.push(elements);
  }

  const config: Record<string, JsonValue> = {};
  if (assistant.temperature != null) config.temperature = assistant.temperature;
  if (assistant.topP != null) config.top_p = assistant.topP;
  if (assistant.maxTokens != null) config.max_output_tokens = assistant.maxTokens;
  if (supportsAbility(modelItem, "REASONING")) {
    config.thinking_summaries = "auto";
    const normalized = reasoningLevelNormalized(assistant.reasoningLevel);
    if (normalized !== "auto") config.thinking_level = interactionsThinkingLevelFor(modelItem.modelId, normalized);
  }

  // Flat tools array: built-in tools take precedence over function tools; sanitize schemas with googleStripSchemaKeys.
  const tools: Array<Record<string, JsonValue>> = [];
  if (hasBuiltInTool(modelItem, "search")) {
    tools.push({ type: "google_search" });
  } else if (hasBuiltInTool(modelItem, "url_context") || hasBuiltInTool(modelItem, "urlContext")) {
    tools.push({ type: "url_context" });
  } else {
    for (const declaration of googleFunctionDeclarations(functionTools)) {
      if (!declaration) continue;
      tools.push({ type: "function", name: declaration.name, description: declaration.description, parameters: declaration.parameters });
    }
  }

  return {
    ...(systemContent && !hasImageOutput ? { system_instruction: apiContentText(systemContent) } : {}),
    input,
    store: false as JsonValue,
    ...(Object.keys(config).length ? { generation_config: config } : {}),
    ...(tools.length ? { tools } : {}),
    ...(hasImageOutput ? { response_format: [{ type: "text" }, { type: "image" }] } : {}),
  };
}

/** Convert a non-assistant message to a user_input step (or null to skip). */
function contentElementsFromApiItem(item: ApiMessage): Record<string, JsonValue> | null {
  const content = Array.isArray(item.content) ? item.content : [];
  const elements = (content as Array<Record<string, JsonValue>>)
    .map((part) => interactionsContentElement(part))
    .filter(Boolean) as Array<Record<string, JsonValue>>;
  return elements.length ? { type: "user_input", content: elements } : null;
}

// -- SSE decoding --

interface StepState {
  index: number;
  type: string;
  signature?: string;
  argsBuffer: string;
  hasArgsDelta: boolean;
  initialArgs?: Record<string, JsonValue>;
  /** function_call only (provided by step.start). */
  callId?: string;
  name?: string;
}

/** Parse usage: completionTokens = total_output_tokens + total_thought_tokens. */
export function interactionsUsageFromMeta(meta: any): Message["usage"] | undefined {
  if (!meta || typeof meta !== "object") return undefined;
  return {
    promptTokens: Number(meta.total_input_tokens ?? 0),
    completionTokens: Number(meta.total_output_tokens ?? 0) + Number(meta.total_thought_tokens ?? 0),
    totalTokens: Number(meta.total_tokens ?? 0),
    cachedTokens: Number(meta.total_cached_tokens ?? 0),
  };
}

/**
 * Event-driven SSE decoder aggregating text, thinking, image, and functionCall steps
 * and emitting live deltas via sink.
 */
export function makeInteractionsDecoder(result: InteractionsStreamRoundResult, hooks: StreamHooksWithSink, assistant: Assistant) {
  const steps = new Map<number, StepState>();
  let sawInteractionEnd = false;

  const stateFor = (index: number, type?: string, raw?: Record<string, JsonValue>): StepState => {
    let state = steps.get(index);
    if (!state) {
      state = { index, type: type ?? "model_output", argsBuffer: "", hasArgsDelta: false };
      steps.set(index, state);
    } else if (type) {
      state.type = type;
    }
    if (raw) {
      const sig = raw.signature;
      if (typeof sig === "string" && sig) state.signature = sig;
      if (isRecord(raw.arguments) && !state.hasArgsDelta) state.initialArgs = raw.arguments as Record<string, JsonValue>;
    }
    return state;
  };

  const closeFunctionCall = (state: StepState) => {
    // Prefer accumulated argument deltas; fall back to full arguments from step.start (non-streaming).
    let args: Record<string, JsonValue> = state.initialArgs ?? {};
    if (state.hasArgsDelta && state.argsBuffer) {
      try {
        const parsed = JSON.parse(state.argsBuffer);
        if (isRecord(parsed)) args = parsed as Record<string, JsonValue>;
      } catch {
        // Malformed args string: fall back to empty object.
      }
    }
    const callId = state.callId ?? id();
    const name = state.name ?? "";
    if (!name) return;
    const signature = state.signature;
    result.functionCalls.push({ id: callId, name, args, ...(signature ? { signature } : {}) });
    // Replay step for next round's stateless input (signature required).
    result.replaySteps.push({
      type: "function_call",
      id: callId,
      name,
      arguments: args,
      ...(signature ? { signature } : {}),
    });
    if (hooks.message) {
      finishReasoningParts(hooks.message);
      hooks.sink?.({
        kind: "tool_call_created",
        toolCallId: callId,
        toolName: name,
        input: JSON.stringify(args),
        approvalState: initialApprovalState(name, assistant, hooks.conversation, JSON.stringify(args)),
        ...(signature ? { metadata: { interactions_signature: signature } } : {}),
      });
    }
  };

  const handleEvent = (payload: any) => {
    const eventType = String(payload?.event_type ?? payload?.type ?? "");
    if (eventType === "interaction.created" || eventType === "interaction.completed") {
      sawInteractionEnd = eventType === "interaction.completed";
      const usage = payload?.interaction?.usage;
      if (usage) result.usage = interactionsUsageFromMeta(usage);
      return;
    }
    if (eventType === "error") {
      const message = payload?.error?.message ?? "Gemini Interactions stream error";
      throw new Error(`Gemini Interactions: ${String(message)}`);
    }
    if (eventType === "step.start") {
      const index = Number(payload?.index ?? 0);
      const step = isRecord(payload?.step) ? payload.step as Record<string, JsonValue> : {};
      const type = String(step.type ?? "");
      const state = stateFor(index, type || undefined, step);
      if (type === "function_call") {
        state.callId = String(step.id ?? "");
        state.name = String(step.name ?? "");
      }
      // thought/model_output text may arrive whole in step.start (non-streaming).
      if (Array.isArray(step.content)) {
        for (const element of step.content) {
          if (!isRecord(element)) continue;
          if (element.type === "text" && typeof element.text === "string" && element.text) {
            if (type === "model_output") {
              result.textOut += element.text;
              hooks.sink?.({ kind: "text_delta", text: element.text });
            }
          }
        }
      }
      return;
    }
    if (eventType === "step.delta") {
      const index = Number(payload?.index ?? 0);
      const delta = isRecord(payload?.delta) ? payload.delta as Record<string, JsonValue> : {};
      const deltaType = String(delta.type ?? "");
      if (deltaType === "text") {
        stateFor(index, "model_output");
        const text = String(delta.text ?? "");
        if (text) {
          result.textOut += text;
          hooks.sink?.({ kind: "text_delta", text });
        }
        return;
      }
      if (deltaType === "thought_summary") {
        stateFor(index, "thought");
        const content = isRecord(delta.content) ? delta.content : {};
        const text = String(content.text ?? "");
        if (text) {
          result.thinkingOut += text;
          appendReasoningDelta(hooks, text);
        }
        return;
      }
      if (deltaType === "thought_signature") {
        const state = stateFor(index, "thought");
        const sig = String(delta.signature ?? "");
        if (sig) state.signature = sig;
        return;
      }
      if (deltaType === "arguments_delta") {
        const state = stateFor(index, "function_call");
        const chunk = String(delta.arguments ?? "");
        if (chunk) {
          state.hasArgsDelta = true;
          state.argsBuffer += chunk;
        }
        return;
      }
      if (deltaType === "image") {
        const data = String(delta.data ?? "");
        const mime = String(delta.mime_type ?? "image/png");
        if (data) hooks.sink?.({ kind: "image_delta", url: `data:${mime};base64,${data}` });
        return;
      }
      // Gracefully skip server-side tool deltas and unknown delta types.
      return;
    }
    if (eventType === "step.stop") {
      const index = Number(payload?.index ?? 0);
      const state = steps.get(index);
      steps.delete(index);
      if (!state) return;
      if (state.type === "function_call") {
        closeFunctionCall(state);
        return;
      }
      if (state.type === "thought") {
        // Finalize thought step: attach signature to replay step and sync to UI reasoning part metadata.
        if (state.signature) {
          const summary = result.thinkingOut.trim();
          result.replaySteps.push({
            type: "thought",
            signature: state.signature,
            ...(summary ? { summary: [{ type: "text", text: summary }] } : {}),
          });
          appendReasoningDelta(hooks, "", { interactions_signature: state.signature });
        }
        return;
      }
      return;
    }
    // Gracefully skip status_update / done / unknown events.
  };

  return {
    handleEvent,
    finish() {
      // On premature disconnect, flush all unclosed steps.
      for (const state of steps.values()) {
        if (state.type === "function_call") closeFunctionCall(state);
      }
      steps.clear();
      return sawInteractionEnd;
    },
  };
}

// -- Streaming main loop (Google Interactions adapter for tool-loop) --

export async function streamInteractionsChatWithTools(
  baseUrl: string,
  headers: Record<string, string>,
  modelId: string,
  body: Record<string, any>,
  providerItem: Provider,
  assistant: Assistant,
  signal: AbortSignal | undefined,
  hooks: StreamHooksWithSink,
) {
  // Wire Google Interactions into the unified tool loop with stateless replay (store: false).
  const url = `${baseUrl.replace(/\/+$/, "")}/interactions`;
  let input = Array.isArray(body.input) ? [...body.input] : [];

  const adapter: ProviderRoundAdapter = {
    providerItem,
    logUrl: url,
    logHeaders: headers,
    fetchRound: (requestBody, _round, sig, nonStream) => fetch(url, {
      method: "POST",
      headers: nonStream ? headers : { ...headers, Accept: "text/event-stream" },
      body: JSON.stringify(nonStream ? { ...requestBody, stream: false } : { ...requestBody, stream: true }),
      signal: sig,
    }),
    headerTimeoutMs: () => 600_000,
    makeNonStreamBody: (requestBody) => ({ ...requestBody, stream: false }),
    async readRound(response, sig, nonStream) {
      const result: InteractionsStreamRoundResult = { textOut: "", thinkingOut: "", functionCalls: [], replaySteps: [], usage: undefined, raw: "" };
      const decoder = makeInteractionsDecoder(result, hooks, assistant);
      if (nonStream) {
        const rawText = await response.text();
        result.raw = rawText;
        let parsed: any;
        try {
          parsed = rawText ? JSON.parse(rawText) : {};
        } catch {
          throw new Error(`Gemini Interactions non-streaming response is not valid JSON: ${rawText.slice(0, 200)}`);
        }
        // Non-streaming: feed each step through step.start + step.stop to reuse the streaming decoder.
        const interaction = parsed.interaction ?? parsed;
        const steps = Array.isArray(interaction?.steps) ? interaction.steps : [];
        steps.forEach((step: unknown, index: number) => {
          if (isRecord(step)) decoder.handleEvent({ event_type: "step.start", index, step });
        });
        for (let index = 0; index < steps.length; index += 1) {
          decoder.handleEvent({ event_type: "step.stop", index });
        }
        if (interaction?.usage) result.usage = interactionsUsageFromMeta(interaction.usage);
        const toolCalls = result.functionCalls.map((fc) => ({ id: fc.id, name: fc.name, arguments: JSON.stringify(fc.args ?? {}) }));
        return { text: result.textOut, usage: result.usage, toolCalls, replay: result };
      }

      const reader = response.body?.getReader();
      if (!reader) return { text: result.textOut, usage: result.usage, toolCalls: [], replay: result };
      const textDecoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        if (sig?.aborted) throw new DOMException("Generation stopped", "AbortError");
        const { done, value } = await readWithIdleTimeout(() => reader.read(), STREAM_IDLE_TIMEOUT_MS);
        if (done) break;
        const chunk = textDecoder.decode(value, { stream: true });
        result.raw += chunk;
        buffer += chunk;
        const frames = buffer.split(/\r?\n\r?\n/);
        buffer = frames.pop() ?? "";
        for (const frame of frames) {
          for (const payload of splitInteractionsSseData(frame)) {
            if (!payload || payload === "[DONE]") continue;
            try {
              decoder.handleEvent(JSON.parse(payload));
            } catch (err) {
              if (err instanceof Error && err.message.startsWith("Gemini Interactions:")) throw err;
              // Skip occasional non-JSON lines.
            }
          }
        }
      }
      if (buffer.trim()) {
        for (const payload of splitInteractionsSseData(buffer)) {
          if (!payload || payload === "[DONE]") continue;
          try {
            decoder.handleEvent(JSON.parse(payload));
          } catch (err) {
            if (err instanceof Error && err.message.startsWith("Gemini Interactions:")) throw err;
          }
        }
      }
      decoder.finish();
      const toolCalls = result.functionCalls.map((fc) => ({ id: fc.id, name: fc.name, arguments: JSON.stringify(fc.args ?? {}) }));
      return { text: result.textOut, usage: result.usage, toolCalls, replay: result };
    },
    encodeNextTurn(result, toolResults) {
      const round = result.replay as InteractionsStreamRoundResult;
      // Stateless replay: append this round's replay steps and function_result steps to input.
      const resultSteps = toolResults.map(({ call, output }) => ({
        type: "function_result",
        call_id: call.id,
        name: call.name,
        result: [{ type: "text", text: toolResultTextForApi({ output }) || " " }],
      }));
      input = [...input, ...round.replaySteps, ...resultSteps];
      return { ...body, input };
    },
    logResponseBody(result) {
      return textBody((result.replay as InteractionsStreamRoundResult).raw);
    },
    joinTextWithNewline: true,
    toolCardsCreatedInStream: true,
    finishReasoningOnFinal: true,
    exhaustedError: "Too many consecutive Gemini Interactions tool calls without final assistant content",
    appendSteeringUserTurns: (requestBody, texts) => {
      const steps = [...(Array.isArray(requestBody.input) ? requestBody.input : [])] as Array<Record<string, JsonValue>>;
      steps.push({ type: "user_input", content: [{ type: "text", text: texts.join("\n\n") }] });
      return { ...requestBody, input: steps };
    },
  };
  return runStreamingToolLoop(adapter, { ...body, input, store: false }, assistant, signal, hooks);
}

/** Extract data: payload from a single SSE frame. */
function splitInteractionsSseData(text: string): string[] {
  return text
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter(Boolean);
}
