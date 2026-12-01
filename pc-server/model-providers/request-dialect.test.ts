// Unit tests for request-dialect: host -> dialect facts mapping matrix (see request-dialect.ts).
import { describe, expect, it } from "bun:test";
import {
  ARK_SEED2_EFFORT_BY_LEVEL,
  deepseekEffortFor,
  gemini3ThinkingLevelFor,
  isArkSeed2Model,
  isGemini3ProModel,
  isKimiK26Model,
  isKimiK27Model,
  isKimiK3Model,
  isKimiReasoningModel,
  isKimiSamplingLockedModel,
  isMiMoOfficialHost,
  isSamplingLockedModel,
  isSiliconFlowEffortModel,
  isThinkingLevelGeminiModel,
  isZhipuEffortModel,
  isZhipuForcedThinkingModel,
  isZhipuGlm53Model,
  EFFORT_LOW_HIGH_MAX_BY_LEVEL,
  effortLowHighMaxFor,
  OPENAI_DEVELOPER_ROLE_ALLOWED,
  isOfficialOpenAiHost,
  openAiMaxTokensField,
  openAiThinkingSwitchProtocol,
  registeredOutputLimit,
  responsesHistoryReasoningAllowed,
  SILICONFLOW_THINKING_MODELS,
  ZHIPU_GLM53_EFFORT_BY_LEVEL,
} from "./request-dialect";

describe("request-dialect", () => {
  it("developer role fact: always disallowed", () => {
    expect(OPENAI_DEVELOPER_ROLE_ALLOWED).toBe(false);
  });

  it("official OpenAI host detection: api.openai.com and Azure OpenAI only", () => {
    expect(isOfficialOpenAiHost("api.openai.com")).toBe(true);
    expect(isOfficialOpenAiHost("my-rg.openai.azure.com")).toBe(true);
    // Reject prefix spoofing (endsWith with dot boundary).
    expect(isOfficialOpenAiHost("evil-api.openai.com.cn")).toBe(false);
    expect(isOfficialOpenAiHost("openai.azure.com.evil.cn")).toBe(false);
    expect(isOfficialOpenAiHost("ark.cn-beijing.volces.com")).toBe(false);
    expect(isOfficialOpenAiHost("dashscope.aliyuncs.com")).toBe(false);
    expect(isOfficialOpenAiHost("api.siliconflow.cn")).toBe(false);
    expect(isOfficialOpenAiHost("openrouter.ai")).toBe(false);
    expect(isOfficialOpenAiHost("127.0.0.1")).toBe(false);
    expect(isOfficialOpenAiHost("")).toBe(false);
  });

  it("output limit field name: max_completion_tokens for official hosts, max_tokens otherwise", () => {
    expect(openAiMaxTokensField("api.openai.com")).toBe("max_completion_tokens");
    expect(openAiMaxTokensField("my-rg.openai.azure.com")).toBe("max_completion_tokens");
    expect(openAiMaxTokensField("ark.cn-beijing.volces.com")).toBe("max_tokens");
    expect(openAiMaxTokensField("dashscope.aliyuncs.com")).toBe("max_tokens");
    expect(openAiMaxTokensField("127.0.0.1")).toBe("max_tokens");
  });

  it("output limit registry: GLM-5.3 family is 131072", () => {
    // Registry takes precedence over models.dev using first-party official documentation.
    expect(registeredOutputLimit("glm-5.3")).toBe(131_072);
    expect(registeredOutputLimit("glm-5.3-flash")).toBe(131_072);
    expect(registeredOutputLimit("GLM-5.3")).toBe(131_072);
    // Unregistered models return null and fall back to catalog/default.
    expect(registeredOutputLimit("gpt-5")).toBeNull();
    expect(registeredOutputLimit("")).toBeNull();
  });

  it("output limit registry: 2026-09 newly registered models; unpublished models return null", () => {
    // Each entry corresponds to OUTPUT_LIMIT_FACTS (verified 2026-09-17).
    expect(registeredOutputLimit("gpt-5.6-sol")).toBe(128_000);
    expect(registeredOutputLimit("gpt-5.6")).toBe(128_000); // alias
    expect(registeredOutputLimit("gpt-6-astra")).toBe(128_000);
    expect(registeredOutputLimit("claude-opus-4-8")).toBe(128_000);
    expect(registeredOutputLimit("gemini-3.5-flash")).toBe(65_536);
    expect(registeredOutputLimit("deepseek-flash")).toBe(384_000);
    expect(registeredOutputLimit("deepseek-v4.1-flash")).toBe(384_000);
    expect(registeredOutputLimit("glm-5.2")).toBe(131_072); // same limit as 5.3, separate entry
    expect(registeredOutputLimit("kimi-k3")).toBe(131_072);
    expect(registeredOutputLimit("k3")).toBe(131_072); // bare id
    expect(registeredOutputLimit("minimax-m3")).toBe(512_000);
    expect(registeredOutputLimit("step-3.7-flash")).toBe(262_144);
    expect(registeredOutputLimit("longcat-2.0")).toBe(131_072);
    expect(registeredOutputLimit("qwen3.8-max")).toBe(131_072);
    expect(registeredOutputLimit("qwen3.8-max-0902")).toBe(131_072); // snapshot version
    // Gemini 3.5 Pro has no published output limit; intentionally unregistered (returns null).
    expect(registeredOutputLimit("gemini-3.5-pro")).toBeNull();
  });

  it("output limit registry: Claude 5.5 and 5.0 series", () => {
    expect(registeredOutputLimit("claude-opus-5-5")).toBe(128_000);
    expect(registeredOutputLimit("claude-sonnet-5-5")).toBe(128_000);
    // 5.0 series shares the same spec as 5.5 (Context 1M, Max output 128K).
    expect(registeredOutputLimit("claude-opus-5")).toBe(128_000);
    expect(registeredOutputLimit("claude-sonnet-5")).toBe(128_000);
    // Legacy 4.x series does not match this entry.
    expect(registeredOutputLimit("claude-opus-4-5")).toBeNull();
    expect(registeredOutputLimit("claude-haiku-4-5")).toBeNull();
  });

  it("thinkingLevel Gemini detection: 3/4 series match, 2.5 and non-Gemini do not", () => {
    expect(isThinkingLevelGeminiModel("gemini-3-pro")).toBe(true);
    expect(isThinkingLevelGeminiModel("gemini-3.5-flash")).toBe(true);
    expect(isThinkingLevelGeminiModel("gemini-4-pro")).toBe(true); // forward-compat Android alias
    expect(isThinkingLevelGeminiModel("gemini-4-flash-preview")).toBe(true);
    expect(isThinkingLevelGeminiModel("gemini-2.5-flash")).toBe(false);
    expect(isThinkingLevelGeminiModel("gemini-2.5-pro")).toBe(false);
    expect(isThinkingLevelGeminiModel("gemini-flash-latest")).toBe(false); // 2.x latest
    expect(isThinkingLevelGeminiModel("gemma-4-31b-it")).toBe(false); // word boundary: not gemini-N
  });

  it("historical reasoning items: echoed only to official hosts", () => {
    expect(responsesHistoryReasoningAllowed("api.openai.com")).toBe(true);
    expect(responsesHistoryReasoningAllowed("my-rg.openai.azure.com")).toBe(true);
    expect(responsesHistoryReasoningAllowed("ark.cn-beijing.volces.com")).toBe(false);
    expect(responsesHistoryReasoningAllowed("open.bigmodel.cn")).toBe(false);
    expect(responsesHistoryReasoningAllowed("")).toBe(false);
  });
});

// Kimi generation facts (model-level, cross-channel, cross-engine).
describe("request-dialect Kimi generations", () => {
  it("K3 detection: kimi-k3 variants, bare k3, k3.5 match; k30 and K2.x do not", () => {
    expect(isKimiK3Model("kimi-k3")).toBe(true);
    expect(isKimiK3Model("Kimi-K3-Turbo")).toBe(true);
    expect(isKimiK3Model("moonshotai/Kimi-K3")).toBe(true);
    expect(isKimiK3Model("kimi-k3.5")).toBe(true);
    expect(isKimiK3Model("k3")).toBe(true);
    expect(isKimiK3Model("kimi-k30")).toBe(false);
    expect(isKimiK3Model("kimi-k2.6")).toBe(false);
    expect(isKimiK3Model("kimi-latest")).toBe(false);
  });

  it("K2.7/K2.6 detection: includes -code(-highspeed) suffixes without overlap", () => {
    expect(isKimiK27Model("kimi-k2.7-code")).toBe(true);
    expect(isKimiK27Model("kimi-k2.7-code-highspeed")).toBe(true);
    expect(isKimiK27Model("kimi-k2.6")).toBe(false);
    expect(isKimiK26Model("kimi-k2.6")).toBe(true);
    expect(isKimiK26Model("kimi-k2.7-code")).toBe(false);
  });

  it("bare names (without kimi prefix): start-anchored matches; no false positives mid-string", () => {
    expect(isKimiK3Model("k3.5")).toBe(true);
    expect(isKimiK3Model("k3-turbo")).toBe(true);
    expect(isKimiK27Model("k2.7-code")).toBe(true);
    expect(isKimiK26Model("k2.6")).toBe(true);
    expect(isKimiSamplingLockedModel("k2.5")).toBe(true);
    expect(isKimiReasoningModel("k2.7-code-highspeed")).toBe(true);
    // False-positive guards: mid-string k+digit without kimi context, or concatenated digits.
    expect(isKimiK3Model("grok-3")).toBe(false);
    expect(isKimiK3Model("k30")).toBe(false);
    expect(isKimiK27Model("mark2.7")).toBe(false);
    expect(isKimiSamplingLockedModel("k2")).toBe(false);
  });

  it("sampling lock: K2.5+ locks temperature/top_p; older generations do not", () => {
    for (const id of ["kimi-k2.5", "kimi-k2.6", "kimi-k2.7-code", "kimi-k3", "k3", "Pro/moonshotai/Kimi-K2.5"]) {
      expect(isKimiSamplingLockedModel(id)).toBe(true);
    }
    for (const id of ["kimi-latest", "moonshot-v1-8k", "kimi-k2", "gpt-4o"]) {
      expect(isKimiSamplingLockedModel(id)).toBe(false);
    }
  });

  it("reasoning generation predicate: K2.5+ supports thinking", () => {
    for (const id of ["kimi-k2.5", "kimi-k2.6", "kimi-k2.7-code", "kimi-k3", "kimi-k3.5", "k3", "Pro/moonshotai/Kimi-K2.5"]) {
      expect(isKimiReasoningModel(id)).toBe(true);
    }
    for (const id of ["kimi-latest", "moonshot-v1-8k", "kimi-k2", "gpt-4o"]) {
      expect(isKimiReasoningModel(id)).toBe(false);
    }
  });

  it("sampling lock (cross-engine): o-series, exact gpt-5, Kimi K2.5+ locked; gpt-5.1+ unlocked", () => {
    for (const id of ["o3", "o1-mini", "provider/o4-mini", "gpt-5", "kimi-k3", "kimi-k2.5"]) {
      expect(isSamplingLockedModel(id)).toBe(true);
    }
    for (const id of ["gpt-5.1", "gpt-5.2-turbo", "gpt-4o", "kimi-latest", "claude-sonnet-4-5", "gemini-2.5-pro"]) {
      expect(isSamplingLockedModel(id)).toBe(false);
    }
  });

  it("K3 effort mapping: 6 levels -> low/high/max; unknown returns undefined", () => {
    expect(effortLowHighMaxFor("minimal")).toBe("low");
    expect(effortLowHighMaxFor("low")).toBe("low");
    expect(effortLowHighMaxFor("medium")).toBe("high");
    expect(effortLowHighMaxFor("high")).toBe("high");
    expect(effortLowHighMaxFor("xhigh")).toBe("max");
    expect(effortLowHighMaxFor("max")).toBe("max");
    expect(effortLowHighMaxFor("auto")).toBeUndefined();
    expect(effortLowHighMaxFor("off")).toBeUndefined();
    // Range check: every mapped value must be a valid K3 effort level.
    for (const value of Object.values(EFFORT_LOW_HIGH_MAX_BY_LEVEL)) {
      expect(["low", "high", "max"]).toContain(value);
    }
  });
});

// Vendor thinking toggle protocol (Audit 7): host-level facts shared by chat and pi engines.
describe("request-dialect vendor thinking toggle protocol", () => {
  it("host-level detection: DashScope by gen; Volcengine/Zhipu/DeepSeek=thinking.type; InternLM=thinking_mode; fallback=reasoning_effort", () => {
    // DashScope by generation: qwen3.8 and kimi-k3 use reasoning_effort; others keep enable_thinking.
    expect(openAiThinkingSwitchProtocol("dashscope.aliyuncs.com", "qwen3-max")).toBe("enable-thinking-flag");
    expect(openAiThinkingSwitchProtocol("dashscope.aliyuncs.com", "qwen3.5-397b-a17b")).toBe("enable-thinking-flag");
    expect(openAiThinkingSwitchProtocol("dashscope.aliyuncs.com", "qwen3.8-max")).toBe("reasoning-effort");
    expect(openAiThinkingSwitchProtocol("dashscope.aliyuncs.com", "kimi-k3")).toBe("reasoning-effort");
    expect(openAiThinkingSwitchProtocol("ark.cn-beijing.volces.com", "doubao-seed-2.0")).toBe("thinking-type-object");
    expect(openAiThinkingSwitchProtocol("open.bigmodel.cn", "glm-5")).toBe("thinking-type-object");
    expect(openAiThinkingSwitchProtocol("api.deepseek.com", "deepseek-reasoner")).toBe("thinking-type-object");
    expect(openAiThinkingSwitchProtocol("chat.intern-ai.org.cn", "intern-s1")).toBe("thinking-mode-flag");
    // Fallback: OpenAI/Hunyuan/StepFun/relays use native reasoning_effort (including tokenhub.tencentmaas.com).
    expect(openAiThinkingSwitchProtocol("api.openai.com", "o3")).toBe("reasoning-effort");
    expect(openAiThinkingSwitchProtocol("api.hunyuan.cloud.tencent.com", "hunyuan-t1")).toBe("reasoning-effort");
    expect(openAiThinkingSwitchProtocol("tokenhub.tencentmaas.com", "hy3")).toBe("reasoning-effort");
    expect(openAiThinkingSwitchProtocol("api.stepfun.com", "step-3")).toBe("reasoning-effort");
    expect(openAiThinkingSwitchProtocol("relay.example.com", "some-model")).toBe("reasoning-effort");
  });

  it("SiliconFlow: allowlisted models use enable_thinking, others suppress", () => {
    expect(SILICONFLOW_THINKING_MODELS.size).toBeGreaterThan(0);
    expect(openAiThinkingSwitchProtocol("api.siliconflow.cn", "Qwen/Qwen3.5-397B-A17B")).toBe("enable-thinking-flag");
    expect(openAiThinkingSwitchProtocol("api.siliconflow.cn", "Pro/zai-org/GLM-5")).toBe("enable-thinking-flag");
    expect(openAiThinkingSwitchProtocol("api.siliconflow.cn", "meta-llama/Llama-3.3-70B")).toBe("suppress");
  });

  it("Moonshot generation dispatch: K3=effort, K2.7=suppress, K2.6/K2.5/legacy=thinking.type", () => {
    expect(openAiThinkingSwitchProtocol("api.moonshot.cn", "kimi-k3")).toBe("reasoning-effort");
    expect(openAiThinkingSwitchProtocol("api.moonshot.cn", "kimi-k2.7-code")).toBe("suppress");
    expect(openAiThinkingSwitchProtocol("api.moonshot.cn", "kimi-k2.6")).toBe("thinking-type-object");
    expect(openAiThinkingSwitchProtocol("api.moonshot.cn", "kimi-k2.5")).toBe("thinking-type-object");
    expect(openAiThinkingSwitchProtocol("api.moonshot.cn", "kimi-latest")).toBe("thinking-type-object");
  });

  it("Xiaomi MiMo official host: thinking:{type} (including token-plan-cn subdomain)", () => {
    expect(openAiThinkingSwitchProtocol("api.xiaomimimo.com", "mimo-v3")).toBe("thinking-type-object");
    expect(openAiThinkingSwitchProtocol("token-plan-cn.xiaomimimo.com", "mimo-v3")).toBe("thinking-type-object");
    expect(isMiMoOfficialHost("api.xiaomimimo.com")).toBe(true);
    expect(isMiMoOfficialHost("token-plan-cn.xiaomimimo.com")).toBe(true);
    // False-positive guards: other hosts and empty strings.
    expect(isMiMoOfficialHost("api.openai.com")).toBe(false);
    expect(isMiMoOfficialHost("")).toBe(false);
  });
});

// 2026-09 dialect predicates and effort tables (shared by chat engine and workspace model-bridge).
// Gemini 3 thinkingLevel table: matches pi getThinkingLevel.
describe("request-dialect Gemini 3 thinkingLevel table", () => {
  it("Pro detection: gemini-3-pro/3.5-pro match; flash and 2.5-pro do not", () => {
    expect(isGemini3ProModel("gemini-3-pro-preview")).toBe(true);
    expect(isGemini3ProModel("gemini-3.5-pro")).toBe(true);
    expect(isGemini3ProModel("gemini-3.5-flash")).toBe(false);
    expect(isGemini3ProModel("gemini-2.5-pro")).toBe(false);
  });

  it("Pro maps to low/high only; non-Pro supports full range; xhigh/max map to high", () => {
    expect(gemini3ThinkingLevelFor("gemini-3-pro-preview", "minimal")).toBe("low");
    expect(gemini3ThinkingLevelFor("gemini-3-pro-preview", "medium")).toBe("high");
    expect(gemini3ThinkingLevelFor("gemini-3-pro-preview", "xhigh")).toBe("high");
    expect(gemini3ThinkingLevelFor("gemini-3.5-flash", "minimal")).toBe("minimal");
    expect(gemini3ThinkingLevelFor("gemini-3.5-flash", "medium")).toBe("medium");
    expect(gemini3ThinkingLevelFor("gemini-3.5-flash", "max")).toBe("high");
    expect(gemini3ThinkingLevelFor("gemini-3.5-flash", "unknown-future")).toBe("high");
  });
});

describe("request-dialect 2026-09 predicates and mapping tables", () => {
  it("Zhipu version predicates: 5.2+ effort, 5.3 narrow table, always-thinking 5.3/4.7/4.5V", () => {
    expect(isZhipuEffortModel("glm-5.1")).toBe(false);
    expect(isZhipuEffortModel("glm-5.2")).toBe(true);
    expect(isZhipuEffortModel("GLM-5.3-Flash")).toBe(true);
    expect(isZhipuEffortModel("glm-6")).toBe(true);
    expect(isZhipuEffortModel("glm-4.7")).toBe(false);
    expect(isZhipuGlm53Model("glm-5.3")).toBe(true);
    expect(isZhipuGlm53Model("glm-5.3-flash")).toBe(true);
    expect(isZhipuGlm53Model("glm-5.2")).toBe(false);
    expect(isZhipuForcedThinkingModel("glm-5.3")).toBe(true);
    expect(isZhipuForcedThinkingModel("glm-4.7")).toBe(true);
    expect(isZhipuForcedThinkingModel("glm-4.5v")).toBe(true);
    expect(isZhipuForcedThinkingModel("glm-4.6")).toBe(false);
    expect(isZhipuForcedThinkingModel("glm-5.2")).toBe(false);
  });

  it("Volcengine Seed 2.x predicate and table: seed-2+ matches; minimal->low, xhigh/max->high", () => {
    expect(isArkSeed2Model("doubao-seed-2-0-pro-260215")).toBe(true);
    expect(isArkSeed2Model("doubao-seed-2.0")).toBe(true);
    expect(isArkSeed2Model("doubao-seed-3-pro")).toBe(true);
    expect(isArkSeed2Model("doubao-1.5-thinking-pro")).toBe(false);
    expect(ARK_SEED2_EFFORT_BY_LEVEL).toEqual({
      minimal: "low",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "high",
      max: "high",
    });
  });

  it("DeepSeek v4 vs K3 effort divergence: DS xhigh->high, K3 xhigh->max", () => {
    expect(deepseekEffortFor("xhigh")).toBe("high");
    expect(deepseekEffortFor("max")).toBe("max");
    expect(deepseekEffortFor("medium")).toBe("high");
    expect(effortLowHighMaxFor("xhigh")).toBe("max");
  });

  it("Zhipu 5.3 narrow table: only max/high/low accepted", () => {
    expect(ZHIPU_GLM53_EFFORT_BY_LEVEL).toEqual({
      minimal: "low",
      low: "low",
      medium: "high",
      high: "high",
      xhigh: "max",
      max: "max",
    });
  });

  it("SiliconFlow effort-hosted model predicate: V4/GLM-5.2 match, V3.2 does not", () => {
    expect(isSiliconFlowEffortModel("Pro/deepseek-ai/DeepSeek-V4-Pro")).toBe(true);
    expect(isSiliconFlowEffortModel("deepseek-ai/DeepSeek-V4-Flash")).toBe(true);
    expect(isSiliconFlowEffortModel("Pro/zai-org/GLM-5.2")).toBe(true);
    expect(isSiliconFlowEffortModel("deepseek-ai/DeepSeek-V3.2")).toBe(false);
  });

  it("allowlist additions: 2026-09 official enable_thinking entries", () => {
    for (const id of [
      "Qwen/Qwen3-235B-A22B",
      "zai-org/GLM-4.6V",
      "zai-org/GLM-5V-Turbo",
      "deepseek-ai/DeepSeek-V3.1",
      "deepseek-ai/DeepSeek-V3.2-Exp",
    ]) {
      expect(SILICONFLOW_THINKING_MODELS.has(id)).toBe(true);
    }
  });
});
