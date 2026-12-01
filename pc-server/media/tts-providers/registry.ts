// media/tts-providers/registry.ts — Online TTS provider registry (§4.5)
// Rule: each provider is a declarative spec declaring only its differences (endpoint/headers/body/parse/mime);
// shared scaffolding (apiKey check, 120s timeout, addLog, {audio,mime,provider} wrapper) lives in
// generateSpeechWithTtsProvider in media/tts.ts.
//
// Protocol fields match Android speech/src/main/java/me/rerere/tts/provider/providers/*.kt verbatim.
// Refactor invariant: the 8 existing providers' endpoint/headers/body remain byte-identical
// (except qwen's planned breaking upgrade, see normalize migration), locked by registry.test.ts.

import type { JsonValue, TtsProvider } from "../../foundation/types";

// Online only (requires apiKey + endpoint); system uses Windows System.Speech and is excluded.
export type OnlineTtsType = Exclude<TtsProvider["type"], "system">;

export interface TtsProviderSpec {
  endpoint(p: TtsProvider): string;
  headers(p: TtsProvider): Record<string, string>;
  body(p: TtsProvider, text: string): Record<string, JsonValue>;
  parse(p: TtsProvider, response: Response): Promise<Buffer>;
  mime(p: TtsProvider): string;
}

function trimBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

// ---- Audio parsing helpers (moved from media/tts.ts, reused by spec.parse) ----

export function pcm16ToWav(pcm: Buffer, sampleRate = 24000, channels = 1): Buffer {
  const bitsPerSample = 16;
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const blockAlign = (channels * bitsPerSample) / 8;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function decodeHexBytes(hexString: string): Buffer {
  const clean = hexString.replace(/\s+/g, "");
  if (!clean || clean.length % 2 !== 0) return Buffer.alloc(0);
  return Buffer.from(clean, "hex");
}

// Collect SSE streaming audio: pass each event's data payload to parseData; blank line ends a frame.
async function collectSseAudio(
  response: Response,
  parseData: (data: string) => Buffer | null,
): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: Buffer[] = [];
  let buffer = "";
  let currentData = "";
  while (true) {
    const { value, done } = await reader.read();
    if (value) {
      buffer += decoder.decode(value, { stream: !done });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line.startsWith("data:")) {
          currentData += line.slice(5).trim();
        } else if (line.trim() === "" && currentData) {
          const audio = parseData(currentData);
          if (audio?.length) chunks.push(audio);
          currentData = "";
        }
      }
    }
    if (done) break;
  }
  if (currentData) {
    const audio = parseData(currentData);
    if (audio?.length) chunks.push(audio);
  }
  return Buffer.concat(chunks);
}

// Non-streaming full binary response (shared by openai/groq/xai/elevenlabs/step/fish-audio).
async function parseWholeBuffer(response: Response): Promise<Buffer> {
  return Buffer.from(await response.arrayBuffer());
}

const bearer = (p: TtsProvider): Record<string, string> => ({
  Authorization: `Bearer ${p.apiKey}`,
  "Content-Type": "application/json",
});

// ---- Registry ----

export const TTS_PROVIDER_REGISTRY: Record<OnlineTtsType, TtsProviderSpec> = {
  openai: {
    endpoint: (p) => `${trimBase(p.baseUrl)}/audio/speech`,
    headers: bearer,
    body: (p, text) => ({
      model: p.model || "gpt-4o-mini-tts",
      input: text,
      voice: p.voice || "alloy",
      response_format: "mp3",
    }),
    parse: (_p, response) => parseWholeBuffer(response),
    mime: () => "audio/mpeg",
  },

  groq: {
    endpoint: (p) => `${trimBase(p.baseUrl)}/audio/speech`,
    headers: bearer,
    body: (p, text) => ({
      model: p.model || "canopylabs/orpheus-v1-english",
      input: text,
      voice: p.voice || "austin",
      response_format: "wav",
    }),
    parse: (_p, response) => parseWholeBuffer(response),
    mime: () => "audio/wav",
  },

  gemini: {
    endpoint: (p) =>
      `${trimBase(p.baseUrl)}/models/${p.model || "gemini-2.5-flash-preview-tts"}:generateContent`,
    headers: (p) => ({ "x-goog-api-key": p.apiKey, "Content-Type": "application/json" }),
    body: (p, text) => ({
      contents: [{ parts: [{ text }] }],
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: p.voiceName || "Kore" } } },
      },
      model: p.model || "gemini-2.5-flash-preview-tts",
    }),
    parse: async (_p, response) => {
      const raw = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      const candidates = Array.isArray(raw.candidates) ? raw.candidates : [];
      const first = candidates[0] as Record<string, unknown> | undefined;
      const content = first?.content as Record<string, unknown> | undefined;
      const parts = Array.isArray(content?.parts) ? content.parts : [];
      const part = parts[0] as Record<string, unknown> | undefined;
      const inlineData = part?.inlineData as Record<string, unknown> | undefined;
      const data = typeof inlineData?.data === "string" ? inlineData.data : "";
      if (!data) throw new Error("No audio data returned from Gemini TTS");
      return pcm16ToWav(Buffer.from(data, "base64"), 24000, 1);
    },
    mime: () => "audio/wav",
  },

  minimax: {
    endpoint: (p) => `${trimBase(p.baseUrl)}/t2a_v2`,
    headers: bearer,
    body: (p, text) => {
      // emotion is optional: empty string ("auto") omits the field so MiniMax picks automatically
      // (sending "" is rejected). Only voice_id/speed are always sent in voice_setting.
      const voiceSetting: Record<string, JsonValue> = {
        voice_id: p.voiceId || "female-shaonv",
        speed: Number(p.speed ?? 1),
      };
      if (p.emotion) voiceSetting.emotion = p.emotion;
      return {
        model: p.model || "speech-2.6-turbo",
        text,
        stream: true,
        output_format: "hex",
        stream_options: { exclude_aggregated_audio: true },
        voice_setting: voiceSetting,
      };
    },
    parse: (_p, response) =>
      collectSseAudio(response, (data) => {
        if (data === "[DONE]") return null;
        const raw = JSON.parse(data || "{}") as { data?: { audio?: string } };
        return decodeHexBytes(raw.data?.audio ?? "");
      }),
    mime: () => "audio/mpeg",
  },

  // qwen-audio-3.0 (§4.5 upgrade): endpoint switched to SpeechSynthesizer, language_type removed,
  // format/sample_rate added. Legacy qwen3-tts prefix models are migrated in normalize.
  qwen: {
    endpoint: (p) => `${trimBase(p.baseUrl)}/services/audio/tts/SpeechSynthesizer`,
    headers: (p) => ({
      Authorization: `Bearer ${p.apiKey}`,
      "Content-Type": "application/json",
      "X-DashScope-SSE": "enable",
    }),
    body: (p, text) => ({
      model: p.model || "qwen-audio-3.0-tts-flash",
      input: {
        text,
        voice: p.voice || "longanhuan_v3.6",
        format: p.format || "wav",
        sample_rate: Number(p.sampleRate ?? 24000),
      },
    }),
    parse: async (p, response) => {
      const pcm = await collectSseAudio(response, (data) => {
        const raw = JSON.parse(data || "{}") as { output?: { audio?: { data?: string } } };
        const encoded = raw.output?.audio?.data ?? "";
        return encoded ? Buffer.from(encoded, "base64") : null;
      });
      // Server returns audio in input.format; wav is raw PCM needing a WAV header, mp3/opus pass through.
      return (p.format || "wav") === "wav" ? pcm16ToWav(pcm, Number(p.sampleRate ?? 24000), 1) : pcm;
    },
    mime: (p) => ((p.format || "wav") === "wav" ? "audio/wav" : `audio/${p.format}`),
  },

  xai: {
    endpoint: (p) => `${trimBase(p.baseUrl)}/tts`,
    headers: bearer,
    body: (p, text) => ({
      text,
      voice_id: p.voiceId || "eve",
      language: p.language || "auto",
    }),
    parse: (_p, response) => parseWholeBuffer(response),
    mime: () => "audio/mpeg",
  },

  mimo: {
    endpoint: (p) => `${trimBase(p.baseUrl)}/chat/completions`,
    // MiMo passes token in api-key header (not Authorization: Bearer).
    headers: (p) => ({ "api-key": p.apiKey, "Content-Type": "application/json" }),
    body: (p, text) => ({
      model: p.model || "mimo-v2.5-tts",
      messages: [{ role: "assistant", content: text }],
      audio: { format: "pcm16", voice: p.voice || "mimo_default" },
      stream: true,
    }),
    parse: async (_p, response) => {
      const pcm = await collectSseAudio(response, (data) => {
        if (data === "[DONE]") return null;
        const raw = JSON.parse(data || "{}") as {
          choices?: Array<{ delta?: { audio?: { data?: string } } }>;
        };
        const encoded = raw.choices?.[0]?.delta?.audio?.data ?? "";
        return encoded ? Buffer.from(encoded, "base64") : null;
      });
      return pcm16ToWav(pcm, 24000, 1);
    },
    mime: () => "audio/wav",
  },

  // ---- §4.5 Three new providers (protocol aligned verbatim with Android) ----

  elevenlabs: {
    endpoint: (p) =>
      `${trimBase(p.baseUrl)}/v1/text-to-speech/${p.voiceId || "JBFqnCBsd6RMkjVDRZzb"}?output_format=mp3_44100_128`,
    headers: (p) => ({ "xi-api-key": p.apiKey, "Content-Type": "application/json" }),
    body: (p, text) => ({
      text,
      model_id: p.model || "eleven_multilingual_v2",
      voice_settings: {
        stability: Number(p.stability ?? 0.5),
        similarity_boost: Number(p.similarityBoost ?? 0.75),
      },
    }),
    parse: (_p, response) => parseWholeBuffer(response),
    mime: () => "audio/mpeg",
  },

  step: {
    endpoint: (p) => `${trimBase(p.baseUrl)}/v1/audio/speech`,
    headers: (p) => ({
      Authorization: `Bearer ${p.apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/octet-stream",
    }),
    body: (p, text) => {
      // camelCase fields (Step official SDK convention); instruction applies only to stepaudio-2.5-tts and is omitted when empty.
      const body: Record<string, JsonValue> = {
        model: p.model || "step-tts-mini",
        input: text,
        voice: p.voice || "elegantgentle-female",
        responseFormat: p.responseFormat || "mp3",
        speed: Number(p.speed ?? 1),
        volume: Number(p.volume ?? 1),
        sampleRate: Number(p.sampleRate ?? 24000),
      };
      if (p.instruction && p.instruction.trim()) body.instruction = p.instruction;
      return body;
    },
    parse: (_p, response) => parseWholeBuffer(response),
    mime: (p) => `audio/${p.responseFormat || "mp3"}`,
  },

  "fish-audio": {
    endpoint: (p) => `${trimBase(p.baseUrl)}/v1/tts`,
    // FishAudio puts model in header (not body); reference_id is cloned voice, omitted when empty.
    headers: (p) => ({
      Authorization: `Bearer ${p.apiKey}`,
      "Content-Type": "application/json",
      model: p.model || "s2.1-pro",
    }),
    body: (p, text) => {
      const body: Record<string, JsonValue> = {
        text,
        format: p.format || "mp3",
        temperature: Number(p.temperature ?? 0.7),
        top_p: Number(p.topP ?? 0.7),
        prosody: { speed: Number(p.speed ?? 1) },
        chunk_length: Number(p.chunkLength ?? 300),
        normalize: p.normalize ?? true,
        latency: p.latency || "normal",
      };
      if (p.referenceId && p.referenceId.trim()) body.reference_id = p.referenceId;
      return body;
    },
    parse: (_p, response) => parseWholeBuffer(response),
    mime: (p) => `audio/${p.format || "mp3"}`,
  },

  // volcengine (Doubao Speech V3 unidirectional SSE, aligned with Android VolcengineTTSProvider):
  // Each event data is JSON {code,message,data}, code 20000000 = final frame; audio is base64 MP3.
  // X-Api-Request-Id must be a fresh UUID per synthesis (reusing it causes dedup frame drops);
  // X-Api-Resource-Id binds to the console service (mismatch is the most common 403 cause).
  volcengine: {
    endpoint: (p) => `${trimBase(p.baseUrl)}/api/v3/tts/unidirectional/sse`,
    headers: (p) => ({
      Accept: "text/event-stream",
      "Content-Type": "application/json",
      "X-Api-Key": p.apiKey.trim(),
      "X-Api-Resource-Id": (p.resourceId || "seed-tts-2.0").trim(),
      "X-Api-Request-Id": crypto.randomUUID(),
    }),
    body: (p, text) => ({
      user: { uid: p.id },
      req_params: {
        text,
        speaker: (p.speaker || "zh_female_vv_uranus_bigtts").trim(),
        audio_params: {
          format: "mp3",
          // Volcengine speech rate scale: 0 = normal, -50 = half speed, 100 = double speed (aligned with Android coerceIn).
          speech_rate: Math.max(-50, Math.min(100, Math.round(Number(p.speechRate ?? 0)))),
        },
      },
    }),
    parse: (_p, response) =>
      collectSseAudio(response, (data) => {
        if (data === "[DONE]") return null;
        const raw = JSON.parse(data || "{}") as { code?: number; message?: string; data?: string };
        if (raw.code !== 0 && raw.code !== 20000000) {
          throw new Error(`Volcengine TTS error ${raw.code}: ${raw.message ?? ""}`);
        }
        const encoded = raw.data ?? "";
        return encoded ? Buffer.from(encoded, "base64") : null;
      }),
    mime: () => "audio/mpeg",
  },
};

// Single source for provider types: consumed by media/tts.ts normalize and api/handlers/media.ts detail route.
export const TTS_PROVIDER_TYPES: readonly TtsProvider["type"][] = [
  "system",
  ...(Object.keys(TTS_PROVIDER_REGISTRY) as OnlineTtsType[]),
];
