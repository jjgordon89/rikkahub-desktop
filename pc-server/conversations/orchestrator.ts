// conversations/orchestrator.ts — Conversation generation orchestration (provider dispatch, streaming tool loop, main pipeline, and finalization)
// Rule: moved from server.ts (Phase 5.3g); inference engines are decoupled via GenerationEvent sink.

import type { ApiMessage, Assistant, Conversation, JsonValue, Message, MessageNode, Model, Provider, ToolPendingOutput } from "../foundation/types";
import { bumpAnalyticsErrCount } from "../app-config/analytics";
import type { GenerationEventSink, GenerationTarget, StreamHooksWithSink, ToolExecutor } from "../inference-engine/events";
import { id, isRecord, message, textFromParts } from "../foundation/utils";
import { classifyProxyError } from "../foundation/net";
import { classifyContextOverflowError, classifyOAuthCredentialError, classifyOutputCapError, classifyRateLimitError } from "../inference-engine/provider-errors";
import { state } from "../persistence/json-store";
import { addLog } from "../api/logs";
import { broadcastConversation, broadcastEngineStatus, broadcastList, broadcastNodeUpdate, touchStream } from "../api/sse";
import { applyCustomBody, applyRequestHeaders, findModel } from "../model-providers";
import { resolveProviderAuthForProvider, applyShaping } from "../model-providers/auth";
import { endpointFor } from "../model-providers/checks";
import { openAiMaxTokensField, reasoningLevelNormalized } from "../model-providers/request-dialect";
import {
  claudeCacheControlEphemeral,
  claudeMessagesFromApiMessages,
  claudeSystemContent,
  claudeThinkingPayload,
  claudeToolsFromOpenAiTools,
  chatCompletionsWireMessages,
  hostOfProvider,
  isModelAllowTemperature,
  openAiChatCompletionsModalities,
  reasoningPayloadForProvider,
  responseApiBuiltInTools,
  responseApiFunctionTool,
  responseApiIncludeForProvider,
  responseApiReasoningForProvider,
  supportsAbility,
} from "../inference-engine/message-builder";
import {
  buildGoogleRequestBody,
  conversationAssistantHistoryParts,
  conversationMessagesForApi,
  conversationResponseApiInput,
  conversationResponseApiInstructions,
} from "../inference-engine/conversation-encoding";
import {
  fetchClaudeTextWithTools,
  fetchOpenAiText,
  fetchOpenAiTextStreaming,
  fetchText,
  modelsDevCache,
  streamClaudeChatWithTools,
  streamGoogleChatWithTools,
} from "../inference-engine/providers";
import { buildInteractionsRequestBody, streamInteractionsChatWithTools } from "../inference-engine/interactions";
import { contextWindowFor, requiredOutputCap } from "../model-providers/model-limits";
import {
  finishReasoningParts,
  finishToolParts,
  isEmptyAssistantPlaceholder,
  setMessageLoading,
  streamStartedMessages,
  stripLoadingPlaceholder,
} from "../inference-engine/parts";
import { createGenerationEventApplier } from "./generation-apply";
import { apiToolCallFromPart, toolExecutionErrorPayload, toolResultTextForApi } from "../tools/format";
import { conversationFunctionTools } from "../tools/bound";
import { executeToolCall, realizeToolResult, toolResultToParts } from "../tools/execution";
import type { WorkspaceRuntime } from "../workspace/runtime";
import {
  createEngineRegistry,
  resolveEngine,
  type EngineAdapter,
  type EngineCompactContext,
  type EngineCompactionResult,
  type EngineKind,
  type EngineRunContext,
} from "../engines";
import { MANUAL_COMPACT_KEEP_RECENT_TOKENS, runPiCompaction, runPiGeneration, type CapturedEngineCompaction } from "../pi-engine/runner";
import { mapProviderModelToPi } from "../pi-engine/model-bridge";
import { createPiWorkspaceTools } from "../pi-engine/workspace-tools";
import { createPiGeneralTools } from "../pi-engine/general-tools";
import { createPiSessionResources } from "../pi-engine/resources";
import { piPromptInputFromParts } from "../pi-engine/attachments";
import { effectiveEngineCompaction, type EngineCompactionRecord } from "../pi-engine/context-encoder";
import { encodableMessages, enrichMessages, applyTemplateToMessage } from "../inference-engine/message-enrichment";
import { applyOutputTransforms } from "../assistants";
import { TITLE_CHARACTER_LIMIT } from "../app-config/prompts";
import { flushConvDirtyNow, getConversation, getConversationsDb, markConversationRowDirty, markMessageNodeDirty, persistConversation, scheduleThrottledConvFlush, selectedConversationMessages } from "./index";
import { checkoutConversation, releaseConversation } from "./working-set";
import { conversationExistsInDb } from "./read-queries";
import { reportError } from "../observability/app-errors";
import { abortGeneration, abortReasonOf, awaitingApproval, compressing, generating } from "./generation-state";
import { deliverQueuedReply, holdMessageQueue, isQueueHeldByInterrupt, isQueuePaused, notifyQueuedGenerationDispatched, pauseMessageQueue, queueSnapshotFor, removeQueuedMessage, setOnQueuedGenerationDispatched, shiftNextQueued } from "./message-queue";
import { clearSteeringChannel, drainSteeringMessages } from "./steering-channel";
import {
  appendTextPart,
  canResumeToolExecution,
  ensureUsage,
  findAssistant,
  finishMessage,
  hasPendingToolApproval,
  hasResumableToolParts,
  toolApprovalType,
} from "./helpers";
import { generateSuggestionsForConversation, generateTitleForConversation, limitAuxiliaryText, markCompactionBoundary, modelExists, resolvePostGenerationModelIds, shouldAutoGenerateTitle } from "./auxiliary";

/** Config snapshot resolved once at generation entry (P1-4). Streaming spans multiple awaits;
 *  holding references from entry guarantees the generation reads a consistent settings generation. */
export interface GenerationSnapshot {
  assistant: Assistant;
  provider: Provider;
  model: Model;
}

/** Generation session handle managing steer-boundary node splitting (aligned with Codex transcript).
 *  Created once per generateAnswer. Initially targets ai_1; on steer boundary, retarget() rebinds
 *  subsequent streaming to a new continuation node ai_2 after the steer user node. Engines/adapters
 *  only see the read-only live view GenerationTarget. */
export interface GenerationSession extends GenerationTarget {
  retarget(next: { node: MessageNode; message: Message }): void;
}

function createGenerationSession(conversationId: string, initial: { node: MessageNode; message: Message }): GenerationSession {
  let node = initial.node;
  let message = initial.message;
  activeGenerationMessages.set(conversationId, message);
  return {
    get node() {
      return node;
    },
    get message() {
      return message;
    },
    retarget(next) {
      node = next.node;
      message = next.message;
      // Update ownership record on retarget so finalizeOutcome's takeover guard compares the active message.
      activeGenerationMessages.set(conversationId, message);
    },
  };
}

export async function callProvider(
  conversation: Conversation,
  signal?: AbortSignal,
  hooks?: StreamHooksWithSink,
  snapshot?: GenerationSnapshot,
) {
  const assistant = snapshot?.assistant ?? findAssistant(conversation.assistantId);
  const picked = snapshot
    ? { provider: snapshot.provider, model: snapshot.model }
    : findModel(assistant.chatModelId ?? state.settings.chatModelId);
  const providerItem = picked.provider;
  const selectedModel = picked.model.modelId === "auto" ? "gpt-4o-mini" : picked.model.modelId;
  // OAuth subscription providers: credentials live in server oauth (apiKey is empty); resolve via
  // resolveProviderAuthForProvider (may refresh under lock) and use resolvedCredentialHeaders.
  const resolvedAuth = await resolveProviderAuthForProvider(providerItem, { signal });
  const credentialHeaders = resolvedAuth.headers;
  // Build endpoint after auth resolution: subscription baseUrl may derive from credentials (e.g. Copilot proxy-ep).
  const url = endpointFor(providerItem, resolvedAuth.baseUrl);
  const headers = applyRequestHeaders({ "Content-Type": "application/json", ...credentialHeaders }, assistant, providerItem, picked.model, conversation.id);
  // Aligned with e63d017: includeHistoryReasoning applies only to OpenAI; claude/google always keep true.
  const includeHistoryReasoning =
    providerItem.type === "openai" ? providerItem.includeHistoryReasoning !== false : true;
  const messagesForApi = conversationMessagesForApi(conversation, assistant, includeHistoryReasoning);
  // Context for dynamic headers (consumed only by Copilot X-Initiator/Copilot-Vision-Request).
  const shapingContext = {
    lastMessageRole: messagesForApi[messagesForApi.length - 1]?.role,
    hasImages: messagesForApi.some(
      (m) => Array.isArray(m.content) && m.content.some((p) => p?.type === "image_url" || p?.type === "input_image"),
    ),
  };
  let body: Record<string, any>;
  // Subscription provider request shaping (§13.3): after body finalization, before applyCustomBody.
  const shaped = (draft: Record<string, any>) => {
    if (providerItem.authMode === "oauth" && providerItem.oauth) {
      applyShaping(providerItem.oauth.flow, headers, draft, providerItem.oauth.credential, shapingContext);
    }
    return draft;
  };

  if (providerItem.type === "google") {
    // issue10: Gemini auth uses x-goog-api-key header (matches Android non-Vertex and common relays).
    if (providerItem.authMode !== "oauth") headers["x-goog-api-key"] = providerItem.apiKey;
    const baseUrl = providerItem.baseUrl;
    // Interactions API toggle (Google provider-level, off by default -> generateContent).
    // Historical assistant turn signatures are read from persisted parts via conversationAssistantHistoryParts.
    if (providerItem.useInteractionsApi === true && hooks?.message != null) {
      const functionTools = supportsAbility(picked.model, "TOOL")
        ? conversationFunctionTools(assistant, picked.model)
        : [];
      body = buildInteractionsRequestBody(
        messagesForApi,
        conversationAssistantHistoryParts(conversation, assistant, messagesForApi),
        picked.model,
        assistant,
        functionTools,
      );
      return streamInteractionsChatWithTools(baseUrl, headers, selectedModel, applyCustomBody(shaped(body), assistant, picked.model), providerItem, assistant, signal, hooks);
    }
    body = buildGoogleRequestBody(messagesForApi, picked.model, assistant);
    const finalBody = applyCustomBody(shaped(body), assistant, picked.model);
    // Use SSE streaming + tool loop when hooks are provided; fall back to non-streaming for auxiliary calls.
    if (hooks?.message != null) {
      return streamGoogleChatWithTools(baseUrl, headers, selectedModel, finalBody, providerItem, assistant, signal, hooks);
    }
    const googleUrl = `${baseUrl.replace(/\/+$/, "")}/models/${selectedModel}:generateContent`;
    return fetchText(googleUrl, headers, finalBody, providerItem, (raw) => raw.candidates?.[0]?.content?.parts?.map((part: any) => part?.text ?? "").join("") ?? "", signal);
  }

  if (providerItem.type === "claude") {
    // Subscription (Kimi/Claude): OAuth injects Authorization: Bearer in credentialHeaders; apiKey uses x-api-key.
    if (providerItem.authMode !== "oauth") headers["x-api-key"] = providerItem.apiKey;
    headers["anthropic-version"] = "2023-06-01";
    const messages = messagesForApi;
    const systemContent = messages.find((item) => item.role === "system")?.content;
    const functionTools = supportsAbility(picked.model, "TOOL")
      ? conversationFunctionTools(assistant, picked.model)
      : [];
    const claudeTools = claudeToolsFromOpenAiTools(functionTools, providerItem);
    const normalizedReasoning = reasoningLevelNormalized(assistant.reasoningLevel);
    const reasoningActive = supportsAbility(picked.model, "REASONING") && normalizedReasoning !== "off";
    // Always stream when invoked from a conversation (hooks present). The streaming path handles
    // text + thinking + tool_use deltas live, matching Android (ClaudeProvider.streamText). The
    // non-streaming fallback only runs for auxiliary calls without hooks (title/translate, etc.).
    const canStream = hooks?.message != null;
    body = {
      model: selectedModel,
      // Output cap via requiredOutputCap (shared with workspace engine): assistant config > dialect registry >
      // endpoint-matched catalog limit (rejecting output>=context placeholders) > fallback. Required by Anthropic.
      max_tokens: requiredOutputCap(modelsDevCache, providerItem, picked.model.modelId, assistant.maxTokens),
      stream: canStream,
      system: claudeSystemContent(systemContent, providerItem),
      messages: claudeMessagesFromApiMessages(messages, providerItem),
      // Top-level cache_control: let Anthropic manage cache breakpoints automatically (aligned with Android ClaudeProvider.kt).
      ...(providerItem.promptCaching === true
        ? { cache_control: claudeCacheControlEphemeral(providerItem) }
        : {}),
      ...(assistant.temperature != null && !reasoningActive ? { temperature: assistant.temperature } : {}),
      ...(assistant.topP != null ? { top_p: assistant.topP } : {}),
      // thinking + output_config: DeepSeek over Claude format uses display:"raw" for raw reasoning
      ...claudeThinkingPayload(picked.model, assistant.reasoningLevel),
      ...(claudeTools.length ? { tools: claudeTools } : {}),
    };
    if (canStream) {
      return streamClaudeChatWithTools(url, headers, applyCustomBody(shaped(body), assistant, picked.model), providerItem, assistant, signal, hooks!);
    }
    return fetchClaudeTextWithTools(url, headers, applyCustomBody(shaped(body), assistant, picked.model), providerItem, assistant, signal, hooks);
  }

  if (providerItem.authMode !== "oauth") headers.Authorization = `Bearer ${providerItem.apiKey}`;
  // §7.4 (aligned with Android ChatCompletionsAPI.kt:262): OpenRouter accepts session_id in the
  // chat-completions body for upstream instance affinity and prefix-cache hits.
  const openRouterSessionId =
    hostOfProvider(providerItem) === "openrouter.ai" ? conversation.id : undefined;
  if (providerItem.useResponseApi) {
    const functionTools = supportsAbility(picked.model, "TOOL") ? conversationFunctionTools(assistant, picked.model) : [];
    const builtInTools = responseApiBuiltInTools(picked.model);
    const systemContent = conversationResponseApiInstructions(conversation, assistant);
    const reasoning = responseApiReasoningForProvider(providerItem, picked.model, assistant.reasoningLevel);
    const include = responseApiIncludeForProvider(providerItem, picked.model);
    body = {
      model: selectedModel,
      stream: false,
      store: false,
      ...(systemContent ? { instructions: systemContent } : {}),
      input: conversationResponseApiInput(conversation, assistant),
      ...(isModelAllowTemperature(picked.model) ? { temperature: assistant.temperature ?? undefined } : {}),
      ...(isModelAllowTemperature(picked.model) ? { top_p: assistant.topP ?? undefined } : {}),
      ...(assistant.maxTokens != null ? { max_output_tokens: assistant.maxTokens } : {}),
      ...(reasoning ? { reasoning } : {}),
      ...(include ? { include } : {}),
      ...(providerItem.promptCacheKey === true ? { prompt_cache_key: conversation.id } : {}),
      tools: [
        ...functionTools.map(responseApiFunctionTool),
        ...builtInTools,
      ].filter(Boolean),
    };
    if (!body.tools.length) delete body.tools;
    // Subscription shaping: Codex requires reasoning.encrypted_content and rejects max_output_tokens.
    return fetchText(url, headers, applyCustomBody(shaped(body), assistant, picked.model), providerItem, (raw) => raw.output_text ?? raw.output?.flatMap((item: any) => item.content ?? []).map((item: any) => item.text ?? "").join("\n"), signal);
  }
  const tools = supportsAbility(picked.model, "TOOL") ? conversationFunctionTools(assistant, picked.model) : [];
  body = {
    model: selectedModel,
    // Strip internal tool message fields (name/_rikkahub_tool_output_parts) before sending chat-completions.
    messages: chatCompletionsWireMessages(messagesForApi),
    temperature: isModelAllowTemperature(picked.model) ? assistant.temperature ?? undefined : undefined,
    top_p: isModelAllowTemperature(picked.model) ? assistant.topP ?? undefined : undefined,
    // Output-cap wire field via request-dialect: max_completion_tokens for official OpenAI, max_tokens otherwise.
    ...(assistant.maxTokens != null ? { [openAiMaxTokensField(hostOfProvider(providerItem))]: assistant.maxTokens } : {}),
    ...(providerItem.type === "openai" ? { modalities: openAiChatCompletionsModalities(picked.model, providerItem) } : {}),
    ...reasoningPayloadForProvider(providerItem, picked.model, assistant.reasoningLevel),
    tools: tools.length ? tools : undefined,
    tool_choice: tools.length ? "auto" : undefined,
    ...(providerItem.promptCacheKey === true ? { prompt_cache_key: conversation.id } : {}),
    ...(openRouterSessionId ? { session_id: openRouterSessionId } : {}),
  };
  return fetchOpenAiText(url, headers, applyCustomBody(shaped(body), assistant, picked.model), providerItem, assistant, signal, hooks);
}

export async function callProviderStreaming(
  conversation: Conversation,
  target: GenerationTarget,
  ctx: { signal?: AbortSignal; sink: GenerationEventSink; executeTool: ToolExecutor; snapshot?: GenerationSnapshot; onSteerBoundary?: () => string[] },
): Promise<string> {
  const assistant = ctx.snapshot?.assistant ?? findAssistant(conversation.assistantId);
  const picked = ctx.snapshot
    ? { provider: ctx.snapshot.provider, model: ctx.snapshot.model }
    : findModel(assistant.chatModelId ?? state.settings.chatModelId);
  const providerItem = picked.provider;
  const selectedModel = picked.model.modelId === "auto" ? "gpt-4o-mini" : picked.model.modelId;
  // OAuth subscription providers: resolve credentials first (may refresh under lock); Authorization comes from credentialHeaders.
  const resolvedAuth = await resolveProviderAuthForProvider(providerItem, { signal: ctx.signal });
  // Build endpoint after auth resolution: subscription baseUrl may derive from credentials (e.g. Copilot proxy-ep).
  const url = endpointFor(providerItem, resolvedAuth.baseUrl);
  const headers = applyRequestHeaders(
    { "Content-Type": "application/json", ...resolvedAuth.headers },
    assistant,
    providerItem,
    picked.model,
    conversation.id,
  );
  const openRouterSessionId =
    hostOfProvider(providerItem) === "openrouter.ai" ? conversation.id : undefined;
  const messagesForApi = conversationMessagesForApi(
    conversation,
    assistant,
    // Aligned with e63d017: only OpenAI providers respect includeHistoryReasoning (default true).
    providerItem.type === "openai" ? providerItem.includeHistoryReasoning !== false : true,
  );
  const tools = supportsAbility(picked.model, "TOOL") ? conversationFunctionTools(assistant, picked.model) : [];
  // Context for dynamic headers (consumed only by Copilot X-Initiator/Copilot-Vision-Request).
  const shapingContext = {
    lastMessageRole: messagesForApi[messagesForApi.length - 1]?.role,
    hasImages: messagesForApi.some(
      (m) => Array.isArray(m.content) && m.content.some((p) => p?.type === "image_url" || p?.type === "input_image"),
    ),
  };
  // Subscription provider request shaping (§13.3): after body finalization, before applyCustomBody.
  const shaped = (draft: Record<string, any>) => {
    if (providerItem.authMode === "oauth" && providerItem.oauth) {
      applyShaping(providerItem.oauth.flow, headers, draft, providerItem.oauth.credential, shapingContext);
    }
    return draft;
  };
  // hooks.message/node are live views so reads/writes follow steer-boundary retargeting; do not cache them.
  const hooks: StreamHooksWithSink = {
    get message() {
      return target.message;
    },
    get node() {
      return target.node;
    },
    conversation,
    sink: ctx.sink,
    executeTool: ctx.executeTool,
    // Pass steering boundary callback straight through to the tool loop; engine layer stays side-effect free.
    onSteerBoundary: ctx.onSteerBoundary,
  };
  if (providerItem.type !== "openai") {
    // Forward resolved config snapshot so claude/google and openai paths read the same settings generation
    return callProvider(conversation, ctx.signal, hooks, { assistant, provider: picked.provider, model: picked.model });
  }
  if (providerItem.useResponseApi) {
    const responseTools = [
      ...tools.map(responseApiFunctionTool),
      ...responseApiBuiltInTools(picked.model),
    ];
    const systemContent = conversationResponseApiInstructions(conversation, assistant);
    const reasoning = responseApiReasoningForProvider(providerItem, picked.model, assistant.reasoningLevel);
    const include = responseApiIncludeForProvider(providerItem, picked.model);
    const body = applyCustomBody(shaped({
      model: selectedModel,
      stream: true,
      store: false,
      ...(systemContent ? { instructions: systemContent } : {}),
      input: conversationResponseApiInput(conversation, assistant),
      ...(isModelAllowTemperature(picked.model) ? { temperature: assistant.temperature ?? undefined } : {}),
      ...(isModelAllowTemperature(picked.model) ? { top_p: assistant.topP ?? undefined } : {}),
      ...(assistant.maxTokens != null ? { max_output_tokens: assistant.maxTokens } : {}),
      ...(reasoning ? { reasoning } : {}),
      ...(include ? { include } : {}),
      ...(providerItem.promptCacheKey === true ? { prompt_cache_key: conversation.id } : {}),
      tools: responseTools.length ? responseTools : undefined,
    }), assistant, picked.model);
    // Subscription shaping: Codex requires reasoning.encrypted_content and rejects max_output_tokens.
    return fetchOpenAiTextStreaming(url, headers, body, providerItem, assistant, hooks, ctx.signal);
  }
  const body = applyCustomBody(shaped({
    model: selectedModel,
    // Same as non-streaming: strip internal tool message fields before sending.
    messages: chatCompletionsWireMessages(messagesForApi),
    temperature: isModelAllowTemperature(picked.model) ? assistant.temperature ?? undefined : undefined,
    top_p: isModelAllowTemperature(picked.model) ? assistant.topP ?? undefined : undefined,
    // Output-cap wire field via request-dialect (same as non-streaming path).
    ...(assistant.maxTokens != null ? { [openAiMaxTokensField(hostOfProvider(providerItem))]: assistant.maxTokens } : {}),
    ...(providerItem.type === "openai" ? { modalities: openAiChatCompletionsModalities(picked.model, providerItem) } : {}),
    ...reasoningPayloadForProvider(providerItem, picked.model, assistant.reasoningLevel),
    tools: tools.length ? tools : undefined,
    tool_choice: tools.length ? "auto" : undefined,
    ...(providerItem.promptCacheKey === true ? { prompt_cache_key: conversation.id } : {}),
    ...(openRouterSessionId ? { session_id: openRouterSessionId } : {}),
    stream: true,
    stream_options: hostOfProvider(providerItem) === "api.mistral.ai" ? undefined : { include_usage: true },
  }), assistant, picked.model);
  return fetchOpenAiTextStreaming(url, headers, body, providerItem, assistant, hooks, ctx.signal);
}

export async function executeApprovedToolPart(
  part: Record<string, JsonValue>,
  assistant: Assistant,
  context?: { conversationId?: string; messageNodeId?: string; signal?: AbortSignal },
) {
  const approvalType = toolApprovalType(part);
  if (approvalType === "answered") return String((part.approvalState as Record<string, JsonValue>)?.answer ?? "");
  if (approvalType === "denied") {
    const reason = String((part.approvalState as Record<string, JsonValue>)?.reason ?? "").trim() || "No reason provided";
    return { error: `Tool execution denied by user. Reason: ${reason}` };
  }
  // Reaching here means explicit user approval: userApproved is the consent gate for dangerous commands.
  return executeToolCall(apiToolCallFromPart(part), assistant, { ...context, userApproved: true });
}

export async function resumeApprovedToolParts(
  conversation: Conversation,
  assistant: Assistant,
  assistantMessage: Message,
  assistantNode: MessageNode,
  useResponseInput: boolean,
  signal?: AbortSignal,
) {
  const toolMessages: ApiMessage[] = [];
  let changed = false;
  for (const part of assistantMessage.parts) {
    if (!isRecord(part) || part.type !== "tool") continue;
    if (Array.isArray(part.output) && part.output.length > 0) continue;
    if (!canResumeToolExecution(part)) continue;
    let toolResult: unknown;
    try {
      toolResult = await executeApprovedToolPart(part, assistant, {
        conversationId: conversation.id,
        messageNodeId: assistantNode.id,
        signal,
      });
    } catch (err) {
      toolResult = toolExecutionErrorPayload(err);
    }
    const normalized = await toolResultToParts(toolResult);
    part.output = await realizeToolResult(normalized);
    changed = true;
    toolMessages.push(
      useResponseInput
        ? { type: "function_call_output", call_id: String(part.toolCallId ?? ""), output: toolResultTextForApi(part) }
        : { role: "tool", tool_call_id: String(part.toolCallId ?? ""), content: toolResultTextForApi(part) },
    );
  }
  if (changed) {
    // #59: approval-resume writes output directly without applier; finishToolParts fills terminal timestamps.
    finishToolParts(assistantMessage);
    conversation.updateAt = Date.now();
    touchStream({ message: assistantMessage, conversation, node: assistantNode });
  }
  return toolMessages;
}

function cloneConversation(conversation: Conversation): Conversation {
  return JSON.parse(JSON.stringify(conversation)) as Conversation;
}

// Batch 6 G2: tracks the active message per conversation so an aborted old stream does not mutate
// a placeholder message reused by the takeover stream.
const activeGenerationMessages = new Map<string, Message>();

function completeConversationGeneration(conversationId: string, controller: AbortController) {
  const current = generating.get(conversationId);
  if (current !== controller) {
    // Taken over by a new controller: keep ownership. If cleared externally (stop/delete), drop stale ref.
    if (!current) activeGenerationMessages.delete(conversationId);
    return;
  }
  generating.delete(conversationId);
  activeGenerationMessages.delete(conversationId);
  // The generating Map drives the sidebar's per-conversation streaming indicator
  // (rendered via the conversations-list SSE). Now that broadcastNodeUpdateNow no
  // longer pings the list on every chunk (see comment at api/sse.ts scheduleNodeBroadcast), we have
  // to explicitly refresh on the false→true and true→false transitions so the
  // indicator turns on/off. Caller `generateAnswer` calls broadcastConversation
  // at start which already touches broadcastList, and we cover the end transition
  // right here.
  broadcastList();
  // 1.2.6: on stream end, reconcile live DB (flush dirty flags + persistConversation) to align nodes
  // and remove orphans. Skips if the conversation was concurrently deleted.
  flushConvDirtyNow();
  const conv = getConversation(conversationId);
  if (conv) persistConversation(conv);
}

function conversationStillExists(conversationId: string) {
  // DB-first Batch 1: query live DB directly (new conversations persist immediately).
  const db = getConversationsDb();
  return db ? conversationExistsInDb(db, conversationId) : false;
}

/** Queue snapshot changed -> broadcast conversation SSE update (low-frequency, bypasses frame batching). */
function broadcastQueueState(conversationId: string) {
  const conv = getConversation(conversationId);
  if (conv) broadcastConversation(conv);
}

/**
 * Steering turn boundary (aligned with Codex pending_input): called just before building the next
 * model request. Drains valid queued steering items, closes/removes the current assistant node,
 * persists steer user nodes (with `steered` annotation), removes them from the FIFO queue, opens a
 * new continuation assistant node via session.retarget(), and returns their texts for encoding.
 * Invariant: non-empty return iff a node split occurred.
 */
function steerBoundary(conversationId: string, session: GenerationSession): string[] {
  const conversation = getConversation(conversationId);
  if (!conversation) return [];
  const taken = drainSteeringMessages(conversationId, (itemId) => queueSnapshotFor(conversationId)?.items.some((it) => it.id === itemId) ?? false);
  if (taken.length === 0) return [];

  // 1) Finalize or drop current assistant node (drop empty placeholder to avoid blank bubbles).
  const prevMessage = session.message;
  const nodeIndex = conversation.messages.findIndex((n) => n.id === session.node.id);
  if (nodeIndex >= 0) {
    if (isEmptyAssistantPlaceholder(prevMessage)) {
      conversation.messages.splice(nodeIndex, 1);
    } else {
      // Finalize ai_1 as a completed reply before the steer user node.
      finishReasoningParts(prevMessage);
      stripLoadingPlaceholder(prevMessage);
      prevMessage.finishedAt = new Date().toISOString();
    }
  }

  // 2) Persist steer user nodes with optional `steered` annotation (stripped on Android export).
  const texts: string[] = [];
  for (const item of taken) {
    const userMessage = message("USER", item.parts.map((p) => ({ ...p })));
    userMessage.annotations.push({ type: "steered" });
    const userNode = { id: id(), messages: [userMessage], selectIndex: 0 };
    conversation.messages.push(userNode);
    texts.push(textFromParts(item.parts));
    removeQueuedMessage(conversationId, item.id);
  }

  // 3) Open a single continuation assistant node ai_2 with a loading placeholder.
  const continuationMessage = message("ASSISTANT", [], prevMessage.modelId);
  continuationMessage.finishedAt = null; // new node enters generating state
  continuationMessage.annotations = [];
  setMessageLoading(continuationMessage);
  const continuationNode: MessageNode = { id: id(), messages: [continuationMessage], selectIndex: 0 };
  conversation.messages.push(continuationNode);

  conversation.chatSuggestions = [];
  conversation.updateAt = Date.now();
  persistConversation(conversation);
  broadcastConversation(conversation);
  broadcastQueueState(conversationId);

  // 4) Retarget: all subsequent sink events land in ai_2 transparently.
  session.retarget({ node: continuationNode, message: continuationMessage });
  return texts;
}

/** Core head-of-queue dispatch (precondition: caller verified idle and not paused). */
function dispatchQueuedHead(conversationId: string) {
  const conversation = getConversation(conversationId);
  if (!conversation) return;
  const next = shiftNextQueued(conversationId);
  if (!next) return;
  // Persist head user message into history (regex transforms already applied on enqueue) and start generation.
  const userMessage = message("USER", next.parts.map((p) => ({ ...p })));
  const userNode = { id: id(), messages: [userMessage], selectIndex: 0 };
  conversation.messages.push(userNode);
  conversation.chatSuggestions = [];
  conversation.updateAt = Date.now();
  persistConversation(conversation);
  broadcastConversation(conversation);
  // Queue shrunk by one; broadcast update immediately.
  broadcastQueueState(conversationId);
  // Voice mode reply channel: record source queued item ID (active only for waitingReply items).
  notifyQueuedGenerationDispatched(conversationId, next);
  // Start next generation (previous stream has already finalized and cleared generating).
  void generateAnswer(conversation);
}

/**
 * Unified message queue dispatch: when idle, not paused, not held by interrupt, and non-empty,
 * dispatches the head item via generateAnswer. Engine-agnostic.
 */
export function dispatchMessageQueue(conversationId: string) {
  if (generating.has(conversationId)) return; // busy: wait for current stream to finish
  // Compaction mutex: do not dispatch while compacting; compaction endpoint calls this on unlock.
  if (compressing.has(conversationId)) return;
  if (isQueuePaused(conversationId)) return;
  if (isQueueHeldByInterrupt(conversationId)) return;
  dispatchQueuedHead(conversationId);
}

/** Voice mode reply channel: maps conversationId -> active queued item ID (in-memory, cleared on finalize). */
const queuedGenerationSource = new Map<string, string>();
/** Queued item IDs whose voice reply was already delivered (prevents duplicate delivery on takeover). */
const deliveredQueuedGenerations = new Set<string>();
// Register source item on dispatch (only voice-mode waitingReply items consume replies).
setOnQueuedGenerationDispatched((conversationId, item) => {
  if (item.waitingReply) queuedGenerationSource.set(conversationId, item.id);
});

async function runPostGenerationTasks(conversationId: string, snapshot: Conversation, assistantMessageId: string) {
  const liveConversation = () => getConversation(conversationId);
  // Resolve fast model once for both background tasks (title + suggestions). If unset or disabled,
  // silently skip (title falls back to first user message; suggestions skipped).
  const { title: titleModelId, suggestion: suggestionModelId } = resolvePostGenerationModelIds();
  if (shouldAutoGenerateTitle(snapshot) && titleModelId) {
    try {
      const title = await generateTitleForConversation(snapshot, titleModelId);
      const live = liveConversation();
      if (live && shouldAutoGenerateTitle(live)) {
        live.title = title;
        persistConversation(live);
        broadcastConversation(live);
      }
    } catch (titleError) {
      addLog({
        providerId: "",
        providerName: "RikkaHub PC",
        url: "conversation:title",
        ok: false,
        status: 0,
        kind: "aux:title",
        error: titleError instanceof Error ? titleError.message : String(titleError),
      });
      // info level: title fallback is silent; log to error center without showing a toast.
      reportError("provider", "info", "Auto title generation failed; fell back to first message text", titleError, "title_generation_failed");
      // Title generation failed → fall back to first user message text (Android parity).
      const live = liveConversation();
      if (live && shouldAutoGenerateTitle(live)) {
        const firstText = textFromParts(live.messages[0]?.messages[0]?.parts ?? []).trim();
        const fallback = limitAuxiliaryText(firstText, TITLE_CHARACTER_LIMIT) || "New Conversation";
        live.title = fallback;
        persistConversation(live);
        broadcastConversation(live);
      }
    }
  } else if (shouldAutoGenerateTitle(snapshot)) {
    // No fast model configured -> use first user message text directly (matches Android).
    const live = liveConversation();
    if (live && shouldAutoGenerateTitle(live)) {
      const firstText = textFromParts(live.messages[0]?.messages[0]?.parts ?? []).trim();
      const fallback = limitAuxiliaryText(firstText, TITLE_CHARACTER_LIMIT) || "New Conversation";
      if (fallback !== live.title) {
        live.title = fallback;
        persistConversation(live);
        broadcastConversation(live);
      }
    }
  }

  if (!suggestionModelId) return;
  try {
    const suggestions = await generateSuggestionsForConversation(snapshot, suggestionModelId);
    const live = liveConversation();
    const lastNode = live?.messages[live.messages.length - 1];
    const lastMessage = lastNode?.messages[lastNode.selectIndex] ?? lastNode?.messages[0];
    if (live && lastMessage?.id === assistantMessageId && !generating.has(live.id)) {
      live.chatSuggestions = suggestions;
      live.updateAt = Date.now();
      persistConversation(live);
      broadcastConversation(live);
    }
  } catch (suggestionError) {
    // Suggestions are auxiliary; log at info level without disturbing the user.
    reportError("provider", "info", "Failed to generate conversation suggestions", suggestionError, "suggestion_generation_failed");
  }
}

/** Resolve pi model limits (P5): contextWindow from models.dev, maxTokens via requiredOutputCap
 *  (shared with chat engine Claude branch). */
function piModelLimitsFor(provider: Provider, model: Model, assistant: Assistant) {
  return {
    contextWindow: contextWindowFor(modelsDevCache, provider, model.modelId),
    maxTokens: requiredOutputCap(modelsDevCache, provider, model.modelId, assistant.maxTokens),
  };
}

/** P7: parse conversation.engineCompactions into encoder contract, dropping malformed entries. */
function parseEngineCompactions(raw: JsonValue[] | null | undefined): EngineCompactionRecord[] {
  const records: EngineCompactionRecord[] = [];
  for (const item of raw ?? []) {
    if (!isRecord(item)) continue;
    if (typeof item.cutMessageId !== "string" || typeof item.summary !== "string") continue;
    const record: EngineCompactionRecord = {
      cutMessageId: item.cutMessageId,
      summary: item.summary,
      tokensBefore: typeof item.tokensBefore === "number" ? item.tokensBefore : 0,
    };
    if (typeof item.createdAt === "string") record.createdAt = item.createdAt;
    records.push(record);
  }
  return records;
}

/** P7: persist compaction records to conversation.engineCompactions (falling back to tail message ID when cutMessageId is null). */
function applyCapturedEngineCompactions(conversation: Conversation, captured: CapturedEngineCompaction[]): void {
  if (!captured.length) return;
  const tail = selectedConversationMessages(conversation).at(-1);
  const records = parseEngineCompactions(conversation.engineCompactions);
  for (const item of captured) {
    const cutMessageId = item.cutMessageId ?? tail?.id;
    if (!cutMessageId) continue; // no message to anchor to: drop record rather than writing a bad cut
    records.push({
      cutMessageId,
      summary: item.summary,
      tokensBefore: item.tokensBefore,
      createdAt: new Date().toISOString(),
    });
  }
  conversation.engineCompactions = records as unknown as JsonValue[];
  // Anchor compaction divider to the latest message at compaction time.
  markCompactionBoundary(conversation);
  markConversationRowDirty(conversation.id);
  scheduleThrottledConvFlush();
}

/** pi engine generation assembly (P3/P4/P7/P8/P9): adapter run implementation combining
 *  prompt extraction, enrichMessages, deterministic DB->engine context rebuild, workspace +
 *  general/MCP tools, and createPiSessionResources. */
async function runPiWorkspaceGeneration(
  ctx: EngineRunContext & { piRuntime: WorkspaceRuntime | null },
  sink: GenerationEventSink,
  signal?: AbortSignal,
): Promise<string> {
  const { conversation, target } = ctx;
  const runtime = ctx.piRuntime;
  if (!runtime) {
    // Routing invariant guard: pi was selected by matches() so workspace runtime must exist.
    throw new Error("pi engine was selected but workspace runtime is unavailable (routing/execution mismatch).");
  }
  const deps = { assistant: ctx.assistant, providerItem: ctx.provider, selectedModel: ctx.model };
  const lastUserNode = [...conversation.messages]
    .reverse()
    .find((node) => (node.messages[node.selectIndex] ?? node.messages[0])?.role === "USER");
  const promptMessage = lastUserNode ? (lastUserNode.messages[lastUserNode.selectIndex] ?? lastUserNode.messages[0]) : null;
  // Render prompt text through message template before attachment textification.
  const template = deps.assistant.messageTemplate?.trim() || "{{ message }}";
  const templatedPromptParts = promptMessage
    ? applyTemplateToMessage(promptMessage, template, "user", deps.assistant, deps.selectedModel)
    : [];
  const promptInput = promptMessage
    ? piPromptInputFromParts(templatedPromptParts, deps.selectedModel)
    : { text: "", images: [] };
  if (!promptInput.text && !promptInput.images.length) {
    // Fail with a clear message when there is neither text nor image input.
    throw new Error("Workspace conversation has no sendable user message content to drive the workspace engine.");
  }

  // Shared enrichMessages pipeline (P9): anchors window to effectiveEngineCompaction so
  // injected rows and reminders stay in view after the cut without polluting DB.
  const historySource = selectedConversationMessages(conversation).filter((msg) => msg.id !== promptMessage?.id);
  const compactionRecords = parseEngineCompactions(conversation.engineCompactions);
  const cut = effectiveEngineCompaction(compactionRecords, historySource, deps.selectedModel);
  const enriched = enrichMessages(historySource, {
    conversation,
    assistant: deps.assistant,
    model: deps.selectedModel,
    windowStartMessageId: cut?.cutMessageId,
  });

  // System-position injections go into pi via appendSystemPrompt alongside persona/memory/search.
  const systemInjection = [enriched.systemInjectionBefore, enriched.systemInjectionAfter].filter(Boolean).join("\n");
  const resources = await createPiSessionResources({
    conversation,
    assistant: deps.assistant,
    model: deps.selectedModel,
    cwd: runtime.cwd,
    root: runtime.root,
    extraAppendSystemPrompt: systemInjection ? [systemInjection] : undefined,
  });

  const result = await runPiGeneration({
    provider: deps.providerItem,
    model: deps.selectedModel,
    modelLimits: piModelLimitsFor(deps.providerItem, deps.selectedModel, deps.assistant),
    // Thinking level shared with chat engine (assistant setting); translated by piThinkingLevelFor.
    reasoningLevel: deps.assistant.reasoningLevel,
    conversationId: conversation.id,
    cwd: runtime.cwd,
    history: enriched.messages,
    syntheticIds: enriched.syntheticIds,
    compactions: compactionRecords,
    promptText: promptInput.text,
    images: promptInput.images,
    resources,
    tools: [
      ...createPiWorkspaceTools({ conversation, assistant: deps.assistant, sink }),
      ...createPiGeneralTools({ conversation, assistant: deps.assistant, sink, target, model: deps.selectedModel }),
    ],
    sink,
    signal,
    // Steering boundary callback forwarded to pi runner (invoked at turn_end).
    onSteerBoundary: ctx.onSteerBoundary,
  });
  applyCapturedEngineCompactions(conversation, result.capturedCompactions);
  return result.text;
}

/** Engine registry (T1): pi first (when workspace is available), chat fallback. */
const ENGINE_REGISTRY = createEngineRegistry({
  chatRun: (ctx, sink, signal) =>
    callProviderStreaming(ctx.conversation, ctx.target, {
      signal,
      sink,
      executeTool: ctx.executeTool,
      // Forward steering boundary callback to the chat engine tool loop.
      onSteerBoundary: ctx.onSteerBoundary,
      // P1-4: reuse the config snapshot resolved at generateAnswer entry throughout this turn.
      snapshot: { assistant: ctx.assistant, provider: ctx.provider, model: ctx.model },
    }),
  piRun: (ctx, sink, signal) => runPiWorkspaceGeneration(ctx, sink, signal),
  piCompact: (ctx, sink, signal) => runPiWorkspaceCompaction(ctx, sink, signal),
});

/** Pure generation dispatch via engine registry; emits events to sink without direct persistence/SSE side effects. */
async function runGeneration(
  deps: EngineRunContext & { adapter: EngineAdapter },
  sink: GenerationEventSink,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) throw new DOMException("Generation stopped", "AbortError");
  // T1: dispatch through resolveEngine adapter.run (piRuntime is encapsulated in pi adapter).
  return deps.adapter.run(deps, sink, signal);
}

/** pi engine compaction assembly (P5 native compaction + P7 engineCompactions persistence).
 *  Summarizes real conversation messages (synthetic injections stripped via encodableMessages)
 *  anchored from the last compaction cut. */
async function runPiWorkspaceCompaction(
  ctx: EngineCompactContext & { piRuntime: WorkspaceRuntime | null },
  sink: GenerationEventSink,
  signal?: AbortSignal,
): Promise<EngineCompactionResult> {
  const { conversation, assistant } = ctx;
  const runtime = ctx.piRuntime;
  if (!runtime) {
    // Routing invariant guard (same as runPiWorkspaceGeneration).
    throw new Error("pi engine was selected but workspace runtime is unavailable (routing/execution mismatch).");
  }
  const compactionRecords = parseEngineCompactions(conversation.engineCompactions);
  const cut = effectiveEngineCompaction(compactionRecords, selectedConversationMessages(conversation), ctx.model);
  const enriched = enrichMessages(selectedConversationMessages(conversation), {
    conversation,
    assistant,
    model: ctx.model,
    windowStartMessageId: cut?.cutMessageId,
  });
  const history = encodableMessages(enriched.messages, enriched.syntheticIds);
  const systemInjection = [enriched.systemInjectionBefore, enriched.systemInjectionAfter].filter(Boolean).join("\n");
  const resources = await createPiSessionResources({
    conversation,
    assistant,
    model: ctx.model,
    cwd: runtime.cwd,
    root: runtime.root,
    extraAppendSystemPrompt: systemInjection ? [systemInjection] : undefined,
    // Lower manual compaction threshold/keep window (see runner.ts constants for CJK chars/4 rationale).
    compactionKeepRecentTokens: MANUAL_COMPACT_KEEP_RECENT_TOKENS,
  });
  // Summarizer model: prefer shared compaction model, fall back to conversation model with a warning
  // if unmappable in pi. Windowing/enrichment above stays aligned with ctx.model.
  let summarizer = ctx.summarizer;
  if (summarizer.model.id !== ctx.model.id && !mapProviderModelToPi(summarizer.provider, summarizer.model).ok) {
    reportError(
      "provider",
      "warn",
      `Compaction model ${summarizer.model.displayName || summarizer.model.modelId} cannot be used with the workspace engine; falling back to conversation model`,
      undefined,
      "compact_summarizer_fallback",
    );
    summarizer = { provider: ctx.provider, model: ctx.model };
  }
  const result = await runPiCompaction({
    provider: summarizer.provider,
    model: summarizer.model,
    modelLimits: piModelLimitsFor(summarizer.provider, summarizer.model, assistant),
    reasoningLevel: assistant.reasoningLevel,
    conversationId: conversation.id,
    cwd: runtime.cwd,
    history,
    compactions: compactionRecords,
    resources,
    customInstructions: ctx.customInstructions,
    signal,
    sink,
  });
  // Persist compaction records using the same helper as the generation path.
  applyCapturedEngineCompactions(conversation, [result.compaction]);
  return result;
}

/** Native engine compaction entry point via registry. Returns null when the matched engine
 *  has no compact capability (caller falls back to UI history compaction). Forwards engine_status
 *  and guarantees clearing it in finally. */
export async function compactEngineConversation(
  conversation: Conversation,
  customInstructions: string,
  signal?: AbortSignal,
): Promise<{ engine: EngineKind; summary: string; tokensBefore: number; estimatedTokensAfter: number | null } | null> {
  const assistant = findAssistant(conversation.assistantId);
  const adapter = resolveEngine(ENGINE_REGISTRY, conversation, assistant);
  if (!adapter.compact) return null;
  const picked = findModel(assistant.chatModelId ?? state.settings.chatModelId);
  // Shared compaction model: use configured compaction model if it still exists, otherwise fall back
  // to the conversation model (avoid findModel falling back to default chatModelId).
  const summarizerPicked = modelExists(state.settings.compressModelId)
    ? findModel(state.settings.compressModelId)
    : picked;
  try {
    const result = await adapter.compact(
      {
        conversation,
        assistant,
        provider: picked.provider,
        model: picked.model,
        summarizer: { provider: summarizerPicked.provider, model: summarizerPicked.model },
        customInstructions,
      },
      (event) => {
        if (event.kind === "engine_status") broadcastEngineStatus(conversation.id, event.status);
      },
      signal,
    );
    return {
      engine: adapter.kind,
      summary: result.summary,
      tokensBefore: result.tokensBefore,
      estimatedTokensAfter: result.estimatedTokensAfter,
    };
  } finally {
    broadcastEngineStatus(conversation.id, { busy: false });
  }
}

/** Read-only engine lookup for a conversation (single source shared by approval endpoints, etc.). */
export function resolveEngineForConversation(conversation: Conversation): EngineAdapter {
  return resolveEngine(ENGINE_REGISTRY, conversation, findAssistant(conversation.assistantId));
}

export async function generateAnswer(conversation: Conversation, regenerateAtNodeId?: string) {
  // R2-3: abort any existing stream for this conversation before taking over (intent: replaced,
  // so the old stream does not freeze the queue and cannot interleave writes on the same node).
  abortGeneration(conversation.id, "replaced");
  const controller = new AbortController();
  generating.set(conversation.id, controller);
  // DB-first: retain conversation ref for the entire generation (paired with release in finally).
  checkoutConversation(conversation.id);
  const assistant = findAssistant(conversation.assistantId);
  const picked = findModel(assistant.chatModelId ?? state.settings.chatModelId);
  // T1: resolve engine once at entry for this generation; read adapter.resumeSemantics.
  const adapter = resolveEngine(ENGINE_REGISTRY, conversation, assistant);
  const isRunAndSuspend = adapter.resumeSemantics === "run-and-suspend";
  // Regenerate ASSISTANT: reuse the caller-appended placeholder message on targetNodeId if found.
  let assistantNode: MessageNode;
  if (regenerateAtNodeId) {
    const found = conversation.messages.find((n) => n.id === regenerateAtNodeId);
    assistantNode = found ?? ensureAssistantGenerationNode(conversation, picked.model.id);
  } else {
    assistantNode = ensureAssistantGenerationNode(conversation, picked.model.id);
  }
  const currentMessage = assistantNode.messages[assistantNode.selectIndex];
  // Generation session handle for steer-boundary node splitting (starts at ai_1, retargets to ai_2).
  const session = createGenerationSession(conversation.id, { node: assistantNode, message: currentMessage });
  // P1-3: shared finalization sequence for all four exit paths (pending/done/aborted/failed).
  const finalizeOutcome = (applyParts: () => void) => {
    // Batch 6 G2: takeover guard — exit silently if taken over and the new stream reused this message.
    const owner = generating.get(conversation.id);
    if (owner && owner !== controller && activeGenerationMessages.get(conversation.id) === session.message) return;
    applyOutputTransforms(session.message, assistant);
    finishReasoningParts(session.message);
    // #59: finalize timestamps for completed tool cards (pending cards are skipped by finishToolParts).
    finishToolParts(session.message);
    // Always strip loading placeholders on finalization so typing dots never stick on finished messages.
    stripLoadingPlaceholder(session.message);
    applyParts();
    ensureUsage(session.message, conversation);
    conversation.updateAt = Date.now();
    completeConversationGeneration(conversation.id, controller);
    broadcastNodeUpdate(conversation, session.node);
    broadcastConversation(conversation);
  };
  // T1: only pause-resume engines (chat) resume pending tool batches here; pi uses approval-gate.
  const resumingApprovedTools = adapter.resumeSemantics === "pause-resume" && hasResumableToolParts(currentMessage);
  currentMessage.finishedAt = null;
  // R7-2: clear previous model_call_error on retry/resume; initialize annotations array if missing.
  currentMessage.annotations = (currentMessage.annotations ?? []).filter(
    (item) => !(typeof item === "object" && item !== null && (item as { type?: unknown }).type === "model_call_error"),
  );
  // Allow createdAt to be re-stamped on the first content chunk of this generation pass —
  // supports regenerate, which reuses the same message object.
  streamStartedMessages.delete(currentMessage);
  if (!resumingApprovedTools) {
    // Topic 11: clear prior tokenUsage on non-resume retries so mergeTokenUsage does not carry stale counts.
    currentMessage.usage = null;
    // Show a loading placeholder immediately so the UI has visual feedback during the
    // upstream first-token wait. addStreamText / replaceLoadingReasoningWithTool will
    // strip this placeholder as soon as the first real delta arrives.
    setMessageLoading(currentMessage);
  }
  conversation.updateAt = Date.now();
  broadcastNodeUpdate(conversation, assistantNode);
  try {
    if (resumingApprovedTools) {
      await resumeApprovedToolParts(conversation, assistant, currentMessage, assistantNode, false, controller.signal);
    }
    // ToolExecutor closure wrapping executeToolCall; orchestrator retains global state write ownership.
    const executeTool: ToolExecutor = async (toolCall, context) => {
      // Inject generation signal (cancels workspace tools / bash process tree) and partial output callback.
      const raw = await executeToolCall(toolCall, assistant, {
        ...context,
        signal: controller.signal,
        onToolPartialOutput: (output) => applyEvent({ kind: "tool_result", toolCallId: toolCall.id, output, final: false }),
      });
      // Return pending status (ask_user / MCP approval) directly as output so orchestrator pauses.
      if (isRecord(raw) && "pending" in raw) {
        return { output: [raw as unknown as ToolPendingOutput] };
      }
      const normalized = await toolResultToParts(raw);
      const output = await realizeToolResult(normalized);
      return { output };
    };
    // P2: shared event applier (conversations/generation-apply.ts) reading session live target.
    const applyEvent = createGenerationEventApplier({
      conversation,
      get node() {
        return session.node;
      },
      get message() {
        return session.message;
      },
    });
    const sink: GenerationEventSink = (event) => {
      // P5: forward transient engine_status directly to SSE (cleared in finally); apply all other events.
      if (event.kind === "engine_status") {
        broadcastEngineStatus(conversation.id, event.status);
        return;
      }
      applyEvent(event);
    };
    const content = await runGeneration(
      {
        conversation,
        target: session,
        assistant,
        provider: picked.provider,
        model: picked.model,
        executeTool,
        // Steering boundary callback (omitted for engines declaring steering: "none").
        ...(adapter.steering === "boundary" ? { onSteerBoundary: () => steerBoundary(conversation.id, session) } : {}),
        adapter,
      },
      sink,
      controller.signal,
    );
    if (controller.signal.aborted) throw new DOMException("Generation stopped", "AbortError");
    if (adapter.resumeSemantics === "pause-resume" && hasPendingToolApproval(session.message)) {
      // Note: hasPendingToolApproval is unaffected by applyOutputTransforms (which only touches text/reasoning).
      finalizeOutcome(() => {
        session.message.finishedAt = null;
      });
      return;
    }
    finalizeOutcome(() => {
      if (session.message.parts.length === 0) {
        finishMessage(session.message, [{ type: "text", text: content }]);
      } else {
        const hasText = textFromParts(session.message.parts).trim().length > 0;
        if (!hasText && content && content !== "(empty response)") {
          appendTextPart(session.message, content);
        }
        session.message.finishedAt = new Date().toISOString();
      }
    });
    const snapshot = cloneConversation(conversation);
    void runPostGenerationTasks(conversation.id, snapshot, session.message.id);
    // Voice mode reply channel: deliver assistant text (or null if empty) to waiting caller once.
    const replySourceId = queuedGenerationSource.get(conversation.id);
    if (replySourceId && !deliveredQueuedGenerations.has(replySourceId)) {
      deliveredQueuedGenerations.add(replySourceId);
      deliverQueuedReply(conversation.id, replySourceId, textFromParts(session.message.parts));
    }
  } catch (err) {
    if (!conversationStillExists(conversation.id)) {
      completeConversationGeneration(conversation.id, controller);
      return;
    }
    // Batch 6 G3: treat any error as abort if controller.signal.aborted (some fetch impls throw network errors on abort).
    if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
      // Interrupted exit: queue fate follows GenerationAbortReason (interrupted -> hold; replaced -> keep running;
      // deleted -> already cleared; unknown -> conservatively hold).
      const reason = abortReasonOf(controller.signal) ?? "interrupted";
      if (reason === "interrupted") {
        holdMessageQueue(conversation.id);
        broadcastQueueState(conversation.id);
      }
      finalizeOutcome(() => {
        session.message.finishedAt = new Date().toISOString();
      });
      return;
    }
    // Anonymous telemetry: record only that a provider failure occurred (no error text/model/provider).
    bumpAnalyticsErrCount();
    const rawContent = err instanceof Error ? err.message : String(err);
    const proxyHint = classifyProxyError(err, state.settings.proxyConfig);
    const failureText =
      proxyHint
      ?? classifyContextOverflowError(err)
      ?? classifyOutputCapError(err)
      // Check rate-limit before auth failure: a 429 during OAuth refresh is transient, not expired credentials.
      ?? classifyRateLimitError(err)
      ?? classifyOAuthCredentialError(err)
      ?? `Request failed: ${rawContent}`;
    // P2-1: also report failure globally so users away from this conversation still get notified.
    reportError("provider", "error", failureText, err);
    // Auto-pause message queue on failure (items kept until manual resume; user stop returned above).
    pauseMessageQueue(conversation.id);
    broadcastQueueState(conversation.id);
    finalizeOutcome(() => {
      // Keep error out of body text (aligned with Android addError): store details in model_call_error annotation.
      session.message.finishedAt = new Date().toISOString();
      // R7-2: structured error annotation driving the UI error card.
      session.message.annotations.push({ type: "model_call_error", message: failureText });
    });
  } finally {
    // Voice mode reply fallback: deliver null if stream ended via abort/error/takeover without delivering.
    const replySourceId = queuedGenerationSource.get(conversation.id);
    if (replySourceId && !deliveredQueuedGenerations.has(replySourceId)) {
      deliveredQueuedGenerations.add(replySourceId);
      deliverQueuedReply(conversation.id, replySourceId, null);
    }
    // Only non-replaced, non-deleted streams attempt queue dispatch on exit (gated by dispatchMessageQueue).
    const abortReason = controller.signal.aborted ? abortReasonOf(controller.signal) ?? "interrupted" : null;
    const continuationOwnedByReplacer = abortReason === "replaced" || abortReason === "deleted";
    // P5: clear transient engine status bar on exit for run-and-suspend engines (prevents stuck indicator).
    if (isRunAndSuspend) broadcastEngineStatus(conversation.id, { busy: false });
    // Domain 4-1: leak guard clearing any remaining approval waiters on generation exit.
    awaitingApproval.delete(conversation.id);
    // Clear any uninjected steering items on exit (still held in FIFO queue for dispatchMessageQueue).
    clearSteeringChannel(conversation.id);
    if (conversationStillExists(conversation.id)) {
      broadcastNodeUpdate(conversation, session.node);
      broadcastConversation(conversation);
    }
    completeConversationGeneration(conversation.id, controller);
    releaseConversation(conversation.id);
    // Dispatch next queued message once generation fully ends (skipped on takeover or pending approval).
    if (!continuationOwnedByReplacer && !hasPendingToolApproval(session.message)) dispatchMessageQueue(conversation.id);
  }
}

export function ensureAssistantGenerationNode(conversation: Conversation, modelId: string): MessageNode {
  const last = conversation.messages[conversation.messages.length - 1];
  if (last?.messages[last.selectIndex]?.role === "ASSISTANT") {
    const msg = last.messages[last.selectIndex];
    msg.modelId = modelId;
    return last;
  }
  const assistantNode: MessageNode = {
    id: id(),
    messages: [message("ASSISTANT", [], modelId)],
    selectIndex: 0,
  };
  conversation.messages.push(assistantNode);
  // Mark new node dirty immediately so DB-first reads/exports see it even before the first chunk arrives.
  markMessageNodeDirty(conversation.id, assistantNode.id);
  scheduleThrottledConvFlush();
  return assistantNode;
}
