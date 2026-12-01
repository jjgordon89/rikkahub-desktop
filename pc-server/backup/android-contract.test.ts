// Topic 3 Batch 2: PC <-> Android contract sanitization unit tests.
// Context: Android JsonInstant has no coerceInputValues — explicit null on non-null fields or
// unknown sealed-class discriminators throw SerializationException, breaking settings restore
// or permanently bricking a conversation.
import { describe, expect, test } from "bun:test";

import { rewriteAndroidFileUrl, rewriteAndroidFileUrlsDeep } from "./file-refs";
import {
  downgradeUnknownPartForAndroid,
  filterAnnotationsForAndroid,
  filterMessagePartsForAndroid,
  filterSearchServicesForAndroid,
  filterTtsProvidersForAndroid,
  PC_AVATAR_TYPE_TO_ANDROID,
  rewriteAvatarsInSettings,
  toAndroidPresetMessage,
} from "./export";

describe("toAndroidPresetMessage (A-1 preset shape)", () => {
  test("converts PC shorthand {role, content} to Android UIMessage shape (parts required)", () => {
    expect(toAndroidPresetMessage({ role: "USER", content: "hi" })).toEqual({
      role: "user",
      parts: [{ type: "text", text: "hi" }],
    });
  });

  test("empty content produces empty parts (Android accepts empty list, crashes if key missing)", () => {
    expect(toAndroidPresetMessage({ role: "ASSISTANT", content: "" })).toEqual({ role: "assistant", parts: [] });
    expect(toAndroidPresetMessage({ role: "ASSISTANT" })).toEqual({ role: "assistant", parts: [] });
  });

  test("native Android shape (with parts) only sanitizes role without re-wrapping", () => {
    const androidShape = {
      id: "0e2d2a4a-9d67-4d7e-9a5b-9c7f0a3b1c2d",
      role: "user",
      parts: [{ type: "text", text: "x" }],
      createdAt: "2026-01-01T00:00:00",
    };
    expect(toAndroidPresetMessage(androidShape)).toEqual(androidShape);
  });

  test("strips explicit null / invalid UUID id and null createdAt (Android rejects null, defaults on missing)", () => {
    const out = toAndroidPresetMessage({ id: null, role: "USER", content: "x", createdAt: null }) as any;
    expect("id" in out).toBe(false);
    expect("createdAt" in out).toBe(false);
    const out2 = toAndroidPresetMessage({ id: "not-a-uuid", role: "USER", content: "x" }) as any;
    expect("id" in out2).toBe(false);
  });

  test("missing role falls back to user (required on Android)", () => {
    expect((toAndroidPresetMessage({ content: "x" }) as any).role).toBe("user");
  });
});

describe("filterAnnotationsForAndroid (A-2 annotation filtering)", () => {
  test("filters PC-only model_call_error while passing through url_citation and future Android types", () => {
    expect(
      filterAnnotationsForAndroid([
        { type: "model_call_error", message: "Upstream 500" },
        { type: "url_citation", url: "https://x", title: "t" },
        { type: "some_future_android_type", payload: 1 },
      ]),
    ).toEqual([
      { type: "url_citation", url: "https://x", title: "t" },
      { type: "some_future_android_type", payload: 1 },
    ]);
  });

  test("filters PC-only steered annotation so Android never sees it", () => {
    // Same precedent as model_call_error: steered is PC-only metadata and would break Android
    // UIMessageAnnotation polymorphic decoding if exported.
    expect(
      filterAnnotationsForAndroid([
        { type: "steered" },
        { type: "pi-fidelity", v: 1 },
        { type: "compaction_boundary" },
        { type: "url_citation", url: "https://x" },
      ]),
    ).toEqual([{ type: "url_citation", url: "https://x" }]);
  });

  test("strips dirty objects without discriminator, non-objects, and non-array input", () => {
    expect(filterAnnotationsForAndroid([{ junk: 1 }, null, "str", 42])).toEqual([]);
    expect(filterAnnotationsForAndroid(undefined)).toEqual([]);
    expect(filterAnnotationsForAndroid("junk")).toEqual([]);
  });
});

describe("search service filtering (S-1) and custom_js regression", () => {
  const services = [
    { id: "a", type: "tavily", apiKey: "k" },
    { id: "b", type: "custom_js", searchScript: "return []" },
    { id: "c", type: "exa", apiKey: "k2" },
  ];

  test("custom_js is an official Android type (CustomJsOptions) and must never be filtered", () => {
    // Regression guard: custom_js was once mistakenly treated as PC-only and filtered out.
    const out = rewriteAvatarsInSettings({ searchServices: services, searchServiceSelected: 1 }, PC_AVATAR_TYPE_TO_ANDROID, "to-android");
    expect(out.searchServices.map((s: any) => s.type)).toEqual(["tavily", "custom_js", "exa"]);
    expect(out.searchServiceSelected).toBe(1);
  });

  test("mechanism: filters injected PC-only set and remaps selectedIndex", () => {
    const pcOnly = new Set(["custom_js"]);
    const r1 = filterSearchServicesForAndroid(services, 2, pcOnly);
    expect(r1.services.map((s: any) => s.type)).toEqual(["tavily", "exa"]);
    expect(r1.selectedIndex).toBe(1); // Previously selected exa (index 2) -> index 1 after filter
    const r2 = filterSearchServicesForAndroid(services, 1, pcOnly);
    expect(r2.selectedIndex).toBe(0); // Selected item was filtered -> falls back to 0
    const r3 = filterSearchServicesForAndroid([{ id: "b", type: "custom_js" }], 0, pcOnly);
    expect(r3.services).toEqual([]); // Empty list lets caller omit key so Android uses default
  });

  test("current blocklist is empty: all types pass through unchanged", () => {
    const out = filterSearchServicesForAndroid(services, 0);
    expect(out.services).toEqual(services);
  });
});

describe("filterMessagePartsForAndroid (A-3 loading filter + C3 allowlist degradation)", () => {
  test("drops loading placeholders and dirty objects without discriminator; passes known Android types", () => {
    expect(
      filterMessagePartsForAndroid([
        { type: "loading", label: "Generating" },
        { type: "text", text: "hi" },
        { type: "server_tool", toolName: "web_search", status: "completed" },
        { junk: 1 },
        null,
      ]),
    ).toEqual([
      { type: "text", text: "hi" },
      { type: "server_tool", toolName: "web_search", status: "completed" },
    ]);
  });

  test("C3: unknown discriminators outside vendored Android set degrade to placeholder text part", () => {
    const out = filterMessagePartsForAndroid([
      { type: "some_future_pc_part", text: "Future content summary" },
      { type: "text", text: "Normal" },
    ]) as any[];
    expect(out[0].type).toBe("text");
    expect(out[0].text).toContain("some_future_pc_part");
    expect(out[0].text).toContain("Future content summary");
    expect(out[1]).toEqual({ type: "text", text: "Normal" });
  });

  test("C3 degradation preserves readable summary for tool calls and attachments", () => {
    expect(downgradeUnknownPartForAndroid({ type: "future_tool", toolName: "code_exec" }).text).toContain("code_exec");
    expect(downgradeUnknownPartForAndroid({ type: "future_media", url: "file:///x.png" }).text).toContain("x.png");
    expect(downgradeUnknownPartForAndroid({ type: "bare" }).text).toContain("bare");
  });

  test("preset messages also strip loading and degrade unknown parts via toAndroidPresetMessage", () => {
    const out = toAndroidPresetMessage({ role: "user", parts: [{ type: "loading" }, { type: "text", text: "x" }, { type: "pc_only_x" }] }) as any;
    expect(out.parts.map((p: any) => p.type)).toEqual(["text", "text"]);
    expect(out.parts[1].text).toContain("pc_only_x");
  });
});

describe("C3: TTS/ASR provider allowlist sanitization (old Android polymorphic decode guard)", () => {
  test("all 12 PC-known TTS providers pass through (currently aligned across platforms)", () => {
    const known = ["system", "openai", "gemini", "minimax", "qwen", "groq", "xai", "mimo", "elevenlabs", "step", "fish-audio", "volcengine"]
      .map((t) => ({ id: `id-${t}`, type: t, name: t }));
    expect(filterTtsProvidersForAndroid(known)).toHaveLength(12);
  });

  test("TTS: future PC-only type is filtered and selected id remaps to surviving item", () => {
    const out = rewriteAvatarsInSettings({
      ttsProviders: [
        { id: "a", type: "openai", name: "A" },
        { id: "b", type: "acme_future_tts", name: "B" },
        { id: "c", type: "step", name: "C" },
      ],
      selectedTTSProviderId: "b", // Selected item filtered -> should remap
      asrProviders: [
        { id: "x", type: "openai_realtime", name: "X" },
        { id: "y", type: "acme_future_asr", name: "Y" },
      ],
      selectedASRProviderId: "x",
    }, PC_AVATAR_TYPE_TO_ANDROID, "to-android");
    expect(out.ttsProviders.map((p: any) => p.type)).toEqual(["openai", "step"]);
    expect(out.selectedTTSProviderId).toBe("a"); // Remapped to first surviving item
    expect(out.asrProviders.map((p: any) => p.type)).toEqual(["openai_realtime"]);
    expect(out.selectedASRProviderId).toBe("x"); // Preserved when not filtered
  });

  test("sets selected id to empty string when all TTS/ASR are filtered (uuidFields fills random UUID)", () => {
    const out = rewriteAvatarsInSettings({
      ttsProviders: [{ id: "b", type: "acme_only" }],
      selectedTTSProviderId: "b",
      asrProviders: [],
    }, PC_AVATAR_TYPE_TO_ANDROID, "to-android");
    expect(out.ttsProviders).toEqual([]);
    expect(typeof out.selectedTTSProviderId).toBe("string"); // No dangling id left
  });

  test("to-pc direction does not filter TTS/ASR (Android->PC preserves mimo/step verbatim)", () => {
    const src = {
      ttsProviders: [{ id: "b", type: "acme_future_tts" }],
      asrProviders: [{ id: "y", type: "mimo" }, { id: "z", type: "step" }],
      selectedASRProviderId: "y",
    };
    const out = rewriteAvatarsInSettings(src, PC_AVATAR_TYPE_TO_ANDROID, "to-pc");
    expect(out.asrProviders.map((p: any) => p.type)).toEqual(["mimo", "step"]);
    expect(out.ttsProviders.map((p: any) => p.type)).toEqual(["acme_future_tts"]);
  });
});

describe("rewriteAndroidFileUrl (H-1 Android upload reference rewrite)", () => {
  const map = new Map([
    ["avatar.png", 12],
    ["图 片.png", 34],
  ]);

  test("rewrites both Android file:// URI and bare upload/<name> to /api/files/<id>/content", () => {
    expect(rewriteAndroidFileUrl("file:///data/user/0/me.rerere.rikkahub/files/upload/avatar.png", map)).toBe("/api/files/12/content");
    expect(rewriteAndroidFileUrl("upload/图 片.png", map)).toBe("/api/files/34/content");
  });

  test("fileSchemeOnly: settings only rewrites file:// strings, leaving plain prose untouched", () => {
    const prose = "Please save the result to upload/avatar.png directory";
    expect(rewriteAndroidFileUrl(prose, map, { fileSchemeOnly: true })).toBe(prose);
    expect(
      rewriteAndroidFileUrl("file:///data/user/0/me.rerere.rikkahub/files/upload/avatar.png", map, { fileSchemeOnly: true }),
    ).toBe("/api/files/12/content");
  });

  test("passes through unchanged when mapping misses", () => {
    const unknown = "file:///data/user/0/me.rerere.rikkahub/files/upload/missing.png";
    expect(rewriteAndroidFileUrl(unknown, map)).toBe(unknown);
  });

  test("deep rewrite: rewrites avatar URLs in settings while leaving other values untouched", () => {
    const settings = {
      assistants: [{ avatar: { type: "url", url: "file:///data/user/0/me.rerere.rikkahub/files/upload/avatar.png" } }],
      note: "upload/avatar.png is just text",
      count: 3,
    };
    const out = rewriteAndroidFileUrlsDeep(settings as any, map, { fileSchemeOnly: true }) as any;
    expect(out.assistants[0].avatar.url).toBe("/api/files/12/content");
    expect(out.note).toBe("upload/avatar.png is just text");
    expect(out.count).toBe(3);
  });
});
