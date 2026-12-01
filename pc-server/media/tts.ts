// media/tts.ts — Text-to-speech (provider defaults/normalization + synthesis entry; registry handles protocols)

import type { TtsProvider } from "../foundation/types";
import { fetchWithTimeout } from "../foundation/net";
import { RetryableHttpError, withRetry } from "../foundation/retry";
import { id, isRecord, mergeById } from "../foundation/utils";
import { state } from "../persistence/json-store";
import { jsonBody, textBody } from "../model-providers";
import { synthesizeSystemTtsToWav } from "../tools";
import { addLog } from "../api/logs";
import { reportError } from "../observability/app-errors";
import { TTS_PROVIDER_REGISTRY, TTS_PROVIDER_TYPES, type OnlineTtsType } from "./tts-providers/registry";

export const DEFAULT_SYSTEM_TTS_ID = "026a01a2-c3a0-4fd5-8075-80e03bdef200";

export function defaultTtsProvider(type: TtsProvider["type"] = "system"): TtsProvider {
  if (type === "openai") {
    return {
      type,
      id: id(),
      name: "OpenAI TTS",
      apiKey: "",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini-tts",
      voice: "alloy",
    };
  }
  if (type === "gemini") {
    return {
      type,
      id: id(),
      name: "Gemini TTS",
      apiKey: "",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      model: "gemini-2.5-flash-preview-tts",
      voiceName: "Kore",
    };
  }
  if (type === "minimax") {
    return {
      type,
      id: id(),
      name: "MiniMax TTS",
      apiKey: "",
      baseUrl: "https://api.minimaxi.com/v1",
      model: "speech-2.8-hd",
      voiceId: "female-shaonv",
      // Empty string == "Auto" in the UI dropdown == omit the `emotion` field entirely from
      // the request body so MiniMax picks an emotion based on the text. Switching the default
      // from "calm" to auto matches Android's default behavior on the Kotlin side.
      emotion: "",
      speed: 1,
    };
  }
  if (type === "qwen") {
    return {
      type,
      id: id(),
      name: "Qwen TTS",
      apiKey: "",
      // qwen-audio-3.0 (§4.5): baseUrl contains {WorkspaceId} placeholder for Alibaba Bailian workspace ID.
      baseUrl: "https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/api/v1",
      model: "qwen-audio-3.0-tts-flash",
      voice: "longanhuan_v3.6",
      format: "wav",
      sampleRate: 24000,
    };
  }
  if (type === "groq") {
    return {
      type,
      id: id(),
      name: "Groq TTS",
      apiKey: "",
      baseUrl: "https://api.groq.com/openai/v1",
      model: "canopylabs/orpheus-v1-english",
      voice: "austin",
    };
  }
  if (type === "xai") {
    return {
      type,
      id: id(),
      name: "xAI TTS",
      apiKey: "",
      baseUrl: "https://api.x.ai/v1",
      voiceId: "eve",
      language: "auto",
    };
  }
  if (type === "mimo") {
    return {
      type,
      id: id(),
      name: "MiMo TTS",
      apiKey: "",
      baseUrl: "https://api.xiaomimimo.com/v1",
      model: "mimo-v2.5-tts",
      voice: "mimo_default",
    };
  }
  if (type === "elevenlabs") {
    return {
      type,
      id: id(),
      name: "ElevenLabs TTS",
      apiKey: "",
      baseUrl: "https://api.elevenlabs.io",
      model: "eleven_multilingual_v2",
      voiceId: "JBFqnCBsd6RMkjVDRZzb",
      stability: 0.5,
      similarityBoost: 0.75,
    };
  }
  if (type === "step") {
    return {
      type,
      id: id(),
      name: "Step TTS",
      apiKey: "",
      baseUrl: "https://api.stepfun.com",
      model: "step-tts-mini",
      voice: "elegantgentle-female",
      responseFormat: "mp3",
      speed: 1,
      volume: 1,
      sampleRate: 24000,
      instruction: "",
    };
  }
  if (type === "fish-audio") {
    return {
      type,
      id: id(),
      name: "Fish Audio TTS",
      apiKey: "",
      baseUrl: "https://api.fish.audio",
      model: "s2.1-pro",
      referenceId: "",
      temperature: 0.7,
      speed: 1,
      format: "mp3",
      topP: 0.7,
      chunkLength: 300,
      normalize: true,
      latency: "normal",
    };
  }
  if (type === "volcengine") {
    return {
      type,
      id: id(),
      name: "Volcengine TTS",
      apiKey: "",
      baseUrl: "https://openspeech.bytedance.com",
      resourceId: "seed-tts-2.0",
      speaker: "zh_female_vv_uranus_bigtts",
      speechRate: 0,
    };
  }
  return {
    type: "system",
    id: DEFAULT_SYSTEM_TTS_ID,
    name: "System TTS",
    apiKey: "",
    baseUrl: "",
    speechRate: 1,
    pitch: 1,
  };
}

export function defaultTtsProviders(): TtsProvider[] {
  return [
    defaultTtsProvider("system"),
  ];
}

// qwen-audio-3.0 voice set (§4.5; matches Android TTSProviderConfigure.kt:591).
// Used for migration: legacy qwen3-tts English voices (e.g. Cherry) outside this set reset to default.
const QWEN_AUDIO3_VOICES = new Set([
  "longanlingxin", "longanlufeng",
  "longanfengyue", "longanyuanfei", "longanlingxi", "longanxiaoxin",
  "longanhuan_v3.6", "longjielidou_v3.6", "longpaopao_v3.6",
  "longhuohuo_v3.6", "longchuanshu_v3.6", "loongmary",
  "loongeva_v3.6", "loongjohn",
]);

// qwen-audio-3.0 breaking upgrade (§4.5): only migrate fields matching known legacy defaults.
function migrateQwenProvider(item: Record<string, unknown>): Record<string, unknown> {
  const migrated = { ...item };
  const model = String(item.model ?? "");
  const baseUrl = String(item.baseUrl ?? "");
  const voice = String(item.voice ?? "");
  if (model.startsWith("qwen3-tts")) migrated.model = "qwen-audio-3.0-tts-flash";
  if (baseUrl === "https://dashscope.aliyuncs.com/api/v1") {
    migrated.baseUrl = "https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/api/v1";
  }
  if (voice && !QWEN_AUDIO3_VOICES.has(voice)) migrated.voice = "longanhuan_v3.6";
  return migrated;
}

function migrateMimoProvider(item: Record<string, unknown>): Record<string, unknown> {
  // mimo-v2-tts -> mimo-v2.5-tts (default string upgrade only; custom models untouched).
  return String(item.model ?? "") === "mimo-v2-tts" ? { ...item, model: "mimo-v2.5-tts" } : item;
}

// MiniMax default model 2.6-turbo -> 2.8-hd (matches Android 5078ce19; custom models untouched).
function migrateMinimaxProvider(item: Record<string, unknown>): Record<string, unknown> {
  return String(item.model ?? "") === "speech-2.6-turbo" ? { ...item, model: "speech-2.8-hd" } : item;
}

export function normalizeTtsProviders(value: unknown): TtsProvider[] {
  const defaults = defaultTtsProviders();
  const raw = Array.isArray(value) ? value.filter(isRecord) : [];
  // backup C4/B2: warn once in error center when mobile-only TTS types are preserved verbatim.
  const preservedTypes = [...new Set(raw.map((i) => String(i.type ?? "")).filter((t) => t && !TTS_PROVIDER_TYPES.includes(t as TtsProvider["type"])))];
  if (preservedTypes.length > 0) {
    reportError("media", "warn", `Detected ${preservedTypes.length} mobile-only TTS provider type(s) not yet supported on desktop; preserved verbatim for export: ${preservedTypes.join(", ")}`, undefined, "voice_provider_preserved", { kind: "tts", types: preservedTypes.join(",") });
  }
  const normalized = raw.map((item) => {
    const rawType = String(item.type ?? "");
    // Cross-platform round-trip fidelity (backup C4): preserve unknown mobile TTS types verbatim.
    const type = TTS_PROVIDER_TYPES.includes(rawType as TtsProvider["type"])
      ? rawType
      : rawType || "system";
    const isKnown = (TTS_PROVIDER_TYPES as readonly string[]).includes(type);
    const base = isKnown ? defaultTtsProvider(type as TtsProvider["type"]) : null;
    // Only run §4.5 migrations on known types; pass unknown mobile types through unchanged.
    const source = type === "qwen"
      ? migrateQwenProvider(item)
      : type === "mimo"
        ? migrateMimoProvider(item)
        : type === "minimax"
          ? migrateMinimaxProvider(item)
          : item;
    return {
      ...base,
      ...source,
      type,
      id: String(source.id ?? base?.id ?? id()),
      name: String(source.name ?? base?.name ?? type),
      apiKey: String(source.apiKey ?? ""),
      baseUrl: String(source.baseUrl ?? base?.baseUrl ?? ""),
    };
  });
  return mergeById(normalized, defaults);
}

function selectedTtsProvider(providerId?: string) {
  return state.settings.ttsProviders.find((provider) => provider.id === providerId)
    ?? state.settings.ttsProviders.find((provider) => provider.id === state.settings.selectedTTSProviderId)
    ?? state.settings.ttsProviders[0]
    ?? null;
}

export async function generateSpeechWithTtsProvider(text: string, providerId?: string, speedOverride?: number) {
  const provider = selectedTtsProvider(providerId);
  if (!provider) throw new Error("No TTS provider configured");
  const started = Date.now();
  if (provider.type === "system") {
    const speed = Number.isFinite(speedOverride) && (speedOverride as number) > 0
      ? (speedOverride as number)
      : Number(provider.speechRate ?? 1);
    const wavBytes = await synthesizeSystemTtsToWav(text, speed);
    addLog({
      providerId: provider.id,
      providerName: provider.name,
      url: "windows:System.Speech",
      ok: true,
      status: 200,
      kind: "provider:tts",
      durationMs: Date.now() - started,
      requestBody: text,
      responseBody: `${wavBytes.length} bytes audio/wav`,
    });
    return { audio: wavBytes, mime: "audio/wav", provider };
  }
  if (!provider.apiKey.trim()) throw new Error("TTS API Key is empty");
  // All online providers go through the registry (§4.5); shared key check/timeout/logging lives here.
  const spec = TTS_PROVIDER_REGISTRY[provider.type as OnlineTtsType];
  if (!spec) throw new Error(`Unknown TTS provider type: ${provider.type}`);
  const endpoint = spec.endpoint(provider);
  const headers = spec.headers(provider);
  const body = spec.body(provider, text);
  const mime = spec.mime(provider);
  const requestBody = jsonBody(body);
  // Auto-retry (§4.3, matches Android synthesizeWithRetry): exponential backoff on 408/429/5xx/network
  // errors (3 attempts); deterministic 400/401 fail immediately. Logs only the final attempt.
  const logOnce = (ok: boolean, status: number, durationStart: number, audio: Buffer | null, errorText?: string) => {
    addLog({
      providerId: provider.id,
      providerName: provider.name,
      url: endpoint,
      ok,
      status,
      kind: "provider:tts",
      durationMs: Date.now() - durationStart,
      method: "POST",
      requestHeaders: headers,
      requestBody,
      responseBody: ok && audio ? `${audio.length} bytes ${mime}` : textBody(errorText ?? ""),
      error: ok ? undefined : (errorText ?? "unknown"),
    });
  };
  const synthesize = async (): Promise<Buffer> => {
    const response = await fetchWithTimeout(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      timeoutMs: 120_000, // Long-text synthesis can take >30s
    });
    if (!response.ok) {
      // Read response body on failure for error details, then throw RetryableHttpError for retry classification.
      const errText = (await response.text().catch(() => "")).slice(0, 500);
      throw new RetryableHttpError(`TTS request failed: ${response.status} ${errText}`, response.status);
    }
    return spec.parse(provider, response);
  };
  const synthStart = Date.now();
  try {
    const audio = await withRetry(synthesize, {
      onRetry: ({ attempt, delayMs, error }) => {
        // Keep a single console warning per retry for troubleshooting (matches Android Log.w).
        const status = error instanceof RetryableHttpError ? error.statusCode : "network";
        console.warn(`[tts] ${provider.name} synthesis retry #${attempt} (last status ${status}, backoff ${delayMs}ms)`);
      },
    });
    logOnce(true, 200, synthStart, audio);
    return { audio, mime, provider };
  } catch (err) {
    const status = err instanceof RetryableHttpError ? err.statusCode : 502;
    logOnce(false, status, synthStart, null, err instanceof Error ? err.message : String(err));
    throw err;
  }
}
