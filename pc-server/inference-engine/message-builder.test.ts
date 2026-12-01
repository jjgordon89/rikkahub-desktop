// inference-engine/message-builder pure-path unit tests (5.5 test hardening).
// Message encoding is the final wire shape sent to upstream providers (OpenAI chat / Responses API / Claude),
// frozen contract: text collapsing, tool-boundary grouping, OCR fallback, data: URL passthrough.
// Note: document part paths touch state.files (runtime state) and are covered by e2e smoke tests, not here.
import { describe, expect, test } from "bun:test";

import {
  apiContentFromParts,
  appendAssistantApiMessages,
  chatCompletionsWireMessages,
  claudeBlocksFromUiParts,
  claudeContentFromApiContent,
  dataUrlForMessageUrl,
  documentPartsFirst,
  groupAssistantPartsByToolBoundary,
  googleFunctionDeclarations,
  isModelAllowTemperature,
  parseDataUrl,
  reasoningPayloadForProvider,
  responseApiContentFromUiParts,
  responseApiFunctionTool,
  responseApiMessagesFromUiMessages,
  shouldUseExternalWebSearch,
  supportsInputModality,
  toolResultApiMessage,
} from "./message-builder";
import type { MessagePart, Model, Provider } from "../foundation/types";

const textModel = { inputModalities: ["TEXT"] } as unknown as Model;
const visionModel = { inputModalities: ["TEXT", "IMAGE"] } as unknown as Model;

describe("dataUrlForMessageUrl / parseDataUrl", () => {
  test("passes data: and http(s) URLs through directly without file lookup", () => {
    expect(dataUrlForMessageUrl("data:image/png;base64,AAAA")).toBe("data:image/png;base64,AAAA");
    expect(dataUrlForMessageUrl("https://x.com/a.png")).toBe("https://x.com/a.png");
    expect(dataUrlForMessageUrl("")).toBe("");
  });

  test("parseDataUrl extracts mime type and base64 payload", () => {
    expect(parseDataUrl("data:image/png;base64,QUJD")).toEqual({ mime: "image/png", data: "QUJD" });
    expect(parseDataUrl("not-a-data-url")).toBeNull();
  });
});

describe("apiContentFromParts", () => {
  test("empty parts returns fallback, single text collapses to string", () => {
    expect(apiContentFromParts([], "fallback")).toBe("fallback");
    expect(apiContentFromParts([{ type: "text", text: "hi" }])).toBe("hi");
  });

  test("multiple parts return array, empty text is dropped", () => {
    const content = apiContentFromParts([
      { type: "text", text: "a" },
      { type: "text", text: "" },
      { type: "image", url: "data:image/png;base64,AA" },
    ]);
    expect(content).toEqual([
      { type: "text", text: "a" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AA" } },
    ]);
  });

  test("replaces image with OCR text when model lacks IMAGE capability (matches Android OcrTransformer)", () => {
    const parts: MessagePart[] = [
      { type: "image", url: "data:image/png;base64,AA", metadata: { ocrText: "scanned" } },
    ];
    const stripped = apiContentFromParts(parts, "", textModel);
    expect(stripped).toBe("<image_file_ocr>\nscanned\n</image_file_ocr>");
    const kept = apiContentFromParts(parts, "", visionModel) as Array<{ type: string }>;
    expect(kept.map((p) => p.type)).toEqual(["image_url", "text"]);
  });

  test("degrades audio/video to text placeholder", () => {
    expect(apiContentFromParts([{ type: "audio", url: "u" }])).toBe("[audio: u]");
  });
});

describe("documentPartsFirst", () => {
  test("issue6: prepends document parts (matches Android add(0, prompt)) while keeping rest in order", () => {
    const question = { type: "text", text: "question" };
    const doc1 = { type: "document", url: "/api/files/1/content", fileName: "a.txt" };
    const doc2 = { type: "document", url: "/api/files/2/content", fileName: "b.txt" };
    const image = { type: "image", url: "data:image/png;base64,AA" };
    expect(documentPartsFirst([question, doc1, image, doc2])).toEqual([doc1, doc2, question, image]);
  });

  test("returns original reference unchanged when there are no documents (zero overhead)", () => {
    const parts = [{ type: "text", text: "hi" }];
    expect(documentPartsFirst(parts)).toBe(parts);
  });
});

describe("groupAssistantPartsByToolBoundary", () => {
  test("splits content/tools groups on tool part boundaries preserving order", () => {
    const groups = groupAssistantPartsByToolBoundary([
      { type: "text", text: "before" },
      { type: "tool", toolCallId: "1", toolName: "t", input: "{}", output: [], approvalState: { type: "auto" } },
      { type: "tool", toolCallId: "2", toolName: "t", input: "{}", output: [], approvalState: { type: "auto" } },
      { type: "text", text: "after" },
    ]);
    expect(groups.map((g) => g.kind)).toEqual(["content", "tools", "content"]);
    expect((groups[1] as { tools: unknown[] }).tools).toHaveLength(2);
  });

  test("empty input returns empty groups", () => {
    expect(groupAssistantPartsByToolBoundary([])).toEqual([]);
  });
});

describe("responseApiContentFromUiParts", () => {
  test("single text collapses to string; multiple parts map to input_text/output_text by role", () => {
    expect(responseApiContentFromUiParts([{ type: "text", text: "q" }], "user")).toBe("q");
    expect(responseApiContentFromUiParts([{ type: "text", text: "a" }], "assistant")).toBe("a");
    const multi = responseApiContentFromUiParts(
      [{ type: "text", text: "q" }, { type: "text", text: "r" }],
      "user",
    );
    expect(multi).toEqual([
      { type: "input_text", text: "q" },
      { type: "input_text", text: "r" },
    ]);
  });

  test("passes API-shaped image_url part through as input_image", () => {
    const content = responseApiContentFromUiParts(
      [{ type: "image_url", image_url: { url: "data:image/png;base64,AA" } }],
      "user",
    );
    expect(content).toEqual([{ type: "input_image", image_url: "data:image/png;base64,AA" }]);
  });

  test("filters out unknown parts", () => {
    expect(responseApiContentFromUiParts([{ type: "mystery" }, "junk"], "user")).toEqual([]);
  });
});

describe("claudeContentFromApiContent", () => {
  test("passes string through unchanged", () => {
    expect(claudeContentFromApiContent("plain")).toBe("plain");
  });

  test("converts image_url data-url to Claude base64 source and preserves text", () => {
    const content = claudeContentFromApiContent([
      { type: "text", text: "look" },
      { type: "image_url", image_url: { url: "data:image/jpeg;base64,QUJD" } },
    ]);
    expect(content).toEqual([
      { type: "text", text: "look" },
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "QUJD" } },
    ]);
  });

  test("degrades non-data-url image to text placeholder and JSON-stringifies unknown parts", () => {
    const content = claudeContentFromApiContent([
      { type: "image_url", image_url: { url: "https://x/a.png" } },
      { type: "weird", x: 1 },
    ]) as Array<{ type: string; text: string }>;
    expect(content[0]).toEqual({ type: "text", text: "[Image: https://x/a.png]" });
    expect(content[1].type).toBe("text");
    expect(JSON.parse(content[1].text)).toEqual({ type: "weird", x: 1 });
  });
});

describe("supportsInputModality", () => {
  test("case-insensitive, defaults to empty array", () => {
    expect(supportsInputModality(visionModel, "image")).toBe(true);
    expect(supportsInputModality(textModel, "IMAGE")).toBe(false);
    expect(supportsInputModality({} as Model, "TEXT")).toBe(false);
  });
});

// Gemini functionDeclarations.parameters is an OpenAPI subset accepting only a few JSON Schema keywords;
// open-source MCP tool schemas increasingly use advanced validation keywords (Android 4391d5a5 added propertyNames, #1935);
// maintain the full strip list and lock behavior — any missing keyword causes 400 on the whole request.
describe("googleFunctionDeclarations — incompatible schema keyword stripping", () => {
  const mcpTool = (parameters: unknown) => ({
    type: "function",
    function: { name: "run_job", description: "d", parameters },
  });

  test("recursively strips propertyNames/const/format/additionalProperties/enum etc.; descends into properties/items", () => {
    const declarations = googleFunctionDeclarations([
      mcpTool({
        type: "object",
        properties: {
          trigger: { type: "string", minLength: 3 },
          nested: {
            type: "object",
            properties: { key: { type: "string", format: "date-time" } },
            propertyNames: { type: "string", pattern: "^[a-z]+$" },
            additionalProperties: false,
          },
          items: { type: "array", items: { type: "string", const: "fixed" } },
          amount: { type: "number", exclusiveMinimum: 0, exclusiveMaximum: 10 },
        },
        enum: ["a", "b"],
      }),
    ]);
    const params = declarations[0]!.parameters as Record<string, any>;
    expect(params.propertyNames).toBeUndefined();
    expect(params.enum).toBeUndefined();
    expect(params.properties.nested.propertyNames).toBeUndefined();
    expect(params.properties.nested.additionalProperties).toBeUndefined();
    expect(params.properties.nested.properties.key.format).toBeUndefined();
    expect(params.properties.items.items.const).toBeUndefined();
    expect(params.properties.amount.exclusiveMinimum).toBeUndefined();
    expect(params.properties.amount.exclusiveMaximum).toBeUndefined();
    // Compatible keywords preserved so model retains type and constraint semantics.
    expect(params.properties.trigger).toEqual({ type: "string", minLength: 3 });
    expect(params.properties.nested.properties.key.type).toBe("string");
  });

  test("passes clean schemas through unchanged; tools without parameters get empty schema", () => {
    const clean = { type: "object", properties: { q: { type: "string" } }, required: ["q"] };
    const declarations = googleFunctionDeclarations([mcpTool(clean), { type: "function", function: { name: "no_args", description: "d" } }]);
    expect((declarations[0] as any).parameters).toEqual(clean);
    expect((declarations[1] as any).parameters).toEqual({ type: "object", properties: {} });
  });
});

// issue10: Gemini via OpenAI-compatible layer (official /openai endpoint or relays) must explicitly
// request extra_body.google.thinking_config.include_thoughts, otherwise upstream omits thinking.
describe("reasoningPayloadForProvider — Gemini via OpenAI-compatible layer", () => {
  const relay = { type: "openai", baseUrl: "https://my-relay.example.com/v1", apiKey: "k" } as unknown as Provider;
  const gemini25 = { modelId: "gemini-2.5-pro", abilities: ["REASONING"] } as unknown as Model;
  const gemini25Flash = { modelId: "gemini-2.5-flash", abilities: ["REASONING"] } as unknown as Model;
  const gemini3 = { modelId: "gemini-3-pro-preview", abilities: ["REASONING"] } as unknown as Model;

  test("sends include_thoughts even in auto mode (default thinking return is core of this fix)", () => {
    expect(reasoningPayloadForProvider(relay, gemini25, "auto")).toEqual({
      extra_body: { google: { thinking_config: { include_thoughts: true } } },
    });
  });

  test("uses thinking_budget for 2.5 series and thinking_level for gemini-3", () => {
    expect(reasoningPayloadForProvider(relay, gemini25, "high")).toEqual({
      extra_body: { google: { thinking_config: { include_thoughts: true, thinking_budget: 8000 } } },
    });
    expect(reasoningPayloadForProvider(relay, gemini3, "low")).toEqual({
      extra_body: { google: { thinking_config: { include_thoughts: true, thinking_level: "low" } } },
    });
  });

  test("maps gemini-3 effort by model table (matches pi getThinkingLevel): Pro low/high only, non-Pro full range", () => {
    const gemini35Flash = { modelId: "gemini-3.5-flash", abilities: ["REASONING"] } as unknown as Model;
    const levelOf = (m: Model, level: string) =>
      (reasoningPayloadForProvider(relay, m, level) as any).extra_body.google.thinking_config.thinking_level;
    // Pro: minimal -> low, medium -> high (previously minimal inverted to high and medium was sent out of range).
    expect(levelOf(gemini3, "minimal")).toBe("low");
    expect(levelOf(gemini3, "medium")).toBe("high");
    expect(levelOf(gemini3, "max")).toBe("high");
    // Non-Pro: full official range unchanged.
    expect(levelOf(gemini35Flash, "minimal")).toBe("minimal");
    expect(levelOf(gemini35Flash, "medium")).toBe("medium");
    expect(levelOf(gemini35Flash, "xhigh")).toBe("high");
    // off cannot disable thinking: uses minimum tier for that model.
    expect(levelOf(gemini3, "off")).toBe("low");
    expect(levelOf(gemini35Flash, "off")).toBe("minimal");
  });

  test("off: disables budget on flash, cannot disable on pro (matches native googleGenerationConfig)", () => {
    expect(reasoningPayloadForProvider(relay, gemini25Flash, "off")).toEqual({
      extra_body: { google: { thinking_config: { include_thoughts: false, thinking_budget: 0 } } },
    });
    expect(reasoningPayloadForProvider(relay, gemini25, "off")).toEqual({
      extra_body: { google: { thinking_config: { include_thoughts: true } } },
    });
  });

  test("non-Gemini models unaffected, still fall back to reasoning_effort", () => {
    const other = { modelId: "some-model", abilities: ["REASONING"] } as unknown as Model;
    expect(reasoningPayloadForProvider(relay, other, "high")).toEqual({ reasoning_effort: "high" });
  });

  test("known hosts like OpenRouter take precedence over extra_body", () => {
    const openrouter = { type: "openai", baseUrl: "https://openrouter.ai/api/v1", apiKey: "k" } as unknown as Provider;
    expect(reasoningPayloadForProvider(openrouter, gemini25, "high")).toEqual({ reasoning: { effort: "high" } });
  });
});

// Kimi K3 tightened request format (official docs): K3 removes thinking param in favor of
// top-level reasoning_effort (low/high/max only); K2.7-code rejects disabled with 400, never send;
// K2.6 needs explicit keep:"all" to preserve history thinking (#1586); K2.5+ forbids sampling params.
describe("reasoningPayloadForProvider — Moonshot Kimi generations", () => {
  const moonshot = { type: "openai", baseUrl: "https://api.moonshot.cn/v1", apiKey: "k" } as unknown as Provider;
  const m = (modelId: string) => ({ modelId, abilities: ["REASONING"] }) as unknown as Model;

  test("K3: omits thinking and collapses effort to top-level reasoning_effort (low/high/max)", () => {
    expect(reasoningPayloadForProvider(moonshot, m("kimi-k3"), "high")).toEqual({ reasoning_effort: "high" });
    expect(reasoningPayloadForProvider(moonshot, m("kimi-k3"), "medium")).toEqual({ reasoning_effort: "high" });
    expect(reasoningPayloadForProvider(moonshot, m("kimi-k3"), "xhigh")).toEqual({ reasoning_effort: "max" });
    expect(reasoningPayloadForProvider(moonshot, m("kimi-k3"), "max")).toEqual({ reasoning_effort: "max" });
    expect(reasoningPayloadForProvider(moonshot, m("kimi-k3"), "low")).toEqual({ reasoning_effort: "low" });
  });

  test("K3: off cannot disable thinking -> maps to low; auto omits field for server default", () => {
    expect(reasoningPayloadForProvider(moonshot, m("kimi-k3"), "off")).toEqual({ reasoning_effort: "low" });
    expect(reasoningPayloadForProvider(moonshot, m("kimi-k3"), "auto")).toEqual({});
  });

  test("K3 variants: bare k3 (Android KIMI_K3_ALIAS) / prefixed / k3.5 match; k30 does not", () => {
    expect(reasoningPayloadForProvider(moonshot, m("k3"), "high")).toEqual({ reasoning_effort: "high" });
    expect(reasoningPayloadForProvider(moonshot, m("moonshotai/Kimi-K3"), "high")).toEqual({ reasoning_effort: "high" });
    expect(reasoningPayloadForProvider(moonshot, m("kimi-k3.5"), "high")).toEqual({ reasoning_effort: "high" });
    expect(reasoningPayloadForProvider(moonshot, m("kimi-k30"), "high")).toEqual({ thinking: { type: "enabled" } });
  });

  test("K2.7-code: always thinks and rejects disabled with 400, never sends thinking", () => {
    expect(reasoningPayloadForProvider(moonshot, m("kimi-k2.7-code"), "high")).toEqual({});
    expect(reasoningPayloadForProvider(moonshot, m("kimi-k2.7-code-highspeed"), "off")).toEqual({});
  });

  test("K2.6: adds keep:'all' when enabled (#1586); sends type only when disabled", () => {
    expect(reasoningPayloadForProvider(moonshot, m("kimi-k2.6"), "high")).toEqual({
      thinking: { type: "enabled", keep: "all" },
    });
    expect(reasoningPayloadForProvider(moonshot, m("kimi-k2.6"), "off")).toEqual({ thinking: { type: "disabled" } });
  });

  test("K2.5/kimi-latest keep thinking{type} toggle (no regression)", () => {
    expect(reasoningPayloadForProvider(moonshot, m("kimi-k2.5"), "high")).toEqual({ thinking: { type: "enabled" } });
    expect(reasoningPayloadForProvider(moonshot, m("kimi-latest"), "off")).toEqual({ thinking: { type: "disabled" } });
  });

  test("K3 via passthrough relay (unknown host) also collapses effort — model-level fact", () => {
    const relay = { type: "openai", baseUrl: "https://relay.example.com/v1", apiKey: "k" } as unknown as Provider;
    expect(reasoningPayloadForProvider(relay, m("kimi-k3"), "medium")).toEqual({ reasoning_effort: "high" });
    expect(reasoningPayloadForProvider(relay, m("kimi-k3"), "xhigh")).toEqual({ reasoning_effort: "max" });
    // K3 does not accept none: off still maps to low (checked before none passthrough below).
    expect(reasoningPayloadForProvider(relay, m("kimi-k3"), "off")).toEqual({ reasoning_effort: "low" });
    expect(reasoningPayloadForProvider(relay, m("kimi-k3"), "auto")).toEqual({});
    // Non-K3 models via relay unaffected; effort passes through unchanged.
    expect(reasoningPayloadForProvider(relay, m("some-model"), "medium")).toEqual({ reasoning_effort: "medium" });
  });

  test("completions off->none passes through without clamping to low (GPT-5.1+ accepts none; Android 40426e93)", () => {
    const relay = { type: "openai", baseUrl: "https://relay.example.com/v1", apiKey: "k" } as unknown as Provider;
    expect(reasoningPayloadForProvider(relay, m("some-model"), "off")).toEqual({ reasoning_effort: "none" });
    expect(reasoningPayloadForProvider(relay, m("some-model"), "auto")).toEqual({});
    expect(reasoningPayloadForProvider(relay, m("some-model"), "max")).toEqual({ reasoning_effort: "max" });
  });

  test("temperature forbidden: K2.5+ sampling params fixed across hosts; older kimi and others unaffected", () => {
    const locked = ["kimi-k3", "k3", "kimi-k3.5", "kimi-k2.5", "kimi-k2.6", "kimi-k2.7-code", "Pro/moonshotai/Kimi-K2.5"];
    for (const id of locked) {
      expect(isModelAllowTemperature({ modelId: id } as unknown as Model)).toBe(false);
    }
    const allowed = ["kimi-latest", "moonshot-v1-8k", "kimi-k2", "gpt-4o"];
    for (const id of allowed) {
      expect(isModelAllowTemperature({ modelId: id } as unknown as Model)).toBe(true);
    }
    // Existing rule regression: o-series and exact "gpt-5" still forbid temperature
    expect(isModelAllowTemperature({ modelId: "o3" } as unknown as Model)).toBe(false);
    expect(isModelAllowTemperature({ modelId: "gpt-5" } as unknown as Model)).toBe(false);
  });
});

// 2026-09 new vendor dialects (official docs): Zhipu GLM-5.2+ / Volcengine Seed 2.x effort,
// always-thinking off guard, DeepSeek v4 collapse table, SiliconFlow V4 effort, Bailian K3 budget guard.
describe("reasoningPayloadForProvider — 2026-09 new vendor dialects", () => {
  const mk = (baseUrl: string) => ({ type: "openai", baseUrl, apiKey: "k" }) as unknown as Provider;
  const model = (modelId: string) => ({ modelId, abilities: ["REASONING"] }) as unknown as Model;
  const zhipu = mk("https://open.bigmodel.cn/api/paas/v4");
  const ark = mk("https://ark.cn-beijing.volces.com/api/v3");
  const deepseek = mk("https://api.deepseek.com/v1");
  const siliconflow = mk("https://api.siliconflow.cn/v1");
  const dashscope = mk("https://dashscope.aliyuncs.com/compatible-mode/v1");

  test("Zhipu GLM-5.3: sends narrowed effort table; off omits disabled (always-thinking, 400 on disabled)", () => {
    expect(reasoningPayloadForProvider(zhipu, model("glm-5.3"), "MAX")).toEqual({
      thinking: { type: "enabled" },
      reasoning_effort: "max",
    });
    expect(reasoningPayloadForProvider(zhipu, model("glm-5.3-flash"), "medium")).toEqual({
      thinking: { type: "enabled" },
      reasoning_effort: "high",
    });
    expect(reasoningPayloadForProvider(zhipu, model("glm-5.3"), "off")).toEqual({});
    expect(reasoningPayloadForProvider(zhipu, model("glm-4.7"), "off")).toEqual({});
  });

  test("Zhipu GLM-5.2: passes effort through verbatim (7 levels); thinking can be disabled", () => {
    expect(reasoningPayloadForProvider(zhipu, model("glm-5.2"), "xhigh")).toEqual({
      thinking: { type: "enabled" },
      reasoning_effort: "xhigh",
    });
    expect(reasoningPayloadForProvider(zhipu, model("glm-5.2"), "off")).toEqual({
      thinking: { type: "disabled" },
    });
  });

  test("Zhipu GLM-5.1 and below: thinking toggle only, no effort", () => {
    expect(reasoningPayloadForProvider(zhipu, model("glm-5"), "max")).toEqual({
      thinking: { type: "enabled" },
    });
  });

  test("Volcengine Doubao Seed 2.x: maps effort via seed2 table (minimal->low, xhigh/max->high); older series omitted", () => {
    expect(reasoningPayloadForProvider(ark, model("doubao-seed-2-0-pro-260215"), "max")).toEqual({
      thinking: { type: "enabled" },
      reasoning_effort: "high",
    });
    expect(reasoningPayloadForProvider(ark, model("doubao-seed-2-0-mini"), "minimal")).toEqual({
      thinking: { type: "enabled" },
      reasoning_effort: "low",
    });
    expect(reasoningPayloadForProvider(ark, model("doubao-seed-2-0-pro-260215"), "off")).toEqual({
      thinking: { type: "disabled" },
    });
    expect(reasoningPayloadForProvider(ark, model("doubao-1.5-thinking-pro"), "max")).toEqual({
      thinking: { type: "enabled" },
    });
  });

  test("DeepSeek official: v4 collapse table xhigh->high (2026-09 spec, separate from K3)", () => {
    expect(reasoningPayloadForProvider(deepseek, model("deepseek-v4-pro"), "xhigh")).toEqual({
      thinking: { type: "enabled" },
      reasoning_effort: "high",
    });
    expect(reasoningPayloadForProvider(deepseek, model("deepseek-v4-pro"), "max")).toEqual({
      thinking: { type: "enabled" },
      reasoning_effort: "max",
    });
  });

  test("SiliconFlow V4 series: sends enable_thinking+effort together; other allowlisted models omit effort", () => {
    expect(reasoningPayloadForProvider(siliconflow, model("Pro/deepseek-ai/DeepSeek-V4-Pro"), "xhigh")).toEqual({
      enable_thinking: true,
      reasoning_effort: "xhigh",
    });
    expect(reasoningPayloadForProvider(siliconflow, model("Qwen/Qwen3.5-397B-A17B"), "high")).toEqual({
      enable_thinking: true,
    });
  });

  test("Bailian generations: qwen3.8 uses reasoning_effort; direct kimi-k3 uses toggle+effort; older uses enable_thinking+budget", () => {
    // qwen3.8 series (2026-10 official): effort is recommended (max/high->xhigh, minimal->low),
    // off sends none (thinking can be disabled), auto omits; mutually exclusive with legacy params.
    expect(reasoningPayloadForProvider(dashscope, model("qwen3.8-max"), "max")).toEqual({ reasoning_effort: "xhigh" });
    expect(reasoningPayloadForProvider(dashscope, model("qwen3.8-flash"), "minimal")).toEqual({ reasoning_effort: "low" });
    expect(reasoningPayloadForProvider(dashscope, model("qwen3.8-2.4t-a95b"), "medium")).toEqual({ reasoning_effort: "medium" });
    expect(reasoningPayloadForProvider(dashscope, model("qwen3.8-max"), "off")).toEqual({ reasoning_effort: "none" });
    expect(reasoningPayloadForProvider(dashscope, model("qwen3.8-max"), "auto")).toEqual({});
    // Direct kimi-k3: enable_thinking toggle (supports false) + effort (max/high/low).
    expect(reasoningPayloadForProvider(dashscope, model("kimi-k3"), "high")).toEqual({
      enable_thinking: true,
      reasoning_effort: "high",
    });
    expect(reasoningPayloadForProvider(dashscope, model("kimi-k3"), "off")).toEqual({ enable_thinking: false });
    // Qwen3~3.7/VL hybrid thinking: legacy params not deprecated, keep enable_thinking+thinking_budget.
    expect(reasoningPayloadForProvider(dashscope, model("qwen3-max"), "high")).toEqual({
      enable_thinking: true,
      thinking_budget: 8000,
    });
    expect(reasoningPayloadForProvider(dashscope, model("qwen3.5-397b-a17b"), "low")).toEqual({
      enable_thinking: true,
      thinking_budget: 1000,
    });
  });
});

describe("responseApiMessagesFromUiMessages — historical reasoning item dialect (2026-09-05 Volcengine 400)", () => {
  const twoRoundMessages = [
    { id: "u1", role: "USER", parts: [{ type: "text", text: "first question" }], annotations: [], createdAt: 1 },
    {
      id: "a1",
      role: "ASSISTANT",
      parts: [
        { type: "reasoning", reasoning: "historical thinking", createdAt: "2026-09-05T14:00:00Z" },
        { type: "tool", toolCallId: "call_1", toolName: "lookup", input: "{}", output: [{ type: "text", text: "r" }], approvalState: { type: "auto" } },
        { type: "text", text: "first answer" },
      ],
      annotations: [],
      createdAt: 2,
    },
    { id: "u2", role: "USER", parts: [{ type: "text", text: "second question" }], annotations: [], createdAt: 3 },
  ] as never[];

  test("default (official semantics) replays reasoning items with intact fc/out/text", () => {
    const input = responseApiMessagesFromUiMessages(twoRoundMessages) as Array<Record<string, unknown>>;
    expect(input.map((item) => String(item.type ?? item.role))).toEqual([
      "user", "reasoning", "function_call", "function_call_output", "assistant", "user",
    ]);
  });

  test("includeReasoningItems=false (third-party endpoints) strips reasoning items without affecting others", () => {
    const input = responseApiMessagesFromUiMessages(twoRoundMessages, undefined, false) as Array<Record<string, unknown>>;
    expect(input.map((item) => String(item.type ?? item.role))).toEqual([
      "user", "function_call", "function_call_output", "assistant", "user",
    ]);
    // Core Volcengine regression assertion: every item has role/type discriminator and no null in serialization
    expect(JSON.parse(JSON.stringify(input)).every((item: unknown) => item !== null)).toBe(true);
  });

  // 2026-09-07 beta bug: second turn threw MissingParameter input.arguments. Legacy DBs may contain
  // empty-arg tool cards (ghost cards from old Responses dual-id mismatch); encoder must normalize to "{}" instead of
  // sending empty string — otherwise old conversations fail on every turn with no user recourse.
  test("normalizes empty-arg historical tool cards to \"{}\" on replay (strict endpoint validation)", () => {
    const withEmptyArgs = [
      {
        id: "a1",
        role: "ASSISTANT",
        parts: [
          { type: "tool", toolCallId: "call_ghost", toolName: "lookup", input: "", output: [], approvalState: { type: "auto" } },
          { type: "text", text: "answer" },
        ],
        annotations: [],
        createdAt: 1,
      },
      { id: "u2", role: "USER", parts: [{ type: "text", text: "second question" }], annotations: [], createdAt: 2 },
    ] as never[];
    const input = responseApiMessagesFromUiMessages(withEmptyArgs) as Array<Record<string, unknown>>;
    const call = input.find((item) => item.type === "function_call")!;
    expect(call.arguments).toBe("{}");
    // Paired output item must also not be empty (same required check).
    const output = input.find((item) => item.type === "function_call_output")!;
    expect(String(output.output ?? "").length).toBeGreaterThan(0);
  });

  test("empty tool_result produces no empty text block on Claude (Anthropic rejects empty blocks)", () => {
    const blocks = claudeBlocksFromUiParts([]);
    expect(blocks).toHaveLength(1);
    expect(String((blocks[0] as { text?: string }).text ?? "").length).toBeGreaterThan(0);
  });

  test("chat-completions history follows same rule: normalizes empty-arg tool_calls to \"{}\"", () => {
    const items: Array<Record<string, unknown>> = [];
    appendAssistantApiMessages(
      items as never,
      {
        id: "a1",
        role: "ASSISTANT",
        parts: [
          { type: "tool", toolCallId: "call_ghost", toolName: "lookup", input: "", output: [], approvalState: { type: "auto" } },
        ],
        annotations: [],
        createdAt: 1,
      } as never,
      true,
    );
    const assistantTurn = items.find((item) => Array.isArray(item.tool_calls))!;
    const toolCalls = assistantTurn.tool_calls as Array<{ function: { arguments: string } }>;
    expect(toolCalls[0]!.function.arguments).toBe("{}");
  });
});

// Strip internal tool message fields on the wire (Android 6e98691c removed name; PC also strips _rikkahub_tool_output_parts):
// name causes 400 on strict gateways, and internal parts would leak via JSON.stringify.
// Internal form keeps name/full parts for protocol converters (Google functionResponse / Claude rich media),
// while wire projection strips only those fields without touching other messages — both locked here.
describe("chatCompletionsWireMessages — strips internal tool message fields on wire", () => {
  const internalToolMessage = {
    role: "tool",
    name: "search_web",
    tool_call_id: "call_1",
    content: "result text",
    _rikkahub_tool_output_parts: [{ type: "image", url: "data:image/png;base64,AAAA" }],
  };

  test("strips name and _rikkahub_tool_output_parts from role:tool messages, preserves rest", () => {
    const wire = chatCompletionsWireMessages([internalToolMessage as never]);
    expect(wire).toHaveLength(1);
    expect(wire[0]).toEqual({ role: "tool", tool_call_id: "call_1", content: "result text" });
    const serialized = JSON.stringify(wire[0]);
    expect(serialized).not.toContain("search_web");
    expect(serialized).not.toContain("_rikkahub");
    expect(serialized).not.toContain("base64");
  });

  test("passes non-tool messages (user/assistant/system) through verbatim", () => {
    const untouched = [
      { role: "system", content: "sys" },
      { role: "user", content: "hi" },
      { role: "assistant", content: "ok", tool_calls: [{ id: "call_1", type: "function", function: { name: "search_web", arguments: "{}" } }] },
    ];
    expect(chatCompletionsWireMessages(untouched as never)).toEqual(untouched);
  });

  test("does not mutate original internal array (all three wire paths share messagesForApi)", () => {
    const messages = [internalToolMessage as never];
    chatCompletionsWireMessages(messages);
    expect((messages[0] as Record<string, unknown>).name).toBe("search_web");
    expect(Array.isArray((messages[0] as Record<string, unknown>)._rikkahub_tool_output_parts)).toBe(true);
  });

  test("internal round-trip: toolResultApiMessage retains name and full parts for converters", () => {
    const msg = toolResultApiMessage({
      type: "tool",
      toolCallId: "call_2",
      toolName: "mcp__fetch",
      input: "{}",
      output: [{ type: "text", text: "done" }],
    } as never);
    expect(msg).toEqual({
      role: "tool",
      name: "mcp__fetch",
      tool_call_id: "call_2",
      content: "done",
      _rikkahub_tool_output_parts: [{ type: "text", text: "done" }],
    });
  });
});

// Responses function tools explicitly set strict:false (Android a6dbb8cd, #1990): without it,
// Responses treats schemas as strict, turning optional fields required and causing validation errors.
// Single-source projection responseApiFunctionTool (shared by streaming/non-streaming orchestrator paths).
describe("responseApiFunctionTool — explicit strict:false", () => {
  test("declares strict:false with all four fields present", () => {
    const tool = responseApiFunctionTool({
      function: {
        name: "get_weather",
        description: "Get weather",
        parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
      },
    });
    expect(tool).toEqual({
      type: "function",
      name: "get_weather",
      description: "Get weather",
      parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
      strict: false,
    });
  });

  test("falls back to empty schema when parameters are missing (Responses rejects invalid parameters)", () => {
    const tool = responseApiFunctionTool({ function: { name: "noop" } });
    expect(tool.parameters).toEqual({ type: "object", properties: {} });
    expect(tool.strict).toBe(false);
  });
});

// Anti-double-search gate (aligned with Android ChatToolFactory.kt:21): external search_web is mutually exclusive with built-in search.
// Single gate for openAiSearchTools consumed by chat/pi/future engines;
// regressing this breaks built-in vs external exclusion on Responses -> double search.
describe("shouldUseExternalWebSearch — built-in vs external search exclusion", () => {
  const builtInSearchModel = { tools: ["search"] } as unknown as Model;
  const builtInSearchObjModel = { tools: [{ type: "search" }] } as unknown as Model;
  const plainModel = { tools: [] } as unknown as Model;

  test("model with built-in search (string or object) -> disables external regardless of global toggle", () => {
    expect(shouldUseExternalWebSearch(true, builtInSearchModel)).toBe(false);
    expect(shouldUseExternalWebSearch(true, builtInSearchObjModel)).toBe(false);
    // Case-insensitive (matches hasBuiltInTool).
    expect(shouldUseExternalWebSearch(true, { tools: ["Search"] } as unknown as Model)).toBe(false);
  });

  test("model without built-in search -> follows global toggle", () => {
    expect(shouldUseExternalWebSearch(true, plainModel)).toBe(true);
    expect(shouldUseExternalWebSearch(false, plainModel)).toBe(false);
    // Missing tools / null model -> treated as no built-in search, does not block external.
    expect(shouldUseExternalWebSearch(true, {} as Model)).toBe(true);
    expect(shouldUseExternalWebSearch(true, null)).toBe(true);
    expect(shouldUseExternalWebSearch(true, undefined)).toBe(true);
  });

  test("never injects external search when global toggle is off", () => {
    expect(shouldUseExternalWebSearch(false, builtInSearchModel)).toBe(false);
    expect(shouldUseExternalWebSearch(false, null)).toBe(false);
  });
});
