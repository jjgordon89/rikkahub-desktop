// pi-engine/attachments.ts — User message attachments -> pi prompt input (P4 attachment design)
//
// Design: pi AgentSession.prompt(text, { images }) natively supports images (ImageContent:
// base64+mimeType, agent-session.ts:242). Other non-text attachments (docs/media placeholders/OCR)
// are already textified in the chat engine — both share contentPartsForApi
// (inference-engine/message-builder): full doc text prepended (issue6 long-context), image OCR
// fallback when model lacks IMAGE capability, and data URL materialization are inherited as-is.
//
// Ordering note: pi images are attached as a list alongside the message rather than interleaved
// between text segments; text items are concatenated in order and images follow — equivalent to
// separate content blocks in Claude/OpenAI messages.

import type { MessagePart, Model } from "../foundation/types";
import { contentPartsForApi, parseDataUrl } from "../inference-engine/message-builder";

export interface PiPromptInput {
  text: string;
  images: Array<{ type: "image"; data: string; mimeType: string }>;
}

/** Last user message parts -> pi prompt input. Empty text means nothing to send (caller rejects). */
export function piPromptInputFromParts(parts: MessagePart[], model: Model): PiPromptInput {
  const content = contentPartsForApi(parts, model);
  const texts: string[] = [];
  const images: PiPromptInput["images"] = [];
  for (const entry of content) {
    if (entry?.type === "text") {
      const text = String(entry.text ?? "");
      if (text) texts.push(text);
      continue;
    }
    if (entry?.type === "image_url") {
      const url = String(entry.image_url?.url ?? "");
      const parsed = parseDataUrl(url);
      // Non-data URL (e.g. remote http image): pi process cannot fetch it; fall back to placeholder text
      // matching the chat engine Claude path claudeBlocksFromUiParts.
      if (parsed) images.push({ type: "image", data: parsed.data, mimeType: parsed.mime });
      else if (url) texts.push(`[Image: ${url}]`);
    }
  }
  return { text: texts.join("\n\n").trim(), images };
}
