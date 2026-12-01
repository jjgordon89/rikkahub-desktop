// foundation/types/android-contract.ts — Single source of truth for Android cross-platform contract discriminants.
// Shared by backup/android-contract-sync.test.ts (verified against Android Kotlin @SerialName)
// and backup/export.ts (downgrades/filters discriminants unknown to Android).

export { PC_KNOWN_ASR_TYPES } from "./index";

// ── Android discriminants (vendored from Android Kotlin @SerialName) ──────────
// Source modules (verified 2026-09-19):
// - search/src/main/java/me/rerere/search/SearchService.kt   sealed SearchServiceOptions
// - ai/src/main/java/me/rerere/ai/ui/UIMessagePart.kt        sealed UIMessagePart
// - ai/src/main/java/me/rerere/ai/ui/UIMessageAnnotation.kt  sealed UIMessageAnnotation
// - speech/.../tts/provider/TTSProviderSetting.kt            sealed TTSProviderSetting
// - speech/.../asr/ASRProviderSetting.kt                     sealed ASRProviderSetting

export const ANDROID_SEARCH_SERVICE_TYPES: ReadonlySet<string> = new Set([
  "bing_local", "zhipu", "tavily", "exa", "searxng", "linkup", "brave", "metaso", "ollama",
  "perplexity", "firecrawl", "jina", "bocha", "rikkahub", "grok", "tinyfish", "serper", "custom_js",
  "doubao",
]);

/** All Android UIMessagePart discriminants (including @Deprecated search/tool_call/tool_result and 2.5.x server_tool). */
export const ANDROID_MESSAGE_PART_TYPES: ReadonlySet<string> = new Set([
  "text", "image", "video", "audio", "document", "reasoning",
  "search", "tool_call", "tool_result", "tool", "server_tool",
]);

export const ANDROID_ANNOTATION_TYPES: ReadonlySet<string> = new Set(["url_citation"]);

export const ANDROID_TTS_PROVIDER_TYPES: ReadonlySet<string> = new Set([
  "openai", "gemini", "system", "minimax", "qwen", "groq", "xai", "mimo",
  "elevenlabs", "step", "fish-audio", "volcengine",
]);

export const ANDROID_ASR_PROVIDER_TYPES: ReadonlySet<string> = new Set([
  "openai_realtime", "dashscope", "volcengine", "mimo", "step",
]);
