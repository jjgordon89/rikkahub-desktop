// model-bridge unit tests: protocol mapping matrix, URL conventions, auth placeholders,
// in-memory registerProvider loop, and OAuth subscription built-in identity round-trips (real pi runtime).
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";

import { defaultSettings } from "../app-config/defaults";
import { piAgentDir } from "../foundation/paths";
import type { Provider } from "../foundation/types";
import { bundledModelsFor, isOAuthProvider, OAUTH_FLOWS } from "../model-providers/auth";
import { model, provider } from "../model-providers";
import { setState, state } from "../persistence/json-store";
import {
  createPiModelRuntime,
  mapProviderModelToPi as mapAny,
  piApiFor,
  PI_THINKING_BUDGETS,
  type PiModelMapping,
  piThinkingLevelFor,
} from "./model-bridge";

function makeProvider(input: Parameters<typeof provider>[0]) {
  return provider({ apiKey: "sk-test", ...input });
}

type RegisteredMapping = Extract<PiModelMapping, { kind: "registered" }>;

/** Most tests assert apiKey provider registerProvider config. Narrows return to the registered
 *  variant; OAuth subscription (builtin) tests use mapAny directly. */
function mapProviderModelToPi(
  ...args: Parameters<typeof mapAny>
): { ok: true; mapping: RegisteredMapping } | { ok: false; reason: string } {
  const result = mapAny(...args);
  if (result.ok && result.mapping.kind !== "registered") throw new Error("expected a registered (apiKey) mapping");
  return result as { ok: true; mapping: RegisteredMapping } | { ok: false; reason: string };
}

describe("piApiFor protocol mapping matrix", () => {
  it("openai default -> openai-completions", () => {
    expect(piApiFor(makeProvider({ id: "p1", name: "P", baseUrl: "https://x/v1" }))).toBe("openai-completions");
  });
  it("openai + useResponseApi → openai-responses", () => {
    expect(piApiFor(makeProvider({ id: "p1", name: "P", baseUrl: "https://x/v1", useResponseApi: true }))).toBe(
      "openai-responses",
    );
  });
  it("openai + custom completion path -> unmappable", () => {
    expect(
      piApiFor(makeProvider({ id: "p1", name: "P", baseUrl: "https://x", chatCompletionsPath: "/api/v3/chat" })),
    ).toBeNull();
  });
  it("claude → anthropic-messages;google → google-generative-ai", () => {
    expect(piApiFor(makeProvider({ id: "p1", name: "P", baseUrl: "https://x", type: "claude" }))).toBe(
      "anthropic-messages",
    );
    expect(piApiFor(makeProvider({ id: "p1", name: "P", baseUrl: "https://x", type: "google" }))).toBe(
      "google-generative-ai",
    );
  });
});

describe("mapProviderModelToPi", () => {
  it("claude strips trailing /v1 (pi SDK appends /v1/messages); openai/google pass through verbatim", () => {
    const claude = mapProviderModelToPi(
      makeProvider({ id: "pc", name: "C", baseUrl: "https://api.anthropic.com/v1", type: "claude" }),
      model("claude-sonnet-4-5"),
    );
    if (!claude.ok) throw new Error(claude.reason);
    expect(claude.mapping.config.baseUrl).toBe("https://api.anthropic.com");

    const google = mapProviderModelToPi(
      makeProvider({
        id: "pg",
        name: "G",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        type: "google",
      }),
      model("gemini-2.5-pro"),
    );
    if (!google.ok) throw new Error(google.reason);
    expect(google.mapping.config.baseUrl).toBe("https://generativelanguage.googleapis.com/v1beta");

    const openai = mapProviderModelToPi(
      makeProvider({ id: "po", name: "O", baseUrl: "https://api.openai.com/v1" }),
      model("gpt-4.1"),
    );
    if (!openai.ok) throw new Error(openai.reason);
    expect(openai.mapping.config.baseUrl).toBe("https://api.openai.com/v1");
  });

  it("empty apiKey -> placeholder (pi requires non-empty; equivalent to empty Bearer)", () => {
    const result = mapProviderModelToPi(
      makeProvider({ id: "p1", name: "Local", baseUrl: "http://127.0.0.1:11434/v1", apiKey: "" }),
      model("qwen3:8b"),
    );
    if (!result.ok) throw new Error(result.reason);
    expect(result.mapping.config.apiKey).toBe("unused");
  });

  it("Kimi K3: feeds dialect collapse table into thinkingLevelMap (off:null) and re-enables effort", () => {
    // Holds across channels (official host or relay): determined by model id (model-level property).
    for (const baseUrl of ["https://relay.example.com/v1", "https://api.moonshot.cn/v1"]) {
      const k3 = mapProviderModelToPi(makeProvider({ id: "pk", name: "P", baseUrl }), model("kimi-k3"));
      if (!k3.ok) throw new Error(k3.reason);
      expect(k3.mapping.config.models?.[0]?.thinkingLevelMap).toEqual({
        off: null,
        minimal: "low",
        low: "low",
        medium: "high",
        high: "high",
        xhigh: "max",
        max: "max",
      });
      expect((k3.mapping.config.models?.[0]?.compat as any)?.supportsReasoningEffort).toBe(true);
    }
  });

  it("vendor thinking switch translation (Audit 7): dialect -> pi thinkingFormat/supportsReasoningEffort", () => {
    const compatOf = (baseUrl: string, modelId: string) => {
      const result = mapProviderModelToPi(makeProvider({ id: "pt", name: "P", baseUrl }), model(modelId));
      if (!result.ok) throw new Error(result.reason);
      return {
        compat: result.mapping.config.models?.[0]?.compat as Record<string, unknown> | undefined,
        thinkingLevelMap: result.mapping.config.models?.[0]?.thinkingLevelMap,
      };
    };

    // DashScope generations: qwen3.8 uses native openai reasoning_effort (off->none);
    // direct kimi-k3 uses qwen format + effort (no budget); legacy Qwen3~3.7/VL use qwen format + budget.
    const dashscope38 = compatOf("https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen3.8-max");
    expect(dashscope38.compat?.thinkingFormat).toBeUndefined();
    expect(dashscope38.compat?.supportsReasoningEffort).toBe(true);
    expect(dashscope38.compat?.thinkingTokenBudgetField).toBeUndefined();
    expect(dashscope38.thinkingLevelMap).toEqual({
      off: "none",
      minimal: "low",
      low: "low",
      medium: "medium",
      high: "xhigh",
      xhigh: "xhigh",
      max: "xhigh",
    });
    const dashscopeK3 = compatOf("https://dashscope.aliyuncs.com/compatible-mode/v1", "kimi-k3");
    expect(dashscopeK3.compat?.thinkingFormat).toBe("qwen");
    expect(dashscopeK3.compat?.supportsReasoningEffort).toBe(true);
    expect(dashscopeK3.compat?.thinkingTokenBudgetField).toBeUndefined();
    const dashscopeLegacy = compatOf("https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen3-max");
    expect(dashscopeLegacy.compat?.thinkingFormat).toBe("qwen");
    expect(dashscopeLegacy.compat?.supportsReasoningEffort).toBe(false);
    expect(dashscopeLegacy.compat?.thinkingTokenBudgetField).toBe("thinking_budget");

    // SiliconFlow: allowlisted models use qwen format; others suppress (enable_thinking returns 400).
    const sfListed = compatOf("https://api.siliconflow.cn/v1", "Qwen/Qwen3.5-397B-A17B");
    expect(sfListed.compat?.thinkingFormat).toBe("qwen");
    expect(sfListed.compat?.supportsReasoningEffort).toBe(false);
    const sfUnlisted = compatOf("https://api.siliconflow.cn/v1", "meta-llama/Llama-3.3-70B");
    expect(sfUnlisted.compat?.thinkingFormat).toBeUndefined();
    expect(sfUnlisted.compat?.supportsReasoningEffort).toBe(false);

    // SiliconFlow hosted V4: passes effort through + budget, with xhigh/max registered past clamp.
    const sfV4 = compatOf("https://api.siliconflow.cn/v1", "Pro/deepseek-ai/DeepSeek-V4-Pro");
    expect(sfV4.compat?.thinkingFormat).toBe("qwen");
    expect(sfV4.compat?.supportsReasoningEffort).toBe(true);
    expect(sfV4.thinkingLevelMap).toEqual({ xhigh: "xhigh", max: "max" });

    // Volcengine Ark Doubao Seed 2.x: deepseek format + effort using seed2 table (minimal->low, xhigh/max->high).
    const arkSeed2 = compatOf("https://ark.cn-beijing.volces.com/api/v3", "doubao-seed-2-0-pro-260215");
    expect(arkSeed2.compat?.thinkingFormat).toBe("deepseek");
    expect(arkSeed2.compat?.supportsReasoningEffort).toBe(true);
    expect(arkSeed2.thinkingLevelMap).toEqual({
      minimal: "low",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "high",
      max: "high",
    });

    // Legacy Volcengine (pre-Seed 2): thinking:{type} toggle, effort suppressed.
    const arkLegacy = compatOf("https://ark.cn-beijing.volces.com/api/v3", "doubao-1.5-thinking-pro");
    expect(arkLegacy.compat?.thinkingFormat).toBe("deepseek");
    expect(arkLegacy.compat?.supportsReasoningEffort).toBe(false);

    // Zhipu GLM-5.1 and below: zai format idempotent lock (effort stays off).
    const zhipu = compatOf("https://open.bigmodel.cn/api/paas/v4", "glm-5");
    expect(zhipu.compat?.thinkingFormat).toBe("zai");
    expect(zhipu.compat?.supportsReasoningEffort).toBeUndefined();

    // Zhipu GLM-5.2: effort re-enabled pass-through (all 7 levels), thinking can be turned off.
    const zhipu52 = compatOf("https://open.bigmodel.cn/api/paas/v4", "glm-5.2");
    expect(zhipu52.compat?.thinkingFormat).toBe("zai");
    expect(zhipu52.compat?.supportsReasoningEffort).toBe(true);
    expect(zhipu52.thinkingLevelMap).toEqual({ xhigh: "xhigh", max: "max" });

    // Zhipu GLM-5.3: forced thinking (off:null, never sends disabled which returns 400) + narrow table.
    const zhipu53 = compatOf("https://open.bigmodel.cn/api/paas/v4", "glm-5.3-flash");
    expect(zhipu53.compat?.supportsReasoningEffort).toBe(true);
    expect(zhipu53.thinkingLevelMap).toEqual({
      off: null,
      minimal: "low",
      low: "low",
      medium: "high",
      high: "high",
      xhigh: "max",
      max: "max",
    });

    // Zhipu GLM-4.7: forced thinking without effort support — hides off level only.
    const zhipu47 = compatOf("https://open.bigmodel.cn/api/paas/v4", "glm-4.7");
    expect(zhipu47.compat?.supportsReasoningEffort).toBeUndefined();
    expect(zhipu47.thinkingLevelMap).toEqual({ off: null });

    // DeepSeek official: deepseek format + v4 official table (xhigh->high; off allowed via thinking disabled).
    const deepseek = compatOf("https://api.deepseek.com/v1", "deepseek-reasoner");
    expect(deepseek.compat?.thinkingFormat).toBe("deepseek");
    expect(deepseek.thinkingLevelMap).toEqual({
      minimal: "low",
      low: "low",
      medium: "high",
      high: "high",
      xhigh: "high",
      max: "max",
    });

    // Moonshot K2.6: thinking:{type} (deepseek format); K2.7: always thinking, all suppressed.
    const k26 = compatOf("https://api.moonshot.cn/v1", "kimi-k2.6");
    expect(k26.compat?.thinkingFormat).toBe("deepseek");
    expect(k26.compat?.supportsReasoningEffort).toBe(false);
    const k27 = compatOf("https://api.moonshot.cn/v1", "kimi-k2.7-code");
    expect(k27.compat?.thinkingFormat).toBeUndefined();
    expect(k27.compat?.supportsReasoningEffort).toBe(false);

    // InternLM: no thinking_mode knob in pi, suppress thinking fields (chat-engine-only).
    const intern = compatOf("https://chat.intern-ai.org.cn/api/v1", "intern-s1");
    expect(intern.compat?.supportsReasoningEffort).toBe(false);

    // Fallback (Hunyuan/relays): pi openai format+effort defaults are correct; keep base compat overrides only.
    const hunyuan = compatOf("https://api.hunyuan.cloud.tencent.com/v1", "hunyuan-t1");
    expect(hunyuan.compat?.thinkingFormat).toBeUndefined();
    expect(hunyuan.compat?.supportsReasoningEffort).toBeUndefined();

    // NVIDIA: pi allowlist disables effort empirically; respect detection without overriding.
    const nvidia = compatOf("https://integrate.api.nvidia.com/v1", "deepseek-ai/deepseek-v4");
    expect(nvidia.compat?.thinkingFormat).toBeUndefined();
    expect(nvidia.compat?.supportsReasoningEffort).toBeUndefined();

    // anthropic/google protocols: native thinking protocols, not subject to this translation.
    const claude = mapProviderModelToPi(
      makeProvider({ id: "pc", name: "C", baseUrl: "https://api.anthropic.com/v1", type: "claude" }),
      model("claude-sonnet-4-5"),
    );
    if (!claude.ok) throw new Error(claude.reason);
    expect((claude.mapping.config.models?.[0]?.compat as any)?.thinkingFormat).toBeUndefined();
  });

  it("capability/modality translation: REASONING -> reasoning, IMAGE -> input includes image", () => {
    const result = mapProviderModelToPi(
      makeProvider({ id: "p1", name: "P", baseUrl: "https://x/v1" }),
      model("gemini-2.5-pro"), // Factory infers REASONING + IMAGE
    );
    if (!result.ok) throw new Error(result.reason);
    const entry = result.mapping.config.models?.[0];
    expect(entry?.reasoning).toBe(true);
    expect(entry?.input).toEqual(["text", "image"]);
  });

  it("compat override matrix: aligns request semantics with chat engine (2.0.0 beta bug 1/2 lock)", () => {
    // pi auto-detects unknown baseUrls as official OpenAI: sends "developer" role (400 on 3rd-party)
    // and max_completion_tokens (silently ignored on 3rd-party). See piCompatOverridesFor header.
    const compatOf = (result: ReturnType<typeof mapProviderModelToPi>) => {
      if (!result.ok) throw new Error(result.reason);
      return result.mapping.config.models?.[0]?.compat;
    };

    // Third-party OpenAI-compatible endpoints: always system + max_tokens; Volcengine Ark also
    // translates thinking switch (deepseek format, effort suppressed; Audit 7).
    expect(
      compatOf(mapProviderModelToPi(
        makeProvider({ id: "p1", name: "Ark", baseUrl: "https://ark.cn-beijing.volces.com/api/v3" }),
        model("deepseek-r1"),
      )),
    ).toEqual({
      supportsDeveloperRole: false,
      maxTokensField: "max_tokens",
      supportsStore: false,
      thinkingFormat: "deepseek",
      supportsReasoningEffort: false,
    });

    // Official OpenAI / Azure: always system + explicit max_completion_tokens (required by o-series,
    // single-sourced from dialect, T4.7).
    expect(
      compatOf(mapProviderModelToPi(
        makeProvider({ id: "p2", name: "OpenAI", baseUrl: "https://api.openai.com/v1" }),
        model("o3"),
      )),
    ).toEqual({ supportsDeveloperRole: false, maxTokensField: "max_completion_tokens", supportsStore: false });
    expect(
      compatOf(mapProviderModelToPi(
        makeProvider({ id: "p3", name: "Azure", baseUrl: "https://my-rg.openai.azure.com/openai/v1" }),
        model("o3"),
      )),
    ).toEqual({ supportsDeveloperRole: false, maxTokensField: "max_completion_tokens", supportsStore: false });

    // Responses protocol: native max_output_tokens, only role override needed.
    expect(
      compatOf(mapProviderModelToPi(
        makeProvider({ id: "p4", name: "Ark-R", baseUrl: "https://ark.cn-beijing.volces.com/api/v3", useResponseApi: true }),
        model("deepseek-r1"),
      )),
    ).toEqual({ supportsDeveloperRole: false });

    // claude protocol: mirrors chat engine adaptive dialect (thinking:adaptive + output_config.effort).
    const claudeMapping = mapProviderModelToPi(
      makeProvider({ id: "p5", name: "C", baseUrl: "https://api.anthropic.com/v1", type: "claude" }),
      model("claude-sonnet-4-5"),
    );
    if (!claudeMapping.ok) throw new Error(claudeMapping.reason);
    expect(claudeMapping.mapping.config.models?.[0]?.compat).toEqual({ forceAdaptiveThinking: true });
    expect(claudeMapping.mapping.config.models?.[0]?.thinkingLevelMap).toEqual({
      minimal: "minimal",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
    });
    // google protocol: native thinkingConfig, no dialect divergence, compat left unset.
    expect(
      compatOf(mapProviderModelToPi(
        makeProvider({ id: "p6", name: "G", baseUrl: "https://generativelanguage.googleapis.com/v1beta", type: "google" }),
        model("gemini-2.5-pro"),
      )),
    ).toBeUndefined();
  });

  it("passes through model-level custom headers (same source as chat engine applyModelRequestHeaders)", () => {
    const custom = { ...model("gpt-4.1"), customHeaders: [{ name: "X-Proxy-Token", value: "t1" }] };
    const result = mapProviderModelToPi(
      makeProvider({ id: "p1", name: "P", baseUrl: "https://x/v1" }),
      custom,
    );
    if (!result.ok) throw new Error(result.reason);
    expect(result.mapping.config.headers?.["X-Proxy-Token"]).toBe("t1");
  });

  it("carries session identity header into pi requests (§7.4); falls back to random UUID (#1902)", () => {
    const provider = makeProvider({ id: "p1", name: "P", baseUrl: "https://api.openai.com/v1" });
    const withSession = mapProviderModelToPi(provider, model("gpt-4.1"), undefined, "conv-pi");
    if (!withSession.ok) throw new Error(withSession.reason);
    expect(withSession.mapping.config.headers?.["X-Session-ID"]).toBe("conv-pi");
    // Default fallback to random UUID (OpenCode Zen rejects requests without a session header).
    const noSession = mapProviderModelToPi(provider, model("gpt-4.1"));
    if (!noSession.ok) throw new Error(noSession.reason);
    expect(noSession.mapping.config.headers?.["X-Session-ID"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("returns readable reason when unmappable", () => {
    const result = mapProviderModelToPi(
      makeProvider({ id: "p1", name: "P", baseUrl: "https://x", chatCompletionsPath: "/api/v3/chat" }),
      model("m"),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("/api/v3/chat");
  });
});

describe("createPiModelRuntime in-memory registration loop", () => {
  it("getModel retrieves registered provider with zero disk writes", async () => {
    const mapped = mapProviderModelToPi(
      makeProvider({ id: "11111111-2222-3333-4444-555555555555", name: "My Relay", baseUrl: "https://relay.example/v1" }),
      model("gpt-4.1", "GPT 4.1"),
    );
    if (!mapped.ok) throw new Error(mapped.reason);

    const { runtime, model: piModel } = await createPiModelRuntime(mapped.mapping);
    expect(piModel.id).toBe("gpt-4.1");
    expect(piModel.provider).toBe("11111111-2222-3333-4444-555555555555");
    expect(piModel.api).toBe("openai-completions");
    expect(piModel.baseUrl).toBe("https://relay.example/v1");
    expect(runtime.hasConfiguredAuth(piModel.provider)).toBe(true);

    // Zero disk writes: agentDir does not exist (in-memory auth and model store, §3.5).
    expect(existsSync(piAgentDir)).toBe(false);
  });
});

describe("OAuth subscription bridge contract: pi built-in identity round-trip (real pi runtime)", () => {
  // Regression: Kimi Code subscription previously failed getModel with host UUID because
  // host UUID and pi built-in provider ID were mixed. This suite locks the full round-trip.
  const KIMI = OAUTH_FLOWS["kimi-coding"];
  const CODEX = OAUTH_FLOWS["openai-codex"];

  function seedSignedIn(flow: typeof KIMI, extra: Partial<Provider> = {}): Provider {
    const row: Provider = {
      ...(flow === KIMI
        ? makeProvider({ id: flow.presetProviderId, name: "Kimi Code", baseUrl: "https://api.kimi.com/coding", type: "claude", apiKey: "" })
        : makeProvider({ id: flow.presetProviderId, name: "ChatGPT", baseUrl: "https://chatgpt.com/backend-api/codex", useResponseApi: true, apiKey: "" })),
      authMode: "oauth",
      enabled: true,
      oauth: { flow: flow.id, credential: { type: "oauth", access: "acc", refresh: "ref", expires: 9999999999000 }, signedInAt: 1 },
      models: bundledModelsFor(flow.id),
      ...extra,
    };
    setState({ settings: { ...structuredClone(defaultSettings()), providers: [row] } } as any);
    return row;
  }

  beforeEach(() => setState({ settings: structuredClone(defaultSettings()) } as any));
  afterEach(() => setState({ ...state, settings: { ...state.settings, providers: [] } } as any));

  it("Kimi Code: maps to built-in kimi-coding, retrieves k3 (anthropic-messages), auth supplied by our store", async () => {
    const row = seedSignedIn(KIMI);
    const k3 = row.models.find((m) => m.modelId === "k3")!;
    const mapped = mapAny(row, k3, undefined, "conv-ws");
    if (!mapped.ok) throw new Error(mapped.reason);
    expect(mapped.mapping.kind).toBe("builtin");
    expect(mapped.mapping.providerId).toBe("kimi-coding");

    const { runtime, model: piModel } = await createPiModelRuntime(mapped.mapping);
    expect(piModel.provider).toBe("kimi-coding");
    expect(piModel.id).toBe("k3");
    expect(piModel.api).toBe("anthropic-messages");
    expect(piModel.baseUrl).toBe("https://api.kimi.com/coding");
    // Built-in definition is authoritative: upstream compat/level tables are not overwritten.
    expect((piModel.compat as Record<string, unknown> | undefined)?.forceAdaptiveThinking).toBe(true);
    // Host layers only its own additions: session identity header (§7.4).
    expect(piModel.headers?.["X-Session-ID"]).toBe("conv-ws");
    // Credentials come from host state via createPiCredentialStore (pi id -> flow -> row).
    expect(runtime.hasConfiguredAuth("kimi-coding")).toBe(true);
    const auth = await runtime.getAuth(piModel);
    expect(auth?.auth.apiKey ?? auth?.auth.headers?.Authorization).toContain("acc");
    // Zero disk writes unchanged.
    expect(existsSync(piAgentDir)).toBe(false);
  });

  it("ChatGPT: maps to built-in openai-codex and retrieves openai-codex-responses (not host openai-responses)", async () => {
    const row = seedSignedIn(CODEX);
    const target = row.models[0]!;
    const mapped = mapAny(row, target);
    if (!mapped.ok) throw new Error(mapped.reason);
    expect(mapped.mapping.providerId).toBe("openai-codex");
    const { model: piModel } = await createPiModelRuntime(mapped.mapping);
    expect(piModel.provider).toBe("openai-codex");
    expect(piModel.id).toBe(target.modelId);
    expect(piModel.api).toBe("openai-codex-responses");
  });

  it("every model in the bundled login catalog resolves in pi built-in catalog", async () => {
    for (const flow of [KIMI, CODEX]) {
      const row = seedSignedIn(flow);
      expect(row.models.length).toBeGreaterThan(0);
      for (const m of row.models) {
        const mapped = mapAny(row, m);
        if (!mapped.ok) throw new Error(mapped.reason);
        const { runtime, model: piModel } = await createPiModelRuntime(mapped.mapping);
        expect(runtime.getModel(flow.piProviderId, m.modelId)).toBeDefined();
        expect(piModel.id).toBe(m.modelId);
      }
    }
  });

  it("when built-in catalog lags vendor: clones from same-provider template with host id/capabilities", async () => {
    const row = seedSignedIn(KIMI);
    const fresh = model("k4-preview", "Kimi K4 Preview");
    fresh.abilities.push("REASONING");
    const mapped = mapAny(row, fresh);
    if (!mapped.ok) throw new Error(mapped.reason);
    const { model: piModel } = await createPiModelRuntime(mapped.mapping);
    expect(piModel.provider).toBe("kimi-coding");
    expect(piModel.id).toBe("k4-preview");
    expect(piModel.name).toBe("Kimi K4 Preview");
    expect(piModel.reasoning).toBe(true);
    expect(piModel.api).toBe("anthropic-messages");
    expect(piModel.baseUrl).toBe("https://api.kimi.com/coding");
  });

  it("unauthenticated preset OAuth provider still maps to built-in identity; missing auth fails at request time", async () => {
    const row = seedSignedIn(KIMI, { oauth: undefined, enabled: false });
    const mapped = mapAny(row, row.models[0]!);
    if (!mapped.ok) throw new Error(mapped.reason);
    expect(mapped.mapping.providerId).toBe("kimi-coding");
    const { runtime } = await createPiModelRuntime(mapped.mapping);
    expect(runtime.hasConfiguredAuth("kimi-coding")).toBe(false);
  });

  it("apiKey provider -> registered variant via registerProvider", () => {
    const mapped = mapAny(
      makeProvider({ id: "p-key", name: "K", baseUrl: "https://relay.example/v1" }),
      model("gpt-4.1", "GPT 4.1"),
    );
    if (!mapped.ok) throw new Error(mapped.reason);
    expect(mapped.mapping.kind).toBe("registered");
    expect(isOAuthProvider(mapped.mapping.provider)).toBe(false);
    expect(mapped.mapping.providerId).toBe("p-key");
  });
});

describe("xhigh/max level pass-through (aligned with chat engine)", () => {
  it("generic reasoning-effort registers xhigh/max identity + off->none (bypasses pi default clamp)", () => {
    const reasoner = model("some-reasoner", "Reasoner");
    reasoner.abilities.push("REASONING");
    const result = mapProviderModelToPi(
      makeProvider({ id: "p-effort", name: "Relay", baseUrl: "https://relay.example/v1" }),
      reasoner,
    );
    if (!result.ok) throw new Error(result.reason);
    expect(result.mapping.config.models?.[0]?.thinkingLevelMap).toEqual({ off: "none", xhigh: "xhigh", max: "max" });
  });

  it("vendor-specific protocols are not overridden (effort suppressed or custom collapse table)", () => {
    const arkModel = model("deepseek-r1", "DS");
    arkModel.abilities.push("REASONING");
    const ark = mapProviderModelToPi(
      makeProvider({ id: "p-ark", name: "Ark", baseUrl: "https://ark.cn-beijing.volces.com/api/v3" }),
      arkModel,
    );
    if (!ark.ok) throw new Error(ark.reason);
    expect(ark.mapping.config.models?.[0]?.thinkingLevelMap).toBeUndefined();
  });

  it("google protocol registers xhigh/max (hits injected budget table, compat unset; off short-circuits)", () => {
    const gm = model("gemini-2.5-flash", "GF");
    gm.abilities.push("REASONING");
    const google = mapProviderModelToPi(
      makeProvider({ id: "p-g", name: "G", baseUrl: "https://generativelanguage.googleapis.com/v1beta", type: "google" }),
      gm,
    );
    if (!google.ok) throw new Error(google.reason);
    expect(google.mapping.config.models?.[0]?.thinkingLevelMap).toEqual({ off: "none", xhigh: "xhigh", max: "max" });
    expect(google.mapping.config.models?.[0]?.compat).toBeUndefined();
  });

  it("openai-responses registers xhigh/max (mirrors chat engine pass-through) and off->none", () => {
    const rm = model("gpt-5.2", "G5");
    rm.abilities.push("REASONING");
    const responses = mapProviderModelToPi(
      makeProvider({ id: "p-r", name: "R", baseUrl: "https://api.openai.com/v1", useResponseApi: true }),
      rm,
    );
    if (!responses.ok) throw new Error(responses.reason);
    expect(responses.mapping.config.models?.[0]?.thinkingLevelMap).toEqual({ off: "none", xhigh: "xhigh", max: "max" });
  });
});

describe("piThinkingLevelFor level translation (assistant setting -> pi session level)", () => {
  it("maps Android uppercase 6 levels directly to pi lowercase levels", () => {
    expect(piThinkingLevelFor("MINIMAL")).toBe("minimal");
    expect(piThinkingLevelFor("LOW")).toBe("low");
    expect(piThinkingLevelFor("MEDIUM")).toBe("medium");
    expect(piThinkingLevelFor("HIGH")).toBe("high");
    expect(piThinkingLevelFor("XHIGH")).toBe("xhigh");
    expect(piThinkingLevelFor("MAX")).toBe("max");
  });

  it("normalizes off/none to off (shared with chat engine)", () => {
    expect(piThinkingLevelFor("OFF")).toBe("off");
    expect(piThinkingLevelFor("NONE")).toBe("off");
    expect(piThinkingLevelFor("none")).toBe("off");
  });

  it("auto/empty/unknown falls back to medium", () => {
    expect(piThinkingLevelFor("AUTO")).toBe("medium");
    expect(piThinkingLevelFor(null)).toBe("medium");
    expect(piThinkingLevelFor(undefined)).toBe("medium");
    expect(piThinkingLevelFor("")).toBe("medium");
    expect(piThinkingLevelFor("ultra_unknown")).toBe("medium");
  });
});

describe("PI_THINKING_BUDGETS projection (matches chat engine Google 2.x values)", () => {
  it("derives all 6 keys from dialect budget table (xhigh/max match chat engine)", () => {
    expect(PI_THINKING_BUDGETS).toEqual({ minimal: 8000, low: 1000, medium: 2000, high: 8000, xhigh: 16000, max: 32000 });
  });

  it("vendor patch lock: exact budget key takes precedence, falls back to clamp without injection", async () => {
    // Semantic anchor for [RIKKAHUB PATCH: budget-xhigh-max] — tests vendored pi lookup directly.
    const { thinkingBudgetForLevel } = await import("../../pi/packages/ai/src/api/simple-options.ts");
    expect(thinkingBudgetForLevel("max", PI_THINKING_BUDGETS)).toBe(32000);
    expect(thinkingBudgetForLevel("xhigh", PI_THINKING_BUDGETS)).toBe(16000);
    // Without injection: falls back to pi default table and clamps xhigh/max -> high (16384).
    expect(thinkingBudgetForLevel("max")).toBe(16384);
  });
});
