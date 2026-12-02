// inference-engine/openai-sse.ts — OpenAI/Responses SSE parsing and stream reading helpers.
// Extracted from providers.ts (behavior-preserving). Re-exported from providers for existing importers.

import { readWithIdleTimeout } from "../foundation/net";
import { normalizeGeneratedImageUrl } from "./parts";
import { STREAM_IDLE_TIMEOUT_MS } from "./tool-loop";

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
