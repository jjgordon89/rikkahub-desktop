// inference-engine/tool-loop.ts — Unified streaming tool loop skeleton (P1-5)
//
// Absorbs the shared loop across OpenAI/Claude/Google providers: round progression (MAX_TOOL_STEPS),
// abort checks, fetch with header timeout, request logging, usage merging, text accumulation,
// tool-card creation, approval pre-scan bail, tool execution dispatch, optional non-stream fallback.
// Provider-specific differences are injected via ProviderRoundAdapter.
import type { Assistant, Message, Provider } from "../foundation/types";
import { initialApprovalState } from "../tools/approval";
import { toolExecutionErrorPayload } from "../tools/format";
import { finishReasoningParts } from "./parts";
import type { StreamHooksWithSink, ToolCall, ToolDispatchContext, ToolResult } from "./events";
import type { ToolOutputEntry, ToolPart } from "../foundation/types";
import { jsonBody, textBody } from "../model-providers";
import { addLog } from "../api/logs";
import { touchStream } from "../api/sse";
import { isRecord } from "../foundation/utils";

// Usage merge semantics (aligned with Android Usage.merge): overwrite only when incoming value > 0,
// preserving known values (e.g. cachedTokens, contextLimit) across partial trailing usage chunks.
export function mergeTokenUsage(prev: Message["usage"], next: Message["usage"]): Message["usage"] {
  if (!next || typeof next !== "object") return prev;
  if (!prev || typeof prev !== "object") return next;
  const prevRec = prev as Record<string, unknown>;
  const nextRec = next as Record<string, unknown>;
  const pick = (key: string) => {
    const value = Number(nextRec[key] ?? 0);
    return value > 0 ? value : Number(prevRec[key] ?? 0) || 0;
  };
  const contextLimit = nextRec.contextLimit !== undefined ? nextRec.contextLimit : prevRec.contextLimit;
  // generationMs is monotonically cumulative across rounds, so pick(>0) always keeps the latest total.
  const generationMs = pick("generationMs");
  return {
    promptTokens: pick("promptTokens"),
    completionTokens: pick("completionTokens"),
    totalTokens: pick("totalTokens"),
    cachedTokens: pick("cachedTokens"),
    ...(contextLimit !== undefined ? { contextLimit: contextLimit as number | null } : {}),
    ...(generationMs > 0 ? { generationMs } : {}),
  };
}

export const MAX_TOOL_STEPS = 256;

// R3-1: Idle watchdog budget for main chat streams to prevent reader.read() hanging indefinitely.
export const STREAM_IDLE_TIMEOUT_MS = 120_000;

// R3-1: Header timeout + external signal bridge shared across all providers; cleaned up once headers arrive.
async function fetchRoundWithHeaderTimeout(
  adapter: ProviderRoundAdapter,
  requestBody: Record<string, unknown>,
  round: number,
  externalSignal: AbortSignal | undefined,
  nonStream: boolean,
): Promise<Response> {
  const timeoutMs = adapter.headerTimeoutMs(requestBody, nonStream);
  if (timeoutMs <= 0) return adapter.fetchRound(requestBody, round, externalSignal, nonStream);
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | null = null;
  let abortHandler: (() => void) | null = null;
  const cleanup = () => {
    if (timeout) clearTimeout(timeout);
    if (externalSignal && abortHandler) externalSignal.removeEventListener("abort", abortHandler);
  };
  if (externalSignal) {
    abortHandler = () => controller.abort(externalSignal.reason);
    if (externalSignal.aborted) controller.abort(externalSignal.reason);
    else externalSignal.addEventListener("abort", abortHandler, { once: true });
  }
  timeout = setTimeout(
    () => controller.abort(new Error(`Response header timeout: no upstream response within ${Math.round(timeoutMs / 1000)}s`)),
    timeoutMs,
  );
  return adapter.fetchRound(requestBody, round, controller.signal, nonStream).finally(cleanup);
}

export function toolCallContext(hooks?: StreamHooksWithSink): ToolDispatchContext | undefined {
  if (!hooks?.conversation) return undefined;
  return {
    conversationId: hooks.conversation.id,
    conversationTitle: hooks.conversation.title || undefined,
    messageNodeId: hooks.node?.id,
    executeTool: hooks.executeTool,
  };
}

/** Normalized tool call (unifies tool_use / functionCall / toolCalls across providers). */
export interface NormalizedToolCall {
  id: string;
  name: string;
  /** JSON string (aligned with OpenAI function.arguments; Claude/Google object args are serialized by adapter). */
  arguments: string;
}

/** Parsed single-round result. replay is adapter-private state passed verbatim to encodeNextTurn. */
export interface RoundResult {
  text: string;
  usage?: Message["usage"];
  toolCalls: NormalizedToolCall[];
  replay: unknown;
}

export interface ExecutedToolResult {
  call: NormalizedToolCall;
  output: ToolOutputEntry[];
}

export interface ProviderRoundAdapter {
  providerItem: Provider;
  /** URL field for request logs. */
  logUrl: string;
  /** requestHeaders field for request logs. */
  logHeaders: Record<string, string>;
  /** Execute a single round request with the skeleton-bridged abort signal. */
  fetchRound(requestBody: Record<string, unknown>, round: number, signal: AbortSignal | undefined, nonStream?: boolean): Promise<Response>;
  /** Response header timeout budget in ms (0 disables); unified at 600s across providers. */
  headerTimeoutMs(requestBody: Record<string, unknown>, nonStream?: boolean): number;
  /** Read and parse a single round response, emitting deltas via hooks/sink (handles nonStream JSON too). */
  readRound(response: Response, signal: AbortSignal | undefined, nonStream?: boolean): Promise<RoundResult>;
  /** Encode next-round request body: replay assistant turn + tool results in provider-specific format. */
  encodeNextTurn(result: RoundResult, toolResults: ExecutedToolResult[]): Record<string, unknown>;
  /** Response log payload for a successful round. */
  logResponseBody(result: RoundResult): string;
  /** Whether to join accumulated text with newlines (Claude/Google: true; OpenAI: false). */
  joinTextWithNewline: boolean;
  /** Whether tool cards are created during streaming (Claude/Google: true; OpenAI: false). */
  toolCardsCreatedInStream: boolean;
  /** Finalization hook before returning when no tool calls remain (e.g. finishReasoningParts). */
  finishReasoningOnFinal: boolean;
  /** Error message when MAX_TOOL_STEPS is exceeded. */
  exhaustedError: string;
  /** Steering injection: encode mid-generation user messages as provider-specific user turns before next fetch. */
  appendSteeringUserTurns?(body: Record<string, unknown>, texts: string[]): Record<string, unknown>;
  /** Transform request body for non-streaming mode when assistant.streamOutput is disabled. */
  makeNonStreamBody?(body: Record<string, unknown>): Record<string, unknown>;
  /** Optional fallback to non-streaming retry on stream failure (OpenAI only). */
  nonStreamFallback?: {
    makeBody(body: Record<string, unknown>): Record<string, unknown>;
    /** Error prefix when fetch itself fails. */
    connectHint: string;
    /** Error prefix when stream reading is interrupted. */
    interruptHint: string;
  };
}

function logRound(
  adapter: ProviderRoundAdapter,
  round: number,
  startedAt: number,
  requestBody: Record<string, unknown>,
  fields: { ok: boolean; status: number; responseHeaders?: Record<string, string>; responseBody: string; error?: string },
): void {
  addLog({
    providerId: adapter.providerItem.id,
    providerName: adapter.providerItem.name,
    url: adapter.logUrl,
    ok: fields.ok,
    status: fields.status,
    kind: round === 0 ? "provider:chat:stream" : "provider:chat:tool_result:stream",
    durationMs: Date.now() - startedAt,
    method: "POST",
    requestHeaders: adapter.logHeaders,
    ...(fields.responseHeaders ? { responseHeaders: fields.responseHeaders } : {}),
    requestBody: jsonBody(requestBody),
    responseBody: fields.responseBody,
    ...(fields.error !== undefined ? { error: fields.error } : {}),
  });
}

/** Unified streaming tool loop. Returns final assistant text. */
export async function runStreamingToolLoop(
  adapter: ProviderRoundAdapter,
  initialBody: Record<string, unknown>,
  assistant: Assistant,
  signal: AbortSignal | undefined,
  hooks: StreamHooksWithSink,
): Promise<string> {
  let currentBody = initialBody;
  let allContent = "";
  let forceNonStream = false;
  // Cumulative pure generation duration (usage.generationMs) across successful rounds, excluding tool execution/approval and failed retries.
  let generationMs = 0;
  // When assistant streamOutput is disabled, use non-streaming requests from round 0 (disables nonStreamFallback).
  const userNonStream = assistant.streamOutput === false && adapter.makeNonStreamBody != null;

  // Steering round boundary: drain pending mid-generation user messages and append them via adapter.
  // Returns true if messages were injected and the loop should continue.
  const absorbSteering = (result: RoundResult, toolResults: ExecutedToolResult[]): boolean => {
    if (!adapter.appendSteeringUserTurns) return false;
    const steerTexts = hooks.onSteerBoundary?.() ?? [];
    if (steerTexts.length === 0) return false;
    currentBody = adapter.appendSteeringUserTurns(adapter.encodeNextTurn(result, toolResults), steerTexts);
    allContent = "";
    generationMs = 0;
    return true;
  };

  for (let round = 0; round < MAX_TOOL_STEPS; round += 1) {
    if (signal?.aborted) throw new DOMException("Generation stopped", "AbortError");
    const roundStarted = Date.now();
    const nonStreamRound = userNonStream || (forceNonStream && adapter.nonStreamFallback != null);
    const requestBody = userNonStream
      ? adapter.makeNonStreamBody!(currentBody)
      : forceNonStream && adapter.nonStreamFallback
        ? adapter.nonStreamFallback.makeBody(currentBody)
        : currentBody;

    let response: Response;
    try {
      response = await fetchRoundWithHeaderTimeout(adapter, requestBody, round, signal, nonStreamRound);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      logRound(adapter, round, roundStarted, requestBody, { ok: false, status: 0, responseBody: "", error: detail });
      if (adapter.nonStreamFallback && !forceNonStream && !userNonStream && !signal?.aborted) {
        forceNonStream = true;
        hooks.sink?.({ kind: "reasoning_delta", text: `${adapter.nonStreamFallback.connectHint} ${detail}` });
        round -= 1;
        continue;
      }
      throw err;
    }

    if (!response.ok) {
      const text = await response.text();
      logRound(adapter, round, roundStarted, requestBody, {
        ok: false,
        status: response.status,
        responseHeaders: Object.fromEntries(response.headers.entries()),
        responseBody: textBody(text),
        error: textBody(text),
      });
      throw new Error(`${adapter.providerItem.name} ${response.status}: ${text.slice(0, 500)}`);
    }

    let result: RoundResult;
    try {
      result = await adapter.readRound(response, signal, nonStreamRound);
    } catch (err) {
      logRound(adapter, round, roundStarted, requestBody, {
        ok: false,
        status: response.status,
        responseHeaders: Object.fromEntries(response.headers.entries()),
        responseBody: "",
        error: err instanceof Error ? err.message : String(err),
      });
      if (adapter.nonStreamFallback && !forceNonStream && !userNonStream && !signal?.aborted) {
        forceNonStream = true;
        hooks.sink?.({ kind: "reasoning_delta", text: adapter.nonStreamFallback.interruptHint });
        round -= 1;
        continue;
      }
      throw err;
    }

    generationMs += Date.now() - roundStarted;
    if (hooks.message) {
      // Always sink cumulative generationMs even when upstream omits usage; mergeTokenUsage preserves known token counts.
      const roundUsage = result.usage && typeof result.usage === "object" && !Array.isArray(result.usage) ? result.usage : {};
      const usagePayload = {
        promptTokens: 0,
        completionTokens: 0,
        cachedTokens: 0,
        totalTokens: 0,
        ...roundUsage,
        generationMs,
      };
      if (hooks.sink) hooks.sink({ kind: "usage", usage: usagePayload });
      else hooks.message.usage = mergeTokenUsage(hooks.message.usage, usagePayload);
    }

    logRound(adapter, round, roundStarted, requestBody, {
      ok: true,
      status: response.status,
      responseHeaders: Object.fromEntries(response.headers.entries()),
      responseBody: adapter.logResponseBody(result),
    });

    if (adapter.joinTextWithNewline) {
      if (result.text) allContent += `${allContent ? "\n" : ""}${result.text}`;
    } else {
      allContent += result.text;
    }

    // R3-4: Check abort after reading stream so stopping right before tool dispatch does not execute tools.
    if (signal?.aborted) throw new DOMException("Generation stopped", "AbortError");

    if (result.toolCalls.length === 0) {
      if (adapter.finishReasoningOnFinal) finishReasoningParts(hooks.message!);
      // Final round is also a steering boundary: if pending user input exists, replay assistant turn and continue.
      if (absorbSteering(result, [])) {
        round -= 1; // user-triggered steering does not consume tool round budget
        continue;
      }
      return allContent.trim() || "(empty response)";
    }

    // Approval pre-scan: if any tool in the batch requires approval, defer the entire batch.
    const approvalByCall = new Map(
      result.toolCalls.map((call) => [call.id, initialApprovalState(call.name, assistant, hooks.conversation, call.arguments)] as const),
    );
    const hasPendingInBatch = [...approvalByCall.values()].some((state) => state.type === "pending");
    // Sync final pending approval state for providers that created tool cards before args arrived.
    if (adapter.toolCardsCreatedInStream && hooks.message) {
      for (const call of result.toolCalls) {
        const finalState = approvalByCall.get(call.id)!;
        if (finalState.type !== "pending") continue;
        if (hooks.sink) {
          hooks.sink({ kind: "tool_approval_updated", toolCallId: call.id, approvalState: finalState });
        } else {
          hooks.message.parts = hooks.message.parts.map((part) => {
            if (!isRecord(part) || part.type !== "tool" || part.toolCallId !== call.id) return part;
            const current = isRecord(part.approvalState) ? String(part.approvalState.type ?? "") : "";
            return current === "auto" || current === "pending" ? { ...part, approvalState: finalState } : part;
          });
        }
      }
      if (hasPendingInBatch) touchStream(hooks);
    }
    const dispatchCtx = toolCallContext(hooks);
    const toolResults: ExecutedToolResult[] = [];

    for (const call of result.toolCalls) {
      // R3-4: Check abort before each tool execution so stopping halts remaining side effects.
      if (signal?.aborted) throw new DOMException("Generation stopped", "AbortError");
      if (!adapter.toolCardsCreatedInStream && hooks.message) {
        // For providers that do not create cards during streaming (OpenAI), create them here.
        const toolPart: ToolPart = {
          type: "tool",
          toolCallId: call.id,
          toolName: call.name,
          input: call.arguments,
          output: [],
          // Args are complete here; use final approval state (including reason).
          approvalState: approvalByCall.get(call.id) ?? initialApprovalState(call.name, assistant, hooks.conversation, call.arguments),
        };
        finishReasoningParts(hooks.message);
        hooks.sink?.({
          kind: "tool_call_created",
          toolCallId: toolPart.toolCallId,
          toolName: toolPart.toolName,
          input: String(toolPart.input),
          approvalState: toolPart.approvalState,
        });
        touchStream(hooks);
      }
      if (hasPendingInBatch) continue;

      const toolCall: ToolCall = { id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } };
      let toolResult: ToolResult;
      try {
        toolResult = await dispatchCtx!.executeTool!(toolCall, dispatchCtx);
      } catch (err) {
        toolResult = { output: [toolExecutionErrorPayload(err)] };
      }
      const outputParts = toolResult.output;
      if (hooks.message) {
        if (hooks.sink) {
          hooks.sink({ kind: "tool_result", toolCallId: call.id, output: outputParts });
        } else {
          hooks.message.parts = hooks.message.parts.map((part) => {
            if (!isRecord(part) || part.type !== "tool" || part.toolCallId !== call.id) return part;
            return { ...part, input: call.arguments, output: outputParts };
          });
          touchStream(hooks);
        }
      }
      toolResults.push({ call, output: outputParts });
    }

    if (hasPendingInBatch) {
      return allContent.trim() || "";
    }

    // Tool round boundary: inject pending steering messages after all tool results.
    if (!absorbSteering(result, toolResults)) currentBody = adapter.encodeNextTurn(result, toolResults);
  }

  throw new Error(adapter.exhaustedError);
}

