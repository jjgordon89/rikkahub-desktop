// inference-engine/message-builder.ts — API message format conversion
// Discipline: converts UI Message / Conversation to OpenAI / Claude / Google / Responses API payloads.
// Never performs network requests, state.json I/O, or SSE broadcasts.

import { existsSync, readFileSync } from "node:fs";
import type { ApiMessage, Assistant, JsonValue, Message, MessagePart, Model, Provider, ToolOutputEntry } from "../foundation/types";
import { id, isRecord } from "../foundation/utils";
import {
  ARK_SEED2_EFFORT_BY_LEVEL,
  budgetTokensFor,
  DASHSCOPE_QWEN38_EFFORT_BY_LEVEL,
  deepseekEffortFor,
  effortLowHighMaxFor,
  gemini3ThinkingLevelFor,
  isArkSeed2Model,
  isDashScopeEffortQwenModel,
  isKimiK26Model,
  isKimiK27Model,
  isKimiK3Model,
  isMiMoOfficialHost,
  isSamplingLockedModel,
  isSiliconFlowEffortModel,
  isThinkingLevelGeminiModel,
  isZhipuEffortModel,
  isZhipuForcedThinkingModel,
  isZhipuGlm53Model,
  reasoningLevelNormalized,
  SILICONFLOW_THINKING_MODELS,
  ZHIPU_GLM53_EFFORT_BY_LEVEL,
} from "../model-providers/request-dialect";
import { fallbackDocumentText, readExtractedTextSync } from "../files/index";
import { ensureExtractedTextAsync } from "../files/extraction";
import { UNRESOLVED_TOOL_RESULT_TEXT, parseToolInput, toolArgumentsJson, toolResultTextForApi } from "../tools/format";
import { state } from "../persistence/json-store";

export function fileEntryFromApiUrl(url: string) {
  const match = url.match(/^\/api\/files\/(\d+)\/content(?:\?.*)?$/) ?? url.match(/^\/files\/(\d+)\/content(?:\?.*)?$/);
  if (!match) return null;
  return state.files.find((file) => file.id === Number(match[1])) ?? null;
}


export function dataUrlForMessageUrl(url: string) {
  if (!url || url.startsWith("data:") || /^https?:\/\//i.test(url)) return url;
  const entry = fileEntryFromApiUrl(url);
  if (!entry || !existsSync(entry.path)) return url;
  const data = readFileSync(entry.path).toString("base64");
  return `data:${entry.mime || "application/octet-stream"};base64,${data}`;
}


export function parseDataUrl(url: string) {
  const match = url.match(/^data:([^;,]+);base64,(.+)$/);
  return match ? { mime: match[1], data: match[2] } : null;
}


export function documentPromptText(fileName: string, content: string) {
  return `## user sent a file: ${fileName}
<content>
\`\`\`
${content}
\`\`\`
</content>`;
}


// issue6: Aligned with Android DocumentAsPromptTransformer — place document text before the user
// question in message parts. Long-context models like Gemini perform better with long content first
// and instructions last. Reordered only during request building; storage and UI are unchanged.
export function documentPartsFirst<T>(parts: T[]): T[] {
  const isDoc = (p: T) => isRecord(p) && (p as Record<string, unknown>).type === "document";
  if (!parts.some(isDoc)) return parts;
  return [...parts.filter(isDoc), ...parts.filter((p) => !isDoc(p))];
}

export function contentPartsForApi(parts: MessagePart[], targetModel?: Model) {
  const stripImageForOcr = targetModel ? !supportsInputModality(targetModel, "IMAGE") : false;
  const result: any[] = [];
  for (const part of documentPartsFirst(parts)) {
    if (!isRecord(part)) continue;
    if (part.type === "text") {
      const text = String(part.text ?? "");
      if (text) result.push({ type: "text", text });
    } else if (part.type === "image") {
      const metadata = isRecord(part.metadata) ? part.metadata : {};
      const ocrText = String(metadata.ocrText ?? "").trim();
      // Android OcrTransformer: when chat model has no IMAGE input, replace image with OCR text.
      // Otherwise (model supports image), keep the image and append OCR text alongside as extra hint.
      if (stripImageForOcr && ocrText) {
        result.push({
          type: "text",
          text: `<image_file_ocr>\n${ocrText}\n</image_file_ocr>`,
        });
        continue;
      }
      const url = dataUrlForMessageUrl(String(part.url ?? ""));
      if (url) result.push({ type: "image_url", image_url: { url } });
      if (ocrText) {
        result.push({
          type: "text",
          text: `<image_file_ocr>\n${ocrText}\n</image_file_ocr>`,
        });
      }
    } else if (part.type === "document") {
      const fileName = String(part.fileName ?? "document");
      const url = String(part.url ?? "");
      const entry = fileEntryFromApiUrl(url);
      // 3-4: Read sidecar cache only; on miss, fall back and extract in background (avoids blocking the backend on large PDFs).
      const extractedText = entry ? readExtractedTextSync(entry).trim() : "";
      if (!extractedText && entry) ensureExtractedTextAsync(entry);
      result.push({
        type: "text",
        text: extractedText
          ? documentPromptText(fileName, extractedText)
          : fallbackDocumentText({ fileName, url, entry: entry ?? null }),
      });
    } else if (part.type === "audio" || part.type === "video") {
      const url = String(part.url ?? "");
      if (url) result.push({ type: "text", text: `[${part.type}: ${url}]` });
    }
  }
  return result;
}


export function apiContentFromParts(parts: MessagePart[], fallbackText = "", targetModel?: Model) {
  const contentParts = contentPartsForApi(parts, targetModel);
  if (contentParts.length === 0) return fallbackText;
  if (contentParts.length === 1 && contentParts[0].type === "text") return contentParts[0].text;
  return contentParts;
}


export function claudeContentFromApiContent(content: any) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return String(content ?? "");
  return content.map((part) => {
    if (part?.type === "image_url") {
      const dataUrl = String(part.image_url?.url ?? "");
      const parsed = parseDataUrl(dataUrl);
      if (parsed) {
        return {
          type: "image",
          source: {
            type: "base64",
            media_type: parsed.mime,
            data: parsed.data,
          },
        };
      }
      return { type: "text", text: `[Image: ${dataUrl}]` };
    }
    if (part?.type === "text") return { type: "text", text: String(part.text ?? "") };
    return { type: "text", text: JSON.stringify(part) };
  });
}


export function claudeCacheControlEphemeral(providerItem: Provider) {
  return {
    type: "ephemeral",
    ...(providerItem.promptCacheTtl === "1h" ? { ttl: "1h" } : {}),
  };
}


export function claudeTextBlock(text: string) {
  return { type: "text", text };
}


export function claudeContentBlocks(content: any) {
  const converted = claudeContentFromApiContent(content);
  return Array.isArray(converted) ? converted : [claudeTextBlock(String(converted ?? ""))];
}


export function claudeBlocksFromUiParts(parts: ToolOutputEntry[]) {
  const blocks: any[] = [];
  for (const part of parts as unknown as Array<Record<string, JsonValue>>) {
    if (!isRecord(part)) continue;
    if (part.type === "text") {
      const text = String(part.text ?? "");
      if (text) blocks.push({ type: "text", text });
    } else if (part.type === "image") {
      const parsed = parseDataUrl(dataUrlForMessageUrl(String(part.url ?? "")));
      if (parsed) {
        blocks.push({
          type: "image",
          source: { type: "base64", media_type: parsed.mime, data: parsed.data },
        });
      } else {
        const url = String(part.url ?? "");
        if (url) blocks.push({ type: "text", text: `[Image: ${url}]` });
      }
    } else if (part.type === "document") {
      const fileName = String(part.fileName ?? "document");
      const url = String(part.url ?? "");
      const entry = fileEntryFromApiUrl(url);
      // 3-4: Same as above — read cache only + background extraction.
      const extractedText = entry ? readExtractedTextSync(entry).trim() : "";
      if (!extractedText && entry) ensureExtractedTextAsync(entry);
      blocks.push({
        type: "text",
        text: extractedText
          ? documentPromptText(fileName, extractedText)
          : fallbackDocumentText({ fileName, url, entry: entry ?? null }),
      });
    }
  }
  // Use a deterministic placeholder when there is no projectable content: Anthropic rejects empty
  // text blocks with 400 ("text content blocks must be non-empty"). Shared constant with OpenAI/Google.
  return blocks.length ? blocks : [claudeTextBlock(UNRESOLVED_TOOL_RESULT_TEXT)];
}


export function claudeToolUseBlock(toolCall: any) {
  const fn = toolCall?.function ?? {};
  return {
    type: "tool_use",
    id: String(toolCall?.id ?? id()),
    name: String(fn.name ?? ""),
    input: parseToolInput(fn.arguments),
  };
}


export function claudeToolResultBlock(toolMessage: ApiMessage) {
  const outputParts = Array.isArray(toolMessage._rikkahub_tool_output_parts)
    ? claudeBlocksFromUiParts(toolMessage._rikkahub_tool_output_parts)
    : claudeContentBlocks(toolMessage.content);
  return {
    type: "tool_result",
    tool_use_id: String(toolMessage.tool_call_id ?? ""),
    content: outputParts,
  };
}


export function withClaudeCacheOnLastBlock(content: any, providerItem: Provider) {
  const blocks = claudeContentBlocks(content);
  if (blocks.length === 0) return blocks;
  return blocks.map((block, index) =>
    index === blocks.length - 1 && isRecord(block)
      ? { ...block, cache_control: claudeCacheControlEphemeral(providerItem) }
      : block,
  );
}


export function claudeSystemContent(system: unknown, providerItem: Provider) {
  const text = String(system ?? "").trim();
  if (!text) return undefined;
  // Aligned with Android ClaudeProvider.buildMessageRequest: always send system as a text block array
  // (for third-party proxy compatibility); add cache_control on the last block when promptCaching is on.
  if (providerItem.promptCaching === true) return withClaudeCacheOnLastBlock(text, providerItem);
  return [claudeTextBlock(text)];
}


export function claudeMessagesFromApiMessages(messages: ApiMessage[], providerItem: Provider) {
  const items: any[] = messages
    .filter((item) => item.role !== "system")
    .flatMap((item): any[] => {
      if (item.role === "assistant") {
        const content = claudeContentBlocks(item.content).filter((block) =>
          !isRecord(block) || block.type !== "text" || String(block.text ?? "").trim()
        );
        const toolCalls = Array.isArray(item.tool_calls) ? item.tool_calls : [];
        const toolUseBlocks = toolCalls.map(claudeToolUseBlock).filter((block) => block.name);
        const blocks = [...content, ...toolUseBlocks];
        return blocks.length ? [{ role: "assistant", content: blocks }] : [];
      }
      if (item.role === "tool") {
        return [{ role: "user", content: [claudeToolResultBlock(item)] }];
      }
      return [{ role: "user", content: claudeContentBlocks(item.content) }];
    });

  // Merge consecutive tool_result user messages (aligned with Android ClaudeProvider). OpenAI format
  // splits parallel tool_use results into separate role:"tool" messages, which would violate Anthropic's
  // strict user/assistant alternation (400). Only adjacent pure tool_result messages are merged.
  const isToolResultUser = (entry: (typeof items)[number]) =>
    entry.role === "user" &&
    Array.isArray(entry.content) &&
    entry.content.length > 0 &&
    entry.content.every((block: JsonValue) => isRecord(block) && block.type === "tool_result");
  const mergedItems: typeof items = [];
  for (const item of items) {
    const prevIdx = mergedItems.length - 1;
    const prev = prevIdx >= 0 ? mergedItems[prevIdx] : undefined;
    if (isToolResultUser(item) && prev !== undefined && isToolResultUser(prev)) {
      prev.content = [...prev.content, ...item.content];
    } else {
      mergedItems.push(item);
    }
  }

  if (providerItem.promptCaching !== true) return mergedItems;

  const realUserIndices = mergedItems
    .map((item, index) => {
      const content = Array.isArray(item.content) ? item.content : [];
      const hasOnlyToolResults = content.length > 0 && content.every((block: JsonValue) => isRecord(block) && block.type === "tool_result");
      return item.role === "user" && !hasOnlyToolResults ? index : -1;
    })
    .filter((index) => index >= 0);
  const targetIndex = realUserIndices.length >= 2 ? realUserIndices[realUserIndices.length - 2] : -1;
  if (targetIndex < 0) return mergedItems;
  return mergedItems.map((item, index) =>
    index === targetIndex
      ? { ...item, content: withClaudeCacheOnLastBlock(item.content, providerItem) }
      : item,
  );
}


export function claudeToolsFromOpenAiTools(tools: any[], providerItem: Provider) {
  return tools
    .map((tool, index) => {
      const fn = tool?.function ?? {};
      const name = String(fn.name ?? "");
      if (!name) return null;
      return {
        name,
        description: String(fn.description ?? ""),
        input_schema: isRecord(fn.parameters) ? fn.parameters : { type: "object", properties: {} },
        ...(providerItem.promptCaching === true && index === tools.length - 1
          ? { cache_control: claudeCacheControlEphemeral(providerItem) }
          : {}),
      };
    })
    .filter(Boolean);
}

// Recursively strip JSON Schema keywords unsupported by Google Gemini (const/format/additionalProperties/enum, etc.),
// mirroring Android Request.kt removeElements + GoogleProvider functionDeclarations.parameters cleanup.

export const GOOGLE_SCHEMA_STRIP_KEYS = new Set([
  "const",
  "exclusiveMaximum",
  "exclusiveMinimum",
  "format",
  "additionalProperties",
  // propertyNames (Android #1935): common in MCP tool schemas but rejected by Gemini functionDeclarations (400).
  "propertyNames",
  "enum",
]);


export function googleStripSchemaKeys(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map((item) => googleStripSchemaKeys(item));
  if (isRecord(value)) {
    const out: Record<string, JsonValue> = {};
    for (const [key, val] of Object.entries(value)) {
      if (GOOGLE_SCHEMA_STRIP_KEYS.has(key)) continue;
      out[key] = googleStripSchemaKeys(val as JsonValue);
    }
    return out;
  }
  return value;
}

// Convert OpenAI-format function tools to Gemini functionDeclarations, mirroring Android GoogleProvider.

export function googleFunctionDeclarations(tools: any[]) {
  return tools
    .map((tool) => {
      const fn = tool?.function ?? {};
      const name = String(fn.name ?? "");
      if (!name) return null;
      return {
        name,
        description: String(fn.description ?? ""),
        parameters: googleStripSchemaKeys(isRecord(fn.parameters) ? fn.parameters : { type: "object", properties: {} }),
      };
    })
    .filter(Boolean);
}

// Convert a single OpenAI-format content value to Gemini parts (text / inlineData).

export function googlePartsFromApiContent(content: any): Record<string, JsonValue>[] {
  if (typeof content === "string") {
    return content ? [{ text: content }] : [];
  }
  if (!Array.isArray(content)) {
    const text = String(content ?? "");
    return text ? [{ text }] : [];
  }
  const parts: Record<string, JsonValue>[] = [];
  for (const item of content) {
    if (!isRecord(item)) continue;
    if (item.type === "text") {
      const text = String(item.text ?? "");
      if (text) parts.push({ text });
    } else if (item.type === "image_url") {
      const dataUrl = String((item.image_url as any)?.url ?? "");
      const parsed = parseDataUrl(dataUrl);
      if (parsed) {
        parts.push({ inlineData: { mimeType: parsed.mime, data: parsed.data } });
      } else if (dataUrl) {
        parts.push({ text: `[Image: ${dataUrl}]` });
      }
    }
  }
  return parts;
}

// Convert OpenAI-format messagesForApi to Gemini contents, mirroring Android GoogleProvider:
// - system messages are extracted separately, not in contents
// - assistant tool_calls -> functionCall parts
// - role:"tool" results -> functionResponse parts (sent as user role in Gemini)

export function googleContentsFromApiMessages(messages: ApiMessage[]): Record<string, JsonValue>[] {
  const contents: Record<string, JsonValue>[] = [];
  for (const item of messages) {
    if (item.role === "system") continue;
    if (item.role === "tool") {
      contents.push({
        role: "user",
        parts: [{
          functionResponse: {
            name: String((item as any).name ?? ""),
            response: { result: apiContentText(item.content) },
          },
        }],
      });
      continue;
    }
    if (item.role === "assistant") {
      const parts = googlePartsFromApiContent(item.content);
      const toolCalls = Array.isArray(item.tool_calls) ? item.tool_calls : [];
      for (const call of toolCalls) {
        const fn = (call as any)?.function ?? {};
        const name = String(fn.name ?? "");
        if (!name) continue;
        parts.push({ functionCall: { name, args: parseToolInput(fn.arguments) } });
      }
      if (parts.length) contents.push({ role: "model", parts });
      continue;
    }
    const parts = googlePartsFromApiContent(item.content);
    if (parts.length) contents.push({ role: "user", parts });
  }
  return contents;
}

// Build Gemini generationConfig (including thinkingConfig), mirroring Android GoogleProvider.

export function googleGenerationConfig(modelItem: Model, assistant: Assistant) {
  const config: Record<string, JsonValue> = {};
  if (assistant.temperature != null) config.temperature = assistant.temperature;
  if (assistant.topP != null) config.topP = assistant.topP;
  if (assistant.maxTokens != null) config.maxOutputTokens = assistant.maxTokens;
  if (supportsOutputModality(modelItem, "IMAGE")) {
    config.responseModalities = ["TEXT", "IMAGE"];
  }
  if (supportsAbility(modelItem, "REASONING")) {
    const normalized = reasoningLevelNormalized(assistant.reasoningLevel);
    const useThinkingLevel = isThinkingLevelGeminiModel(modelItem.modelId);
    const isGeminiPro = /2[.-]5.*pro/i.test(modelItem.modelId);
    const thinkingConfig: Record<string, JsonValue> = { includeThoughts: true };
    if (normalized === "off") {
      if (useThinkingLevel) {
        // Gemini 3/4 thinking cannot be disabled: "off" maps to the model's lowest thinking level (low for Pro).
        thinkingConfig.thinkingLevel = gemini3ThinkingLevelFor(modelItem.modelId, "minimal");
      } else if (!isGeminiPro) {
        thinkingConfig.thinkingBudget = 0;
        thinkingConfig.includeThoughts = false;
      }
    } else if (normalized !== "auto") {
      if (useThinkingLevel) {
        thinkingConfig.thinkingLevel = gemini3ThinkingLevelFor(modelItem.modelId, normalized);
      } else {
        thinkingConfig.thinkingBudget = budgetTokensFor(normalized);
      }
    }
    config.thinkingConfig = thinkingConfig;
  }
  return config;
}


export const GOOGLE_SAFETY_SETTINGS = [
  { category: "HARM_CATEGORY_HARASSMENT", threshold: "OFF" },
  { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "OFF" },
  { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "OFF" },
  { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "OFF" },
  { category: "HARM_CATEGORY_CIVIC_INTEGRITY", threshold: "OFF" },
];

// Build the full Gemini request body, mirroring Android GoogleProvider.buildCompletionRequestBody.

export function groupAssistantPartsByToolBoundary(parts: MessagePart[]): Array<
  { kind: "content"; parts: JsonValue[] } | { kind: "tools"; tools: JsonValue[] }
> {
  const groups: Array<{ kind: "content"; parts: JsonValue[] } | { kind: "tools"; tools: JsonValue[] }> = [];
  let pendingContent: JsonValue[] = [];
  let pendingTools: JsonValue[] = [];
  const flushContent = () => {
    if (pendingContent.length) {
      groups.push({ kind: "content", parts: pendingContent });
      pendingContent = [];
    }
  };
  const flushTools = () => {
    if (pendingTools.length) {
      groups.push({ kind: "tools", tools: pendingTools });
      pendingTools = [];
    }
  };
  for (const part of parts) {
    if (isRecord(part) && part.type === "tool") {
      flushContent();
      pendingTools.push(part);
    } else {
      flushTools();
      pendingContent.push(part);
    }
  }
  flushContent();
  flushTools();
  return groups;
}


/** Internal role:"tool" message shape. `name` is used by Google functionResponse conversion and
 *  `_rikkahub_tool_output_parts` carries rich parts for Claude projection. Neither is a wire field
 *  for chat-completions (strict gateways reject `name` with 400); strip them via chatCompletionsWireMessages. */
export function toolResultApiMessage(part: Record<string, unknown>): ApiMessage {
  return {
    role: "tool",
    name: String(part.toolName ?? ""),
    tool_call_id: String(part.toolCallId ?? ""),
    content: toolResultTextForApi(part),
    _rikkahub_tool_output_parts: Array.isArray(part.output) ? part.output : [],
  };
}

/** Wire projection for chat-completions: strip internal fields from role:"tool" messages.
 *  Anthropic and Google converters rebuild objects naturally; chat-completions serializes
 *  messagesForApi directly, so projecting here keeps all three paths clean. */
export function chatCompletionsWireMessages(messages: ApiMessage[]): ApiMessage[] {
  return messages.map((item) => {
    if (item?.role !== "tool") return item;
    const { name: _name, _rikkahub_tool_output_parts: _parts, ...wire } = item as Record<string, unknown>;
    return wire as ApiMessage;
  });
}

export function appendAssistantApiMessages(items: ApiMessage[], message: Message, includeReasoning: boolean) {
  const groups = groupAssistantPartsByToolBoundary(message.parts);
  const contentBuffer: string[] = [];
  let reasoningBuffer = "";

  const flushAssistant = (tools: JsonValue[] = []) => {
    const content = contentBuffer.join("\n").trim();
    const reasoning = reasoningBuffer.trim();
    if (!content && !reasoning && tools.length === 0) return;
    const payload: ApiMessage = {
      role: "assistant",
      content,
    };
    if (includeReasoning && reasoning) payload.reasoning_content = reasoning;
    if (tools.length) {
      payload.tool_calls = tools.map((tool) => {
        const record = isRecord(tool) ? tool : {};
        return {
          id: String(record.toolCallId ?? id()),
          type: "function",
          function: {
            name: String(record.toolName ?? ""),
            arguments: toolArgumentsJson(record.input),
          },
        };
      });
    }
    items.push(payload);
    contentBuffer.length = 0;
    // Within a single ASSISTANT message, attach reasoning only to the first following
    // tool_calls group (consistent with Android addAssistantMessages).
    reasoningBuffer = "";
  };

  for (const group of groups) {
    if (group.kind === "content") {
      for (const part of group.parts) {
        if (!isRecord(part)) continue;
        if (part.type === "reasoning") {
          const reasoning = String(part.reasoning ?? "").trim();
          if (reasoning) reasoningBuffer += `${reasoningBuffer ? "\n" : ""}${reasoning}`;
          continue;
        }
        if (part.type === "text") {
          const text = String(part.text ?? "").trim();
          if (text) contentBuffer.push(text);
          continue;
        }
        if (part.type === "image" || part.type === "document" || part.type === "audio" || part.type === "video") {
          const url = String(part.url ?? "");
          const name = String(part.fileName ?? part.type);
          if (url) contentBuffer.push(`[${name}] ${url}`);
          continue;
        }
      }
      continue;
    }
    // Tools group: merge consecutive tool calls into one assistant message followed by their role:"tool" results.
    flushAssistant(group.tools);
    for (const part of group.tools) {
      if (!isRecord(part)) continue;
      items.push(toolResultApiMessage(part));
    }
  }
  flushAssistant();
}


// reasoningLevelNormalized lifted to model-providers/request-dialect (single source shared with workspace engine).

// budgetTokensFor lifted to model-providers/request-dialect (single source shared with workspace engine).

// DeepSeek models expose raw chain-of-thought. When routed through Anthropic (Claude) format,
// use display:"raw" instead of "summarized" so users see the full reasoning. Matches deepseek-r1/reasoner/v4.

export function isDeepSeekModel(modelItem: Model) {
  return /deepseek/i.test(String(modelItem.modelId ?? ""));
}

// Build Claude (Anthropic) thinking + output_config payload (shared by main and auxiliary paths, aligned with Android).

export function claudeThinkingPayload(modelItem: Model, level: string | null | undefined): Record<string, JsonValue> {
  if (!supportsAbility(modelItem, "REASONING")) return {};
  const normalized = reasoningLevelNormalized(level);
  if (normalized === "off") return { thinking: { type: "disabled" } };
  const display = isDeepSeekModel(modelItem) ? "raw" : "summarized";
  if (normalized === "auto") return { thinking: { type: "adaptive", display } };
  return { thinking: { type: "adaptive", display }, output_config: { effort: normalized } };
}


export function supportsAbility(modelItem: Model, ability: string) {
  return (modelItem.abilities ?? []).map((item) => String(item).toUpperCase()).includes(ability.toUpperCase());
}


export function supportsInputModality(modelItem: Model, modality: string) {
  return (modelItem.inputModalities ?? []).map((item) => String(item).toUpperCase()).includes(modality.toUpperCase());
}


export function supportsOutputModality(modelItem: Model, modality: string) {
  return (modelItem.outputModalities ?? []).map((item) => String(item).toUpperCase()).includes(modality.toUpperCase());
}


export function hasBuiltInTool(modelItem: Model, toolType: string) {
  return (Array.isArray(modelItem.tools) ? modelItem.tools : []).some((tool) => {
    if (typeof tool === "string") return tool.toLowerCase() === toolType.toLowerCase();
    if (tool && typeof tool === "object" && !Array.isArray(tool)) return String(tool.type ?? "").toLowerCase() === toolType.toLowerCase();
    return false;
  });
}


/** Single gate against double web search (aligned with Android ChatToolFactory.shouldUseExternalWebSearch):
 *  Only inject external search_web when global search is enabled AND the model has no built-in search.
 *  Prevents models from holding both server-side search and external search_web in the same round.
 *  Shared by chat engine and pi engine via openAiSearchTools. */
export function shouldUseExternalWebSearch(enableWebSearch: boolean, modelItem: Model | null | undefined) {
  return enableWebSearch && !(modelItem && hasBuiltInTool(modelItem, "search"));
}


export function responseApiBuiltInTools(modelItem: Model) {
  const tools: Record<string, JsonValue>[] = [];
  if (hasBuiltInTool(modelItem, "search")) tools.push({ type: "web_search" });
  if (hasBuiltInTool(modelItem, "image_generation")) tools.push({ type: "image_generation", model: "gpt-image-2" });
  return tools;
}


/** Responses API function tool declarations (single source for streaming and non-streaming).
 *  Must explicitly send strict:false (Android #1990): otherwise Responses treats all optional
 *  schema fields as required, forcing dummy defaults that fail downstream validation. */
export function responseApiFunctionTool(tool: { function: { name?: unknown; description?: unknown; parameters?: unknown } }) {
  return {
    type: "function" as const,
    name: String(tool.function.name ?? ""),
    description: String(tool.function.description ?? ""),
    parameters: tool.function.parameters ?? { type: "object", properties: {} },
    strict: false as const,
  };
}


export function openAiChatCompletionsModalities(modelItem: Model, providerItem: Provider) {
  if (hostOfProvider(providerItem) === "openrouter.ai" && supportsOutputModality(modelItem, "IMAGE")) {
    return ["image", "text"];
  }
  return undefined;
}


export function responseProviderCapabilities(providerItem: Provider) {
  const host = hostOfProvider(providerItem);
  if (host === "ark.cn-beijing.volces.com") {
    return { supportsReasoningSummary: false, supportsEncryptedContent: false };
  }
  return { supportsReasoningSummary: true, supportsEncryptedContent: true };
}


export function responseApiReasoningForProvider(providerItem: Provider, modelItem: Model, level: string | null | undefined) {
  if (!supportsAbility(modelItem, "REASONING")) return undefined;
  const normalized = reasoningLevelNormalized(level);
  const capabilities = responseProviderCapabilities(providerItem);
  const payload: Record<string, JsonValue> = {};
  if (capabilities.supportsReasoningSummary) payload.summary = "auto";
  if (normalized !== "auto") {
    payload.effort = normalized === "off" ? "none" : normalized;
  }
  return payload;
}


export function responseApiIncludeForProvider(providerItem: Provider, modelItem: Model) {
  if (!supportsAbility(modelItem, "REASONING")) return undefined;
  return responseProviderCapabilities(providerItem).supportsEncryptedContent
    ? ["reasoning.encrypted_content"]
    : undefined;
}


export function apiContentText(content: unknown) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (isRecord(part)) return String(part.text ?? part.content ?? "");
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}


export function responseApiContentFromUiParts(parts: JsonValue[], role: string) {
  const content = documentPartsFirst(parts)
    .map((part) => {
      if (!isRecord(part)) return null;
      if (part.type === "text" || part.type === "input_text" || part.type === "output_text") {
        return {
          type: role === "assistant" ? "output_text" : "input_text",
          text: String(part.text ?? ""),
        };
      }
      if (part.type === "image") {
        return responseApiImagePart(part, role);
      }
      if (part.type === "image_url" || part.type === "input_image" || part.type === "output_image") {
        const rawImageUrl = isRecord(part.image_url) ? part.image_url.url : part.image_url;
        const url = String(rawImageUrl ?? part.url ?? "");
        return {
          type: role === "assistant" ? "output_image" : "input_image",
          image_url: url,
        };
      }
      if (part.type === "document") return responseApiDocumentPart(part);
      if (part.type === "audio" || part.type === "video") return responseApiTextPart(`[${part.type}: ${String(part.url ?? "")}]`, role);
      return null;
    })
    .filter(Boolean);
  const singlePart = content.length === 1 ? content[0] : undefined;
  if (isRecord(singlePart) && (singlePart.type === "input_text" || singlePart.type === "output_text") && "text" in singlePart) {
    return String(singlePart.text ?? "");
  }
  return content;
}


export function responseApiReasoningItem(part: Record<string, JsonValue>) {
  const reasoning = String(part.reasoning ?? "").trim();
  if (!reasoning) return null;
  const metadata = isRecord(part.metadata) ? part.metadata : {};
  const payload: Record<string, JsonValue> = {
    type: "reasoning",
    summary: [{ type: "summary_text", text: reasoning }],
  };
  const reasoningId = String(metadata.reasoning_id ?? "").trim();
  if (reasoningId) payload.id = reasoningId;
  const encryptedContent = String(metadata.encrypted_content ?? "").trim();
  if (encryptedContent) payload.encrypted_content = encryptedContent;
  return payload;
}


export function responseApiTextPart(text: string, role: string) {
  return { type: role === "assistant" ? "output_text" : "input_text", text };
}


export function responseApiImagePart(part: Record<string, JsonValue>, role: string, stripForOcr = false) {
  const metadata = isRecord(part.metadata) ? part.metadata : {};
  const ocrText = String(metadata.ocrText ?? "").trim();
  if (stripForOcr && ocrText) {
    return responseApiTextPart(`<image_file_ocr>\n${ocrText}\n</image_file_ocr>`, role);
  }
  const url = dataUrlForMessageUrl(String(part.url ?? ""));
  if (!url) return null;
  return {
    type: role === "assistant" ? "output_image" : "input_image",
    image_url: url,
  };
}


export function responseApiDocumentPart(part: Record<string, JsonValue>) {
  const fileName = String(part.fileName ?? "document");
  const url = String(part.url ?? "");
  const entry = fileEntryFromApiUrl(url);
  // 3-4: Same as above — read cache only + background extraction.
  const extractedText = entry ? readExtractedTextSync(entry).trim() : "";
  if (!extractedText && entry) ensureExtractedTextAsync(entry);
  return responseApiTextPart(
    extractedText ? documentPromptText(fileName, extractedText) : fallbackDocumentText({ fileName, url, entry: entry ?? null }),
    "user",
  );
}


export function responseApiImageGenerationItem(part: Record<string, JsonValue>) {
  const metadata = isRecord(part.metadata) ? part.metadata : {};
  const callId = String(metadata.openai_image_call_id ?? "").trim();
  if (!callId) return null;
  return { type: "image_generation_call", id: callId };
}


/** Convert UI messages to Responses API input items. includeReasoningItems controls whether
 *  historical reasoning items ({type:"reasoning", summary:[...]}) are replayed: OpenAI-specific,
 *  rejected with 400 by third-party endpoints (e.g. Volcengine). Defaults to true. */
export function responseApiMessagesFromUiMessages(messages: Message[], targetModel?: Model, includeReasoningItems = true) {
  const stripImageForOcr = targetModel ? !supportsInputModality(targetModel, "IMAGE") : false;
  const items: ApiMessage[] = [];
  for (const messageValue of messages) {
    if (messageValue.role === "SYSTEM") continue;
    if (messageValue.role === "ASSISTANT") {
      const contentBuffer: JsonValue[] = [];
      const flushContent = () => {
        const content = responseApiContentFromUiParts(contentBuffer, "assistant");
        const hasContent = typeof content === "string"
          ? content.trim().length > 0
          : Array.isArray(content) && content.length > 0;
        if (hasContent) items.push({ role: "assistant", content });
        contentBuffer.length = 0;
      };
      for (const part of messageValue.parts) {
        if (!isRecord(part)) continue;
        if (part.type === "reasoning") {
          flushContent();
          if (includeReasoningItems) {
            const reasoningItem = responseApiReasoningItem(part);
            if (reasoningItem) items.push(reasoningItem);
          }
          continue;
        }
        if (part.type === "image") {
          const imageCall = responseApiImageGenerationItem(part);
          if (imageCall) {
            flushContent();
            items.push(imageCall);
            continue;
          }
          contentBuffer.push(part);
          continue;
        }
        if (part.type === "text" || part.type === "document" || part.type === "audio" || part.type === "video") {
          if (part.type === "document") contentBuffer.push(responseApiDocumentPart(part));
          else if (part.type === "audio" || part.type === "video") contentBuffer.push(responseApiTextPart(`[${part.type}: ${String(part.url ?? "")}]`, "assistant"));
          else contentBuffer.push(part);
          continue;
        }
        if (part.type === "tool") {
          flushContent();
          items.push({
            type: "function_call",
            call_id: String(part.toolCallId ?? ""),
            name: String(part.toolName ?? ""),
            arguments: toolArgumentsJson(part.input),
          });
          items.push({
            type: "function_call_output",
            call_id: String(part.toolCallId ?? ""),
            output: toolResultTextForApi(part),
          });
        }
      }
      flushContent();
      continue;
    }
    const role = messageValue.role === "TOOL" ? "tool" : "user";
    const contentParts = documentPartsFirst(messageValue.parts)
      .map((part) => {
        if (!isRecord(part)) return null;
        if (part.type === "text") return part;
        if (part.type === "image") return responseApiImagePart(part, role, stripImageForOcr);
        if (part.type === "document") return responseApiDocumentPart(part);
        if (part.type === "audio" || part.type === "video") return responseApiTextPart(`[${part.type}: ${String(part.url ?? "")}]`, role);
        return null;
      })
      .filter(Boolean) as JsonValue[];
    const content = responseApiContentFromUiParts(contentParts, role);
    const hasContent = typeof content === "string"
      ? content.trim().length > 0
      : Array.isArray(content) && content.length > 0;
    if (hasContent) items.push({ role, content });
  }
  return items;
}


export function isModelAllowTemperature(modelItem: Model) {
  // Thin wrapper over request-dialect.isSamplingLockedModel (o-series / exact gpt-5 / Kimi K2.5+).
  // Used by both main orchestrator and auxiliary calls for temperature/top_p.
  return !isSamplingLockedModel(modelItem.modelId);
}


export function hostOfProvider(providerItem: Provider) {
  try {
    return new URL(providerItem.baseUrl).hostname;
  } catch {
    return "";
  }
}


export function reasoningPayloadForProvider(providerItem: Provider, modelItem: Model, level: string | null | undefined) {
  if (!supportsAbility(modelItem, "REASONING")) return {};
  const normalized = reasoningLevelNormalized(level);
  const enabled = normalized !== "off";
  const host = hostOfProvider(providerItem);
  if (host === "api.mistral.ai") return {}; // Mistral does not support reasoning params
  if (host === "openrouter.ai") {
    if (normalized === "off") return { reasoning: { effort: "none" } };
    if (normalized === "auto") return { reasoning: { enabled: true } };
    return { reasoning: { effort: normalized } };
  }
  if (host === "dashscope.aliyuncs.com") {
    // qwen3.8 series: reasoning_effort is the recommended control (default xhigh, off -> none,
    // max/high -> xhigh, minimal -> low via request-dialect). Mutually exclusive with legacy
    // enable_thinking/thinking_budget. Omit on auto to use server default.
    if (isDashScopeEffortQwenModel(modelItem.modelId)) {
      if (normalized === "auto") return {};
      return { reasoning_effort: DASHSCOPE_QWEN38_EFFORT_BY_LEVEL[normalized as keyof typeof DASHSCOPE_QWEN38_EFFORT_BY_LEVEL] ?? "xhigh" };
    }
    // Direct kimi-k3: supports false to disable thinking + reasoning_effort (max/high/low).
    // Omit effort when off; otherwise map via K3 table (same as official Moonshot).
    if (isKimiK3Model(modelItem.modelId)) {
      if (normalized === "off") return { enable_thinking: false };
      if (normalized === "auto") return {};
      return { enable_thinking: true, reasoning_effort: effortLowHighMaxFor(normalized) ?? "high" };
    }
    // Qwen3-3.7/VL hybrid thinking & direct GLM: uses enable_thinking + thinking_budget
    // (Bailian supports thinking_budget for Qwen3 and direct GLM/Kimi, except kimi-k3 handled above).
    const result: Record<string, any> = { enable_thinking: enabled };
    if (normalized !== "auto") result.thinking_budget = budgetTokensFor(normalized);
    return result;
  }
  if (host === "api.siliconflow.cn") {
    // Whitelist single source in request-dialect (shared with workspace engine via model-bridge).
    // Hosted V4 / GLM-5.2 also accept reasoning_effort alongside enable_thinking.
    if (!SILICONFLOW_THINKING_MODELS.has(modelItem.modelId)) return {};
    const sfEffort = enabled && normalized !== "auto" && isSiliconFlowEffortModel(modelItem.modelId) ? normalized : undefined;
    return { enable_thinking: enabled, ...(sfEffort ? { reasoning_effort: sfEffort } : {}) };
  }
  if (host === "api.moonshot.cn") {
    // Per-generation Kimi thinking semantics (generation check and K3 level table in request-dialect):
    // - K3: always-on thinking, thinking param removed; uses top-level reasoning_effort (low/high/max,
    //   default max). Cannot disable (off -> low); omit on auto.
    // - K2.7-code: always-on thinking, {type:"disabled"} errors; omit thinking.
    // - K2.6: thinking{type} toggle; requires explicit keep:"all" when enabled (#1586).
    // - Others (K2.5/kimi-latest): standard thinking{type} toggle.
    if (isKimiK3Model(modelItem.modelId)) {
      if (normalized === "auto") return {};
      if (!enabled) return { reasoning_effort: "low" };
      return { reasoning_effort: effortLowHighMaxFor(normalized) ?? "high" };
    }
    if (isKimiK27Model(modelItem.modelId)) return {};
    const thinking: Record<string, any> = { type: enabled ? "enabled" : "disabled" };
    if (enabled && isKimiK26Model(modelItem.modelId)) thinking.keep = "all";
    return { thinking };
  }
  if (["ark.cn-beijing.volces.com", "open.bigmodel.cn", "api.deepseek.com"].includes(host)) {
    // Effort extension for thinking:{type} ecosystem (shared with pi engine via thinkingLevelMap):
    // - Official DeepSeek: v4 table (xhigh -> high, distinct from K3 table);
    // - Zhipu GLM-5.2+: 5.3 uses narrow table (max/high/low), 5.2 passes through, <=5.1 omits effort;
    // - Volcengine Ark Doubao Seed 2.x: seed2 table (minimal/low/medium/high); older omits effort.
    let effort: string | undefined;
    if (enabled && normalized !== "auto") {
      if (host === "api.deepseek.com") {
        effort = deepseekEffortFor(normalized);
      } else if (host === "open.bigmodel.cn" && isZhipuEffortModel(modelItem.modelId)) {
        effort = isZhipuGlm53Model(modelItem.modelId)
          ? (ZHIPU_GLM53_EFFORT_BY_LEVEL as Record<string, string>)[normalized]
          : normalized;
      } else if (host === "ark.cn-beijing.volces.com" && isArkSeed2Model(modelItem.modelId)) {
        effort = (ARK_SEED2_EFFORT_BY_LEVEL as Record<string, string>)[normalized];
      }
    }
    // Zhipu always-thinking models (GLM-5.3/4.7/4.5V): sending disabled returns 400;
    // omit thinking to use model default.
    if (host === "open.bigmodel.cn" && isZhipuForcedThinkingModel(modelItem.modelId) && !enabled) return {};
    return { thinking: { type: enabled ? "enabled" : "disabled" }, ...(effort ? { reasoning_effort: effort } : {}) };
  }
  if (host === "integrate.api.nvidia.com") {
    if (normalized === "auto") return {};
    if (modelItem.modelId.toLowerCase().includes("deepseek-v4")) {
      // Aligned with Android ChatCompletionsAPI: xhigh/max -> "max", other non-off -> "high".
      if (normalized === "xhigh" || normalized === "max") return { reasoning_effort: "max" };
      if (normalized === "off") return { reasoning_effort: "none" };
      return { reasoning_effort: "high" };
    }
    // Non-deepseek NVIDIA: maps "none" → "low", passes everything else through (Android: level.effort)
    if (normalized === "off") return { reasoning_effort: "low" };
    return { reasoning_effort: normalized };
  }
  if (host === "chat.intern-ai.org.cn") return { thinking_mode: enabled };
  // Official Xiaomi MiMo (api.xiaomimimo.com and token-plan-cn): uses thinking:{type} without
  // effort/keep (aligned with Android ChatCompletionsAPI).
  if (isMiMoOfficialHost(host)) return { thinking: { type: enabled ? "enabled" : "disabled" } };
  // issue10: Gemini via OpenAI-compatible endpoints requires extra_body.google.thinking_config
  // with include_thoughts to return reasoning. Gemini 3 uses thinking_level; 2.5 uses thinking_budget.
  if (/\bgemini[-._]?\d/i.test(modelItem.modelId)) {
    const useThinkingLevel = isThinkingLevelGeminiModel(modelItem.modelId);
    const isGeminiPro = /2[.-]5.*pro/i.test(modelItem.modelId);
    const thinkingConfig: Record<string, any> = { include_thoughts: true };
    if (normalized === "off") {
      if (useThinkingLevel) {
        // Same as native path: "off" maps to the model's lowest thinking level (from request-dialect).
        thinkingConfig.thinking_level = gemini3ThinkingLevelFor(modelItem.modelId, "minimal");
      } else if (!isGeminiPro) {
        thinkingConfig.thinking_budget = 0;
        thinkingConfig.include_thoughts = false;
      }
    } else if (normalized !== "auto") {
      if (useThinkingLevel) {
        thinkingConfig.thinking_level = gemini3ThinkingLevelFor(modelItem.modelId, normalized);
      } else {
        thinkingConfig.thinking_budget = budgetTokensFor(normalized);
      }
    }
    return { extra_body: { google: { thinking_config: thinkingConfig } } };
  }
  // Android default else branch: passes effort through as-is (including "xhigh").
  // OFF maps to "none" (official completions accepts none since GPT-5.1+; Android 40426e93
  // dropped the old off→low clamp), AUTO sends no field.
  if (normalized === "auto") return {};
  // K3 via passthrough proxies (unknown host) also only accepts low/high/max (shared table in
  // request-dialect). Gateway hosts (OpenRouter/DashScope) returned above. K3 rejects "none",
  // so "off" maps to "low" instead of falling through below.
  if (isKimiK3Model(modelItem.modelId)) {
    return { reasoning_effort: normalized === "off" ? "low" : effortLowHighMaxFor(normalized) ?? "high" };
  }
  if (normalized === "off") return { reasoning_effort: "none" };
  return { reasoning_effort: normalized };
}


export function auxiliaryReasoningPayloadForProvider(providerItem: Provider, modelItem: Model, level: string | null | undefined) {
  if (!level || !supportsAbility(modelItem, "REASONING")) return {};
  return reasoningPayloadForProvider(providerItem, modelItem, level);
}


