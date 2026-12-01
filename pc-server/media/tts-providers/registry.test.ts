// media/tts-providers/registry.test.ts — TTS registry behavior lock (§4.5)
// Three guards:
//  1) Byte-level lock on 8 existing providers' endpoint/headers/body (except qwen's planned upgrade).
//  2) Three new providers aligned with Android: elevenlabs/step/fish-audio auth, body, and empty-omission.
//  3) normalize migrations: legacy qwen/mimo defaults upgrade silently, custom values untouched; single-source TTS_PROVIDER_TYPES.

import { describe, expect, test } from "bun:test";
import type { TtsProvider } from "../../foundation/types";
import { defaultTtsProvider, normalizeTtsProviders } from "../tts";
import { TTS_PROVIDER_REGISTRY, TTS_PROVIDER_TYPES } from "./registry";

function provider(type: TtsProvider["type"], extra: Partial<TtsProvider> = {}): TtsProvider {
  return { ...defaultTtsProvider(type), apiKey: "sk-test", ...extra };
}

const TEXT = "Hello, world";

describe("existing provider byte-level lock (unchanged across refactor)", () => {
  test("openai: audio/speech + Bearer + mp3", () => {
    const spec = TTS_PROVIDER_REGISTRY.openai;
    const p = provider("openai");
    expect(spec.endpoint(p)).toBe("https://api.openai.com/v1/audio/speech");
    expect(spec.headers(p)).toEqual({ Authorization: "Bearer sk-test", "Content-Type": "application/json" });
    expect(spec.body(p, TEXT)).toEqual({
      model: "gpt-4o-mini-tts", input: TEXT, voice: "alloy", response_format: "mp3",
    });
    expect(spec.mime(p)).toBe("audio/mpeg");
  });

  test("groq: audio/speech + wav", () => {
    const spec = TTS_PROVIDER_REGISTRY.groq;
    const p = provider("groq");
    expect(spec.endpoint(p)).toBe("https://api.groq.com/openai/v1/audio/speech");
    expect(spec.body(p, TEXT)).toEqual({
      model: "canopylabs/orpheus-v1-english", input: TEXT, voice: "austin", response_format: "wav",
    });
    expect(spec.mime(p)).toBe("audio/wav");
  });

  test("gemini: generateContent + x-goog-api-key", () => {
    const spec = TTS_PROVIDER_REGISTRY.gemini;
    const p = provider("gemini");
    expect(spec.endpoint(p)).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-preview-tts:generateContent",
    );
    expect(spec.headers(p)).toEqual({ "x-goog-api-key": "sk-test", "Content-Type": "application/json" });
    expect(spec.body(p, TEXT)).toEqual({
      contents: [{ parts: [{ text: TEXT }] }],
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } } },
      },
      model: "gemini-2.5-flash-preview-tts",
    });
    expect(spec.mime(p)).toBe("audio/wav");
  });

  test("minimax: t2a_v2 omits emotion when empty", () => {
    const spec = TTS_PROVIDER_REGISTRY.minimax;
    const p = provider("minimax", { emotion: "" });
    expect(spec.endpoint(p)).toBe("https://api.minimaxi.com/v1/t2a_v2");
    const body = spec.body(p, TEXT);
    // Default model planned upgrade 2.6-turbo -> 2.8-hd (aligned with Android 2.5.2); see normalize tests.
    expect(body).toEqual({
      model: "speech-2.8-hd", text: TEXT, stream: true, output_format: "hex",
      stream_options: { exclude_aggregated_audio: true },
      voice_setting: { voice_id: "female-shaonv", speed: 1 },
    });
    expect("emotion" in (body.voice_setting as Record<string, unknown>)).toBe(false);
    expect(spec.mime(p)).toBe("audio/mpeg");
  });

  test("minimax: sends emotion when non-empty", () => {
    const body = TTS_PROVIDER_REGISTRY.minimax.body(provider("minimax", { emotion: "happy" }), TEXT);
    expect((body.voice_setting as Record<string, unknown>).emotion).toBe("happy");
  });

  test("xai: tts + Bearer", () => {
    const spec = TTS_PROVIDER_REGISTRY.xai;
    const p = provider("xai");
    expect(spec.endpoint(p)).toBe("https://api.x.ai/v1/tts");
    expect(spec.headers(p)).toEqual({ Authorization: "Bearer sk-test", "Content-Type": "application/json" });
    expect(spec.body(p, TEXT)).toEqual({ text: TEXT, voice_id: "eve", language: "auto" });
    expect(spec.mime(p)).toBe("audio/mpeg");
  });

  test("mimo: chat/completions + api-key header (not Bearer)", () => {
    const spec = TTS_PROVIDER_REGISTRY.mimo;
    const p = provider("mimo");
    expect(spec.endpoint(p)).toBe("https://api.xiaomimimo.com/v1/chat/completions");
    expect(spec.headers(p)).toEqual({ "api-key": "sk-test", "Content-Type": "application/json" });
    expect(spec.body(p, TEXT)).toEqual({
      model: "mimo-v2.5-tts",
      messages: [{ role: "assistant", content: TEXT }],
      audio: { format: "pcm16", voice: "mimo_default" },
      stream: true,
    });
    expect(spec.mime(p)).toBe("audio/wav");
  });
});

describe("§4.5 three new providers (aligned verbatim with Android)", () => {
  test("elevenlabs: xi-api-key + model_id + voice_settings, URL includes voiceId and output_format", () => {
    const spec = TTS_PROVIDER_REGISTRY.elevenlabs;
    const p = provider("elevenlabs");
    expect(spec.endpoint(p)).toBe(
      "https://api.elevenlabs.io/v1/text-to-speech/JBFqnCBsd6RMkjVDRZzb?output_format=mp3_44100_128",
    );
    expect(spec.headers(p)).toEqual({ "xi-api-key": "sk-test", "Content-Type": "application/json" });
    expect(spec.body(p, TEXT)).toEqual({
      text: TEXT,
      model_id: "eleven_multilingual_v2",
      voice_settings: { stability: 0.5, similarity_boost: 0.75 },
    });
    expect(spec.mime(p)).toBe("audio/mpeg");
  });

  test("step: Bearer + Accept + camelCase body, omits instruction when empty", () => {
    const spec = TTS_PROVIDER_REGISTRY.step;
    const p = provider("step");
    expect(spec.endpoint(p)).toBe("https://api.stepfun.com/v1/audio/speech");
    expect(spec.headers(p)).toEqual({
      Authorization: "Bearer sk-test",
      "Content-Type": "application/json",
      Accept: "application/octet-stream",
    });
    const body = spec.body(p, TEXT);
    expect(body).toEqual({
      model: "step-tts-mini", input: TEXT, voice: "elegantgentle-female",
      responseFormat: "mp3", speed: 1, volume: 1, sampleRate: 24000,
    });
    expect("instruction" in body).toBe(false);
    expect(spec.mime(p)).toBe("audio/mp3");
  });

  test("step: sends instruction when non-empty", () => {
    const body = TTS_PROVIDER_REGISTRY.step.body(provider("step", { instruction: "Speak gently" }), TEXT);
    expect(body.instruction).toBe("Speak gently");
  });

  test("fish-audio: model in header not body, omits reference_id when empty", () => {
    const spec = TTS_PROVIDER_REGISTRY["fish-audio"];
    const p = provider("fish-audio");
    expect(spec.endpoint(p)).toBe("https://api.fish.audio/v1/tts");
    const headers = spec.headers(p);
    expect(headers.model).toBe("s2.1-pro");
    expect(headers.Authorization).toBe("Bearer sk-test");
    const body = spec.body(p, TEXT);
    expect(body).toEqual({
      text: TEXT, format: "mp3", temperature: 0.7, top_p: 0.7,
      prosody: { speed: 1 }, chunk_length: 300, normalize: true, latency: "normal",
    });
    expect("reference_id" in body).toBe(false);
    expect("model" in body).toBe(false);
    expect(spec.mime(p)).toBe("audio/mp3");
  });

  test("fish-audio: sends reference_id when non-empty", () => {
    const body = TTS_PROVIDER_REGISTRY["fish-audio"].body(provider("fish-audio", { referenceId: "abc123" }), TEXT);
    expect(body.reference_id).toBe("abc123");
  });

  test("volcengine: v3 unidirectional SSE endpoint + 3 headers + uid/speaker/audio_params, empty resourceId falls back", () => {
    const spec = TTS_PROVIDER_REGISTRY.volcengine;
    const p = provider("volcengine");
    expect(spec.endpoint(p)).toBe("https://openspeech.bytedance.com/api/v3/tts/unidirectional/sse");
    const headers = spec.headers(p);
    expect(headers["X-Api-Key"]).toBe("sk-test");
    expect(headers["X-Api-Resource-Id"]).toBe("seed-tts-2.0");
    expect(headers.Accept).toBe("text/event-stream");
    // Request ID must be a fresh UUID per synthesis (volcengine deduplicates by it).
    expect(headers["X-Api-Request-Id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(spec.headers(p)["X-Api-Request-Id"]).not.toBe(headers["X-Api-Request-Id"]);
    expect(spec.body(p, TEXT)).toEqual({
      user: { uid: p.id },
      req_params: {
        text: TEXT,
        speaker: "zh_female_vv_uranus_bigtts",
        audio_params: { format: "mp3", speech_rate: 0 },
      },
    });
    expect(spec.mime(p)).toBe("audio/mpeg");
  });

  test("volcengine: passes through custom speaker/resourceId/speechRate, clamps rate to -50..100", () => {
    const spec = TTS_PROVIDER_REGISTRY.volcengine;
    const p = provider("volcengine", { speaker: "zh_male_chaoxiao_Mars", resourceId: "seed-tts-2.5", speechRate: 999 });
    const headers = spec.headers(p);
    expect(headers["X-Api-Resource-Id"]).toBe("seed-tts-2.5");
    expect(spec.body(p, TEXT).req_params).toEqual({
      text: TEXT,
      speaker: "zh_male_chaoxiao_Mars",
      audio_params: { format: "mp3", speech_rate: 100 },
    });
    expect(
      (spec.body(provider("volcengine", { speechRate: -100 }), TEXT).req_params as Record<string, { speech_rate: number }>).audio_params.speech_rate,
    ).toBe(-50);
  });
});

describe("qwen-audio-3.0 upgrade (§4.5)", () => {
  test("new default: SpeechSynthesizer endpoint + format/sample_rate, no language_type", () => {
    const spec = TTS_PROVIDER_REGISTRY.qwen;
    const p = provider("qwen", { baseUrl: "https://ws123.cn-beijing.maas.aliyuncs.com/api/v1" });
    expect(spec.endpoint(p)).toBe("https://ws123.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer");
    expect(spec.headers(p)["X-DashScope-SSE"]).toBe("enable");
    const body = spec.body(p, TEXT);
    expect(body).toEqual({
      model: "qwen-audio-3.0-tts-flash",
      input: { text: TEXT, voice: "longanhuan_v3.6", format: "wav", sample_rate: 24000 },
    });
    expect("language_type" in (body.input as Record<string, unknown>)).toBe(false);
    expect(spec.mime(p)).toBe("audio/wav");
  });

  test("qwen non-wav formats pass through mime", () => {
    const spec = TTS_PROVIDER_REGISTRY.qwen;
    expect(spec.mime(provider("qwen", { format: "mp3" }))).toBe("audio/mp3");
  });
});

describe("normalize legacy migrations (prevent 400 for existing users)", () => {
  test("legacy qwen3-tts default -> qwen-audio-3.0", () => {
    const [q] = normalizeTtsProviders([{
      type: "qwen", id: "q1", name: "Qwen TTS", apiKey: "k",
      baseUrl: "https://dashscope.aliyuncs.com/api/v1",
      model: "qwen3-tts-flash", voice: "Cherry", languageType: "Auto",
    }]);
    expect(q.model).toBe("qwen-audio-3.0-tts-flash");
    expect(q.baseUrl).toBe("https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/api/v1");
    expect(q.voice).toBe("longanhuan_v3.6");
    expect(q.format).toBe("wav");
    expect(q.sampleRate).toBe(24000);
  });

  test("qwen user custom model/baseUrl untouched", () => {
    const [q] = normalizeTtsProviders([{
      type: "qwen", id: "q1", name: "Q", apiKey: "k",
      baseUrl: "https://my-gateway.example.com/api/v1",
      model: "qwen-audio-3.0-tts-plus", voice: "longanlingxin",
    }]);
    expect(q.model).toBe("qwen-audio-3.0-tts-plus");
    expect(q.baseUrl).toBe("https://my-gateway.example.com/api/v1");
    expect(q.voice).toBe("longanlingxin");
  });

  test("legacy mimo-v2-tts -> mimo-v2.5-tts, custom untouched", () => {
    const [upgraded] = normalizeTtsProviders([{
      type: "mimo", id: "m1", name: "M", apiKey: "k",
      baseUrl: "https://api.xiaomimimo.com/v1", model: "mimo-v2-tts", voice: "mimo_default",
    }]);
    expect(upgraded.model).toBe("mimo-v2.5-tts");
    const [custom] = normalizeTtsProviders([{
      type: "mimo", id: "m2", name: "M", apiKey: "k",
      baseUrl: "https://api.xiaomimimo.com/v1", model: "mimo-custom", voice: "冰糖",
    }]);
    expect(custom.model).toBe("mimo-custom");
  });

  test("minimax legacy default speech-2.6-turbo -> speech-2.8-hd (2.5.2), custom untouched", () => {
    const [upgraded] = normalizeTtsProviders([{
      type: "minimax", id: "mm1", name: "MM", apiKey: "k",
      baseUrl: "https://api.minimaxi.com/v1", model: "speech-2.6-turbo", voiceId: "female-shaonv",
    }]);
    expect(upgraded.model).toBe("speech-2.8-hd");
    const [custom] = normalizeTtsProviders([{
      type: "minimax", id: "mm2", name: "MM", apiKey: "k",
      baseUrl: "https://api.minimaxi.com/v1", model: "speech-2.5-hd-preview", voiceId: "female-shaonv",
    }]);
    expect(custom.model).toBe("speech-2.5-hd-preview");
  });

  test("volcengine type preserved by normalize with all fields", () => {
    const [v] = normalizeTtsProviders([{
      type: "volcengine", id: "v1", name: "V", apiKey: "k",
      baseUrl: "https://openspeech.bytedance.com",
      resourceId: "seed-tts-2.0", speaker: "zh_female_vv_uranus_bigtts", speechRate: 10,
    }]);
    expect(v.type).toBe("volcengine");
    expect(v.resourceId).toBe("seed-tts-2.0");
    expect(v.speaker).toBe("zh_female_vv_uranus_bigtts");
    expect(v.speechRate).toBe(10);
  });

  test("three new types preserved; unknown type preserved verbatim instead of collapsing to system (backup C4)", () => {
    const list = normalizeTtsProviders([
      { type: "elevenlabs", id: "e1", name: "E", apiKey: "k", baseUrl: "https://api.elevenlabs.io" },
      { type: "step", id: "s1", name: "S", apiKey: "k", baseUrl: "https://api.stepfun.com" },
      { type: "fish-audio", id: "f1", name: "F", apiKey: "k", baseUrl: "https://api.fish.audio" },
      // Mobile-first type unimplemented on PC: discriminator must be preserved verbatim (otherwise PC->Android
      // round-trip rewrites it to system). Fill missing id/name without applying a known template.
      { type: "acme_future", id: "b1", name: "B", apiKey: "k", baseUrl: "https://api.acme.example" },
    ]);
    expect(list.find((p) => p.id === "e1")?.type).toBe("elevenlabs");
    expect(list.find((p) => p.id === "s1")?.type).toBe("step");
    expect(list.find((p) => p.id === "f1")?.type).toBe("fish-audio");
    const preserved = list.find((p) => p.id === "b1");
    expect(preserved?.type).toBe("acme_future");
    expect(preserved?.baseUrl).toBe("https://api.acme.example"); // Does not apply system template
  });

  test("C4: unknown type fills skeleton id when missing, falls back name to type string, preserves fields", () => {
    const list = normalizeTtsProviders([{ type: "acme_future", apiKey: "k", baseUrl: "https://a.b" } as any]);
    const item = list.find((p) => (p as any).type === "acme_future");
    expect(item).toBeTruthy();
    expect(typeof item!.id).toBe("string");
    expect(item!.id.length).toBeGreaterThan(0);
    expect(item!.apiKey).toBe("k");
  });
});

describe("single-source types (Global Verify Sync)", () => {
  test("TTS_PROVIDER_TYPES = system + all registry keys", () => {
    expect(TTS_PROVIDER_TYPES).toContain("system");
    for (const key of Object.keys(TTS_PROVIDER_REGISTRY)) {
      expect(TTS_PROVIDER_TYPES).toContain(key as TtsProvider["type"]);
    }
    // 12 total (1 system + 11 online), matching Android Types list (volcengine added in 2.5.2).
    expect(TTS_PROVIDER_TYPES.length).toBe(12);
  });
});
