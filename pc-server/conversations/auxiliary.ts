// conversations/auxiliary.ts — Auxiliary generation (title/suggestions/translation/prompt optimization/OCR/compaction)
// Rule: moved from server.ts (Phase 5.3g), behavior unchanged.

import type { Assistant, AuxiliaryTextOptions, Conversation, Message, MessagePart, Model } from "../foundation/types";
import { applyPlaceholders, id, isRecord, localeDisplayName, message, textFromParts, uniqueStrings } from "../foundation/utils";
import { state } from "../persistence/json-store";
import { broadcastConversation, broadcastEngineStatus } from "../api/sse";
import { DEFAULT_AUTO_MODEL_ID, applyCustomBody, applyRequestHeaders, findModel } from "../model-providers";
import { applyShaping, resolveProviderAuthForProvider, shapingFor } from "../model-providers/auth";
import { endpointFor } from "../model-providers/checks";
import { openAiMaxTokensField, reasoningLevelNormalized } from "../model-providers/request-dialect";
import { internalOutputCap, requiredOutputCap } from "../model-providers/model-limits";
import {
  auxiliaryReasoningPayloadForProvider,
  claudeThinkingPayload,
  dataUrlForMessageUrl,
  hostOfProvider,
  isModelAllowTemperature,
  parseDataUrl,
  supportsAbility,
  supportsInputModality,
} from "../inference-engine/message-builder";
import {
  completionMessageText,
  fetchClaudeAuxiliaryStream,
  fetchGoogleAuxiliaryStream,
  fetchOpenAiAuxiliaryStream,
  fetchText,
  modelsDevCache,
} from "../inference-engine/providers";
import {
  DEFAULT_COMPRESS_PROMPT,
  DEFAULT_OCR_PROMPT,
  DEFAULT_SUGGESTION_PROMPT,
  DEFAULT_TITLE_PROMPT,
  OCR_OUTPUT_TOKENS,
  SUGGESTION_CHARACTER_LIMIT,
  TITLE_CHARACTER_LIMIT,
} from "../app-config/prompts";
import { compressing } from "./generation-state";
import { getConversation, persistConversation, selectedConversationMessages } from "./index";
import { reportError } from "../observability/app-errors";
import { findAssistant, summaryAsText } from "./helpers";
import { agentSummaryAsText, buildAgentCompactionContext, extractAgentActivity } from "../workspace/compaction";

export function cleanAuxiliaryText(text: string, fallback = "") {
  const cleaned = text.replace(/^["“”'‘’]+|["“”'‘’]+$/g, "").trim();
  if (!cleaned || cleaned === "(empty response)") {
    if (fallback) return fallback;
    throw new Error("Auxiliary model returned empty response");
  }
  return cleaned;
}

function firstAuxiliaryLine(text: string) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) ?? "";
}

export function limitAuxiliaryText(text: string, limit: number) {
  return Array.from(text).slice(0, limit).join("");
}

/** Title generation. Caller chooses modelId: auto-generation passes resolveFastModelId();
 *  manual 'Regenerate Title' falls back to the conversation model. */
export async function generateTitleForConversation(conversation: Conversation, modelId: string) {
  const summary = conversationSummary(conversation, 4).trim();
  const firstText = textFromParts(conversation.messages[0]?.messages[0]?.parts ?? []).trim();
  const content = summary || firstText;
  if (!content) return "New Conversation";
  const prompt = applyPlaceholders(state.settings.titlePrompt || DEFAULT_TITLE_PROMPT, {
    locale: localeDisplayName(),
    content: selectedConversationMessages(conversation).slice(-4).map(summaryAsText).join("\n\n"),
  });
  // Omit reasoning level -> default auto so models decide whether to think (some models reject 'off').
  const text = await fetchAuxiliaryText(modelId, prompt, "title", {
    conversationId: conversation.id,
  });
  return limitAuxiliaryText(
    firstAuxiliaryLine(cleanAuxiliaryText(text, limitAuxiliaryText(firstText, TITLE_CHARACTER_LIMIT) || "New Conversation")),
    TITLE_CHARACTER_LIMIT,
  ) || "New Conversation";
}

export function shouldAutoGenerateTitle(conversation: Conversation) {
  const firstText = textFromParts(conversation.messages[0]?.messages[0]?.parts ?? []).trim();
  const title = String(conversation.title ?? "").trim();
  if (!title || title === "New Conversation") return true;
  if (firstText && title === limitAuxiliaryText(firstText, TITLE_CHARACTER_LIMIT)) return true;
  return false;
}

function conversationSummary(conversation: Conversation, takeLast = 8) {
  return conversation.messages
    .map((node) => node.messages[node.selectIndex] ?? node.messages[0])
    .filter(Boolean)
    .slice(-takeLast)
    .map((msg) => summaryAsText(msg))
    .filter((line) => line.trim().length > 6)
    .join("\n\n");
}

export function isQwenMtModel(modelId: string) {
  const normalized = modelId.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const tokens = normalized.split(/\s+/).filter(Boolean);
  return tokens.includes("qwen") && tokens.includes("mt");
}

export function englishLanguageName(locale: string) {
  const language = locale.trim() || Intl.DateTimeFormat().resolvedOptions().locale;
  try {
    const displayNames = new Intl.DisplayNames(["en"], { type: "language" });
    return displayNames.of(language) || displayNames.of(language.split(/[-_]/)[0]) || language;
  } catch {
    return language.split(/[-_]/)[0] || language;
  }
}

export async function fetchAuxiliaryText(modelId: string, prompt: string, kind: string, options: AuxiliaryTextOptions = {}) {
  const picked = findModel(modelId || state.settings.chatModelId);
  const providerItem = picked.provider;
  const modelItem = picked.model;
  const selectedModel = modelItem.modelId === "auto" ? "gpt-4o-mini" : modelItem.modelId;
  const maxTokens = options.maxTokens ?? null;
  const reasoningLevel = options.reasoningLevel ?? null;
  let stream = options.stream === true;
  // Abort signal: used by compaction; undefined for other callers.
  const signal = options.signal;
  const pushDelta = (text: string) => {
    if (text) options.onDelta?.(text);
  };
  const assistant = {
    ...findAssistant(state.settings.assistantId),
    chatModelId: modelItem.id,
    systemPrompt: "",
    temperature: options.temperature ?? null,
    topP: null,
    maxTokens,
    streamOutput: false,
    enabledSkills: [],
    mcpServers: [],
    localTools: [],
    customBodies: options.customBody
      ? Object.entries(options.customBody).map(([key, value]) => ({ key, value }))
      : [],
  } as Assistant;
  // Subscription providers: credentials live in oauth (apiKey is empty); resolve via
  // resolveProviderAuthForProvider and use credentialHeaders.
  const resolvedAuth = await resolveProviderAuthForProvider(providerItem, { signal });
  // SSE-only subscription endpoints (streamingOnly, e.g. Codex): collect via streaming.
  if (providerItem.authMode === "oauth" && providerItem.oauth && shapingFor(providerItem.oauth.flow).streamingOnly) {
    stream = true;
  }
  const headers = applyRequestHeaders(
    { "Content-Type": "application/json", ...resolvedAuth.headers },
    assistant,
    providerItem,
    modelItem,
    options.conversationId,
  );
  let endpoint = endpointFor(providerItem, resolvedAuth.baseUrl);
  let body: Record<string, any>;
  // Subscription provider shaping (Codex) runs after body finalization and before applyCustomBody.
  const shaped = (draft: Record<string, any>) => {
    if (providerItem.authMode === "oauth" && providerItem.oauth) applyShaping(providerItem.oauth.flow, headers, draft, providerItem.oauth.credential);
    return draft;
  };

  if (providerItem.type === "google") {
    // issue10: Gemini auth uses x-goog-api-key header (no ?key= query param).
    if (providerItem.authMode !== "oauth") headers["x-goog-api-key"] = providerItem.apiKey;
    endpoint = `${providerItem.baseUrl.replace(/\/+$/, "")}/models/${selectedModel}:generateContent`;
    body = {
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: {
        ...(maxTokens != null ? { maxOutputTokens: maxTokens } : {}),
        ...(options.temperature != null ? { temperature: options.temperature } : {}),
      },
    };
    if (stream) {
      const streamEndpoint = `${providerItem.baseUrl.replace(/\/+$/, "")}/models/${selectedModel}:streamGenerateContent`;
      try {
        return cleanAuxiliaryText(await fetchGoogleAuxiliaryStream(streamEndpoint, headers, applyCustomBody(shaped(body), assistant, modelItem), providerItem, pushDelta, signal));
      } catch {
        // Fall back to non-streaming auxiliary calls; some compatible gateways do not expose Gemini streaming.
      }
    }
    return fetchText(endpoint, headers, applyCustomBody(shaped(body), assistant, modelItem), providerItem, (raw) => raw.candidates?.[0]?.content?.parts?.[0]?.text, signal);
  }
  if (providerItem.type === "claude") {
    // Subscription providers (Kimi/Claude): oauth injects Authorization: Bearer; apiKey uses x-api-key.
    if (providerItem.authMode !== "oauth") headers["x-api-key"] = providerItem.apiKey;
    headers["anthropic-version"] = "2023-06-01";
    body = {
      model: selectedModel,
      // Anthropic requires max_tokens. Cap caller-specified budgets with internalOutputCap;
      // otherwise use requiredOutputCap (same single source as main generation).
      max_tokens:
        maxTokens != null
          ? internalOutputCap(modelsDevCache, providerItem, modelItem.modelId, maxTokens)
          : requiredOutputCap(modelsDevCache, providerItem, modelItem.modelId, null),
      messages: [{ role: "user", content: prompt }],
      stream,
      ...(options.temperature != null && (!reasoningLevel || !reasoningEnabled(reasoningLevel)) ? { temperature: options.temperature } : {}),
      // Match main path: thinking + output_config; display:"raw" for DeepSeek on Claude format
      ...(reasoningLevel ? claudeThinkingPayload(modelItem, reasoningLevel) : {}),
    };
    if (stream) {
      try {
        return cleanAuxiliaryText(await fetchClaudeAuxiliaryStream(endpoint, headers, applyCustomBody(shaped(body), assistant, modelItem), providerItem, pushDelta, signal));
      } catch {
        body.stream = false;
      }
    }
    return fetchText(endpoint, headers, applyCustomBody(shaped(body), assistant, modelItem), providerItem, (raw) => raw.content?.map((item: { text?: string }) => item.text ?? "").join("\n"), signal);
  }
  if (providerItem.authMode !== "oauth") headers.Authorization = `Bearer ${providerItem.apiKey}`;
  body = providerItem.useResponseApi
    ? {
        model: selectedModel,
        input: [{ role: "user", content: prompt }],
        stream,
        store: false,
        ...(maxTokens != null ? { max_output_tokens: maxTokens } : {}),
        ...(reasoningLevel && supportsAbility(modelItem, "REASONING")
          ? { reasoning: { summary: "auto", ...(reasoningLevelNormalized(reasoningLevel) !== "auto" ? { effort: reasoningLevelNormalized(reasoningLevel) === "off" ? "none" : reasoningLevelNormalized(reasoningLevel) } : {}) } }
          : {}),
      }
    : {
        model: selectedModel,
        messages: [{ role: "user", content: prompt }],
        stream,
        // Output limit field name uses unified request-dialect, matching main generation.
        ...(maxTokens != null ? { [openAiMaxTokensField(hostOfProvider(providerItem))]: maxTokens } : {}),
        ...(options.temperature != null && isModelAllowTemperature(modelItem) ? { temperature: options.temperature } : {}),
        ...(options.topP != null && isModelAllowTemperature(modelItem) ? { top_p: options.topP } : {}),
        ...auxiliaryReasoningPayloadForProvider(providerItem, modelItem, reasoningLevel),
      };
  if (stream) {
    try {
      const text = await fetchOpenAiAuxiliaryStream(endpoint, headers, applyCustomBody(shaped(body), assistant, modelItem), providerItem, pushDelta, signal);
      if (!text || text === "(empty response)") throw new Error(`${kind} model returned empty response`);
      return text;
    } catch {
      body.stream = false;
    }
  }
  const text = await fetchText(endpoint, headers, applyCustomBody(shaped(body), assistant, modelItem), providerItem, completionMessageText, signal);
  if (!text || text === "(empty response)") throw new Error(`${kind} model returned empty response`);
  return text;
}

function reasoningEnabled(level: string | null | undefined) {
  return reasoningLevelNormalized(level) !== "off";
}

/** Whether a model id points to an actually configured model. The AUTO sentinel
 *  (DEFAULT_AUTO_MODEL_ID) counts as unconfigured so auxiliary tasks don't fall through
 *  to guessing gpt-4o-mini and triggering 400s. */
export function modelExists(modelId: string | null | undefined) {
  if (!modelId || modelId === DEFAULT_AUTO_MODEL_ID) return false;
  return state.settings.providers.some((providerItem) =>
    providerItem.models.some((modelItem) => modelItem.id === modelId || modelItem.modelId === modelId)
  );
}

/** Effective model id for a conversation (assistant override > global default). */
export function conversationModelIdFor(conversation: Conversation): string {
  return findAssistant(conversation.assistantId).chatModelId || state.settings.chatModelId;
}

/** Effective fast model (title/suggestions): returns null if unconfigured (empty, AUTO sentinel,
 *  or deleted model) so callers skip silently without falling back to the main chat model. */
export function resolveFastModelId(): string | null {
  const configured = state.settings.fastModelId;
  return modelExists(configured) ? configured : null;
}

/** Effective fast model id for title or suggestion generation; returns null if fast model
 *  is unconfigured or the corresponding feature toggle is disabled. */
export function resolvePostGenerationModelIds(): { title: string | null; suggestion: string | null } {
  const fast = resolveFastModelId();
  return {
    title: state.settings.titleGenerationEnabled === false ? null : fast,
    suggestion: state.settings.enableSuggestion === false ? null : fast,
  };
}

/** Effective OCR model resolution: throws an actionable error when unconfigured (never
 *  silently skipped, since OCR is only invoked when the chat model cannot see images). */
export function requireOcrModelId(): string {
  if (modelExists(state.settings.ocrModelId)) return state.settings.ocrModelId;
  throw new Error("The current chat model does not support image input and no OCR model is configured. Please assign a vision-capable model for OCR in Settings -> Models -> Scenario Models.");
}

async function fetchAuxiliaryOcrText(imageUrl: string) {
  const ocrModelId = requireOcrModelId();
  const picked = findModel(ocrModelId);
  const providerItem = picked.provider;
  const modelItem = picked.model;
  const selectedModel = modelItem.modelId === "auto" ? "gpt-4o-mini" : modelItem.modelId;
  const prompt = state.settings.ocrPrompt || DEFAULT_OCR_PROMPT;
  const dataUrl = dataUrlForMessageUrl(imageUrl);
  // OCR's 2048 budget is capped by internalOutputCap to respect lower-limit models.
  const ocrCap = internalOutputCap(modelsDevCache, providerItem, modelItem.modelId, OCR_OUTPUT_TOKENS);
  const assistant = {
    ...findAssistant(state.settings.assistantId),
    chatModelId: modelItem.id,
    systemPrompt: "",
    temperature: 0,
    topP: null,
    maxTokens: ocrCap,
    streamOutput: false,
    enabledSkills: [],
    mcpServers: [],
    localTools: [],
  } as Assistant;
  // Subscription providers: resolve credentials from oauth.
  const resolvedAuth = await resolveProviderAuthForProvider(providerItem);
  const headers = applyRequestHeaders({ "Content-Type": "application/json", ...resolvedAuth.headers }, assistant, providerItem, modelItem);
  let endpoint = endpointFor(providerItem, resolvedAuth.baseUrl);
  let body: Record<string, any>;
  // Subscription provider shaping, same timing as fetchAuxiliaryText.
  const shaped = (draft: Record<string, any>) => {
    if (providerItem.authMode === "oauth" && providerItem.oauth) applyShaping(providerItem.oauth.flow, headers, draft, providerItem.oauth.credential);
    return draft;
  };

  if (providerItem.type === "google") {
    const parsed = parseDataUrl(dataUrl);
    if (!parsed) return "";
    if (providerItem.authMode !== "oauth") headers["x-goog-api-key"] = providerItem.apiKey;
    endpoint = `${providerItem.baseUrl.replace(/\/+$/, "")}/models/${selectedModel}:generateContent`;
    body = {
      contents: [{
        role: "user",
        parts: [
          { text: prompt },
          { inlineData: { mimeType: parsed.mime, data: parsed.data } },
        ],
      }],
    };
    return cleanAuxiliaryText(await fetchText(endpoint, headers, applyCustomBody(shaped(body), assistant, modelItem), providerItem, (raw) => raw.candidates?.[0]?.content?.parts?.[0]?.text));
  }

  if (providerItem.type === "claude") {
    const parsed = parseDataUrl(dataUrl);
    if (!parsed) return "";
    if (providerItem.authMode !== "oauth") headers["x-api-key"] = providerItem.apiKey;
    headers["anthropic-version"] = "2023-06-01";
    body = {
      model: selectedModel,
      max_tokens: ocrCap,
      messages: [{
        role: "user",
        content: [
          { type: "text", text: prompt },
          { type: "image", source: { type: "base64", media_type: parsed.mime, data: parsed.data } },
        ],
      }],
    };
    return cleanAuxiliaryText(await fetchText(endpoint, headers, applyCustomBody(shaped(body), assistant, modelItem), providerItem, (raw) => raw.content?.map((item: { text?: string }) => item.text ?? "").join("\n")));
  }

  if (providerItem.authMode !== "oauth") headers.Authorization = `Bearer ${providerItem.apiKey}`;
  body = providerItem.useResponseApi
    ? {
        model: selectedModel,
        input: [{
          role: "user",
          content: [
            { type: "input_text", text: prompt },
            { type: "input_image", image_url: dataUrl },
          ],
        }],
        max_output_tokens: ocrCap,
      }
    : {
        model: selectedModel,
        messages: [{
          role: "user",
          content: [
            { type: "text", text: prompt },
            { type: "image_url", image_url: { url: dataUrl } },
          ],
        }],
        // Output limit field name uses unified request-dialect (o-series vision endpoints reject max_tokens).
        [openAiMaxTokensField(hostOfProvider(providerItem))]: ocrCap,
        temperature: isModelAllowTemperature(modelItem) ? 0 : undefined,
      };
  return cleanAuxiliaryText(await fetchText(endpoint, headers, applyCustomBody(shaped(body), assistant, modelItem), providerItem, completionMessageText));
}

/** Whether OCR is needed: chat model lacks IMAGE input modality. Does not check whether
 *  an OCR model is configured so attachOcrToImageParts surfaces an explicit error. */
function needsOcrForModel(modelItem: Model) {
  return !supportsInputModality(modelItem, "IMAGE");
}

export async function attachOcrToImageParts(parts: MessagePart[], modelItem: Model) {
  if (!needsOcrForModel(modelItem)) return parts;
  const next = [...parts];
  for (let index = 0; index < next.length; index += 1) {
    const part = next[index];
    if (!isRecord(part) || part.type !== "image") continue;
    const metadata = isRecord(part.metadata) ? part.metadata : {};
    if (String(metadata.ocrText ?? "").trim()) continue;
    const url = String(part.url ?? "");
    if (!url) continue;
    try {
      const ocrText = await fetchAuxiliaryOcrText(url);
      if (ocrText) {
        next[index] = { ...part, metadata: { ...metadata, ocrText, ocrStatus: "done" } };
      }
    } catch (err) {
      next[index] = {
        ...part,
        metadata: {
          ...metadata,
          ocrStatus: "failed",
          ocrError: err instanceof Error ? err.message : String(err),
        },
      };
      // info level (logged in error center without global toast, since the image part shows the error inline).
      reportError("provider", "info", "OCR recognition failed", err, "ocr_failed");
    }
  }
  return next;
}

export function markOcrPendingParts(parts: MessagePart[], modelItem: Model) {
  if (!needsOcrForModel(modelItem)) return parts;
  return parts.map((part) => {
    if (!isRecord(part) || part.type !== "image") return part;
    const metadata = isRecord(part.metadata) ? part.metadata : {};
    if (String(metadata.ocrText ?? "").trim()) return part;
    return { ...part, metadata: { ...metadata, ocrStatus: "pending" } };
  });
}

/** Suggested replies generation. modelId (fast model) is required. */
export async function generateSuggestionsForConversation(conversation: Conversation, modelId: string) {
  const content = conversationSummary(conversation, 8);
  if (!content) return [];
  const prompt = applyPlaceholders(state.settings.suggestionPrompt || DEFAULT_SUGGESTION_PROMPT, {
    locale: localeDisplayName(),
    content: selectedConversationMessages(conversation).slice(-8).map(summaryAsText).join("\n\n"),
  });
  const text = await fetchAuxiliaryText(modelId, prompt, "suggestion", {
    conversationId: conversation.id,
  });
  return uniqueStrings(
    text
      .split(/\r?\n/)
      .map((line) => line.replace(/^\s*(?:[-*]|\d+[.)、])\s*/, "").trim())
      .filter(Boolean)
      .map((line) => limitAuxiliaryText(line, SUGGESTION_CHARACTER_LIMIT))
      .filter(Boolean),
  ).slice(0, 10);
}

/** Compaction boundary marker (shared by both modes): placed on the latest message at compaction
 *  time so the UI renders the 'Context compacted' divider where the user triggered it. Idempotent. */
export function markCompactionBoundary(conversation: Conversation): void {
  const tail = selectedConversationMessages(conversation).at(-1);
  if (!tail) return;
  tail.annotations ??= [];
  if (tail.annotations.some((item) => isRecord(item) && item.type === "compaction_boundary")) return;
  tail.annotations.push({ type: "compaction_boundary" });
}

export async function compressConversation(conversation: Conversation, additionalPrompt = "", targetTokens = 2000, keepRecentMessages = 32, signal?: AbortSignal) {
  const allMessages = selectedConversationMessages(conversation);
  if (allMessages.length === 0) throw new Error("No compressible messages in this conversation");
  // Fail-safe snapshot: compaction destructively replaces messages; verify ref + length before saving.
  const messagesRefBefore = conversation.messages;
  const messagesLengthBefore = conversation.messages.length;

  // If message count <= keepRecent, fall back to keeping half (floor(n/2)) so few-but-long
  // conversations can always be compacted.
  let effectiveKeepRecent = keepRecentMessages;
  if (effectiveKeepRecent > 0 && allMessages.length <= effectiveKeepRecent) {
    effectiveKeepRecent = Math.floor(allMessages.length / 2);
  }

  let messagesToCompress: Message[];
  let messagesToKeep: Message[];
  if (effectiveKeepRecent > 0) {
    messagesToCompress = allMessages.slice(0, -effectiveKeepRecent);
    messagesToKeep = allMessages.slice(-effectiveKeepRecent);
  } else {
    messagesToCompress = allMessages;
    messagesToKeep = [];
  }

  const splitMessages = (messages: Message[]): Message[][] => {
    if (messages.length <= 256) return [messages];
    const mid = Math.floor(messages.length / 2);
    return [...splitMessages(messages.slice(0, mid)), ...splitMessages(messages.slice(mid))];
  };

  // Agent differentiation (§9.8): fold tool parts into summary lines and inject workspace activity
  // via {additional_context}. Chat conversations (no workspaceId) take the original path unchanged.
  const isAgent = Boolean(conversation.workspaceId);
  const summarize = isAgent ? (msg: Message) => agentSummaryAsText(msg, summaryAsText(msg)) : summaryAsText;
  const chunks = splitMessages(messagesToCompress);
  const summaries: string[] = [];
  // Failure/cancel UI cleanup is handled by the compress endpoint's finally (engine-status busy:false).
  for (const chunk of chunks) {
    // R7-4: check abort before each chunk so cancellation stops further LLM calls.
    if (signal?.aborted) throw new DOMException("Compression cancelled", "AbortError");
    // Chunk progress is emitted via engine-status frames; startedAt comes from the compressing registry.
    broadcastEngineStatus(conversation.id, {
      busy: true,
      phase: "compacting",
      progress: { current: summaries.length + 1, total: chunks.length },
      ...(compressing.has(conversation.id) ? { startedAt: compressing.get(conversation.id) } : {}),
    });
    const contextSections = [
      additionalPrompt.trim() ? `Additional instructions from user: ${additionalPrompt.trim()}` : "",
      isAgent ? buildAgentCompactionContext(extractAgentActivity(chunk)) : "",
    ].filter(Boolean);
    const prompt = applyPlaceholders(state.settings.compressPrompt || DEFAULT_COMPRESS_PROMPT, {
      content: chunk.map(summarize).join("\n\n"),
      target_tokens: String(targetTokens),
      additional_context: contextSections.join("\n\n"),
      locale: localeDisplayName(),
    });
    // Fall back to conversation model if compaction model is unconfigured (empty/AUTO) or deleted.
    summaries.push(cleanAuxiliaryText(await fetchAuxiliaryText(
      modelExists(state.settings.compressModelId) ? state.settings.compressModelId : conversationModelIdFor(conversation),
      prompt,
      "compression",
      {
        stream: true,
        signal,
        conversationId: conversation.id,
      },
    )));
  }
  // R7-4: final abort gate before persisting — never mutate conversation after cancellation.
  if (signal?.aborted) throw new DOMException("Compression cancelled", "AbortError");
  // Batch 6 G1: discard result if conversation was deleted or replaced during compaction.
  if (getConversation(conversation.id) !== conversation) throw new Error("Conversation was deleted; compaction result discarded");
  // Fail-safe: discard if messages changed during compaction.
  if (conversation.messages !== messagesRefBefore || conversation.messages.length !== messagesLengthBefore) {
    throw new Error("Conversation changed during compaction; result discarded, please retry");
  }

  conversation.messages = [
    ...summaries.filter(Boolean).map((summary) => ({ id: id(), messages: [message("USER", [{ type: "text", text: summary }])], selectIndex: 0 })),
    ...messagesToKeep.map((msg) => ({ id: id(), messages: [JSON.parse(JSON.stringify(msg))], selectIndex: 0 })),
  ];
  markCompactionBoundary(conversation);
  conversation.chatSuggestions = [];
  conversation.updateAt = Date.now();
  persistConversation(conversation);
  broadcastConversation(conversation);
  return summaries;
}
