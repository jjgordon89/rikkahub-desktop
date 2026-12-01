/** Unified request dialect — single source of truth for outbound request conventions across engines.
 *
 *  Architecture:
 *    Layer 1 (this module): engine-agnostic dialect facts (pure functions, zero dependencies).
 *    Layer 2 (engine adapters): chat engine consumes directly; pi translates via model-bridge compat.
 *    Layer 3 (parity tests): cross-engine E2E assertions in pi-route.test.ts.
 *
 *  Inclusion bar: must be consistent across engines AND backed by empirical evidence or official docs.
 *  Scope: OpenAI-compatible protocols (completions/responses) plus shared model-level facts. */

/** Official OpenAI hosts (api.openai.com / Azure OpenAI): o-series/gpt-5 require
 *  max_completion_tokens, whereas third-party OpenAI-compatible endpoints generally expect max_tokens. */
export function isOfficialOpenAiHost(host: string): boolean {
  return host === "api.openai.com" || host.endsWith(".openai.azure.com");
}

/** Dialect fact: always send role 'system' (never 'developer'). Official OpenAI normalizes 'system',
 *  while third-party endpoints (DashScope, Volcengine Ark) reject 'developer' with 400. */
export const OPENAI_DEVELOPER_ROLE_ALLOWED = false;

/** Dialect fact: output cap field for chat completions (official hosts -> max_completion_tokens,
 *  all others -> max_tokens, since third-party endpoints silently ignore unknown fields). */
export function openAiMaxTokensField(host: string): "max_tokens" | "max_completion_tokens" {
  return isOfficialOpenAiHost(host) ? "max_completion_tokens" : "max_tokens";
}

/** Dialect fact: replay historical Responses API reasoning items only on official OpenAI hosts.
 *  Third-party Responses endpoints (e.g. Volcengine Ark) reject OpenAI's summary[] shape with 400. */
export function responsesHistoryReasoningAllowed(host: string): boolean {
  return isOfficialOpenAiHost(host);
}

// ===== Kimi (Moonshot) generation facts =====
// Model-level facts that apply across all channels (official, SiliconFlow, relays).
// Regexes match both kimi-kN and bare ^kN prefixes while avoiding false positives like k30.

/** K3 series (kimi-k3/k3.5/bare k3/k3-turbo...). */
const KIMI_K3_RE = /(kimi[-._/]?|^)k[-._]?3(?![0-9])/i;
/** K2.7-code(-highspeed): always thinking; sending thinking disabled returns 400. */
const KIMI_K2_7_RE = /(kimi[-._/]?|^)k[-._]?2[-._]7(?![0-9])/i;
/** K2.6: toggleable thinking; requires explicit keep:'all' to retain historical thinking. */
const KIMI_K2_6_RE = /(kimi[-._/]?|^)k[-._]?2[-._]6(?![0-9])/i;
/** K2.5+ (K2.5/K2.6/K2.7/K3): sampling params (temperature/top_p) are fixed by provider; do not send. */
const KIMI_SAMPLING_LOCKED_RE = /(kimi[-._/]?|^)k[-._]?(3|2[-._][567])(?![0-9])/i;

export function isKimiK3Model(modelId: string): boolean {
  return KIMI_K3_RE.test(modelId);
}
export function isKimiK27Model(modelId: string): boolean {
  return KIMI_K2_7_RE.test(modelId);
}
export function isKimiK26Model(modelId: string): boolean {
  return KIMI_K2_6_RE.test(modelId);
}
export function isKimiSamplingLockedModel(modelId: string): boolean {
  return KIMI_SAMPLING_LOCKED_RE.test(modelId);
}

/** Kimi reasoning generations (K2.5+): consumed by inferModelAbilities to grant REASONING capability. */
export function isKimiReasoningModel(modelId: string): boolean {
  return KIMI_SAMPLING_LOCKED_RE.test(modelId);
}

/** Dialect fact: thinking token budgets aligned with Android ReasoningLevel (MAX=32000, fallback=8000). */
export const THINKING_BUDGET_BY_LEVEL: Readonly<Record<string, number>> = {
  off: 0,
  low: 1_000,
  medium: 2_000,
  high: 8_000,
  xhigh: 16_000,
  max: 32_000,
};

export function budgetTokensFor(level: string): number {
  return THINKING_BUDGET_BY_LEVEL[level] ?? 8_000;
}

/** Dialect fact: final fallback output token cap (64000, aligned with Android) when unset/unregistered. */
export const DEFAULT_OUTPUT_TOKENS = 64_000;

// ===== Verified model output token limits (from primary vendor docs / 400 error bounds) =====
// Registered by model-level regex so limits hold across official, relay, and cloud hosts.
// Only register models with an explicit vendor-published max output limit; others fall back to DEFAULT_OUTPUT_TOKENS.
export interface OutputLimitFact {
  /** Model-level matcher (applies across all channels). */
  match: (modelId: string) => boolean;
  /** Vendor-published max output tokens. */
  cap: number;
  /** Source: official doc URL / error message + verification date. */
  source: string;
}

export const OUTPUT_LIMIT_FACTS: readonly OutputLimitFact[] = [
  {
    // Verified 2026-09-09 via Zhipu docs and upstream 400 error bound [1, 131072].
    match: isZhipuGlm53Model,
    cap: 131_072,
    source:
      "docs.bigmodel.cn GLM-5.3 (1M context, 128K max output) + upstream 400 bound [1,131072] (verified 2026-09-09)",
  },
  // ===== 2026-09 registered model output limits (aligned with mobile 2.4.x/2.5.x) =====
  {
    // OpenAI GPT-5.6 series (sol/terra/luna) & GPT-6 Astra: 128K output, 1.05M context.
    match: (id) => /gpt[-._]?5[.-]6/i.test(id) || /gpt[-._]?6/i.test(id),
    cap: 128_000,
    source: "OpenAI model docs (gpt-6-astra / gpt-5.6-sol/terra/luna): Max output 128K, Context 1.05M (2026-09-17)",
  },
  {
    // Anthropic Claude Opus/Sonnet 5.5 & 5.0: 128K sync API output.
    match: (id) => /claude-(opus|sonnet)[-._]?5([.-]5)?\b/i.test(id) || /claude-(opus|sonnet)-5-5/i.test(id),
    cap: 128_000,
    source:
      "platform.claude.com/docs/en/about-claude/models/overview (Claude Opus/Sonnet 5.5: 1M context, 128K max output, 2026-10-04)",
  },
  {
    // Anthropic Claude Opus 4.8: 128K sync API output.
    match: (id) => /claude-opus-4[.-]8/i.test(id),
    cap: 128_000,
    source: "platform.claude.com/docs/en/models/opus-4-8/overview (Context 1M, Max output 128K, 2026-09-17)",
  },
  {
    // Google Gemini 3.5 Flash (Pro unpublished in preview).
    match: (id) => /gemini-3[.-]5[.-]?flash/i.test(id) || /gemini-3[.-]5(?!.*pro)/i.test(id),
    cap: 65_536,
    source: "ai.google.dev/gemini-api/docs/models (Gemini 3.5 Flash output limit 65,536, 2026-09-17)",
  },
  {
    // DeepSeek V4.1 Flash / deepseek-flash: 384K max output.
    match: (id) => /deepseek.*(v[-._]?4[-._]?1|flash)/i.test(id) || /^deepseek-flash/i.test(id),
    cap: 384_000,
    source: "api-docs.deepseek.com/quick_start/pricing (MAXIMUM: 384K, Context 1M, 2026-09-17)",
  },
  {
    // Zhipu GLM-5.2: 128K max output.
    match: (id) => /glm-5\.2/i.test(id),
    cap: 131_072,
    source: "docs.z.ai/guides/llm/glm-5.2 (Maximum supported max_tokens: 131,072, 2026-09-17)",
  },
  {
    // Moonshot Kimi K3 (including bare id k3): 131,072 default max output.
    match: isKimiK3Model,
    cap: 131_072,
    source: "platform.kimi.com/docs/api/chat (default max_tokens 131072, 2026-09-17)",
  },
  {
    // MiniMax M3: 512K max output (1M context).
    match: (id) => /minimax[-._/]?m[-._]?3/i.test(id),
    cap: 512_000,
    source: "minimax.io/models/text/m3 + platform.minimax.io (max_tokens Max: 512000, 1M context, 2026-09-17)",
  },
  {
    // StepFun Step 3.7 Flash: 256K output and context.
    match: (id) => /step[-._]?3[.-]7[.-]?flash/i.test(id),
    cap: 262_144,
    source: "help.aliyun.com/model-studio/step-3-7-flash (unified limit 262,144, 2026-09-17)",
  },
  {
    // Meituan LongCat 2.0: 128K max output per official docs.
    match: (id) => /longcat[-._]?2/i.test(id),
    cap: 131_072,
    source: "longcat.chat official API docs (max output 128K, context 1M, 2026-09-17)",
  },
  {
    // Alibaba Qwen3.8-Max (including snapshots): 128K max output.
    match: (id) => /qwen[-._]?3[.-]8[.-]?max/i.test(id),
    cap: 131_072,
    source: "help.aliyun.com/zh/model-studio/qwen3-8-max (max output 131,072, context 1M, 2026-09-17)",
  },
];

/** Look up registered output token limit, or null if unregistered. */
export function registeredOutputLimit(modelId: string): number | null {
  for (const fact of OUTPUT_LIMIT_FACTS) {
    if (fact.match(modelId)) return fact.cap;
  }
  return null;
}

/** Normalize reasoning level (Android uppercase enum -> lowercase; off/none -> 'off'). Shared by all engines. */
export function reasoningLevelNormalized(level: string | null | undefined) {
  const normalized = String(level ?? "").toLowerCase();
  return normalized === "off" || normalized === "none" ? "off" : normalized;
}

/** Dialect fact: Kimi K3 effort mapping (accepts only low/high/max; DeepSeek uses its own table). */
export const EFFORT_LOW_HIGH_MAX_BY_LEVEL = {
  minimal: "low",
  low: "low",
  medium: "high",
  high: "high",
  xhigh: "max",
  max: "max",
} as const;

/** Six-level effort lookup; returns undefined for unknown levels. */
export function effortLowHighMaxFor(level: string): "low" | "high" | "max" | undefined {
  return (EFFORT_LOW_HIGH_MAX_BY_LEVEL as Record<string, "low" | "high" | "max">)[level];
}

/** Dialect fact: DeepSeek v4 official effort mapping (xhigh->high, max->max). */
export const DEEPSEEK_EFFORT_BY_LEVEL = {
  minimal: "low",
  low: "low",
  medium: "high",
  high: "high",
  xhigh: "high",
  max: "max",
} as const;

export function deepseekEffortFor(level: string): "low" | "high" | "max" | undefined {
  return (DEEPSEEK_EFFORT_BY_LEVEL as Record<string, "low" | "high" | "max">)[level];
}

/** Dialect fact: Zhipu GLM-5.3 narrow effort mapping (accepts only low/high/max). */
export const ZHIPU_GLM53_EFFORT_BY_LEVEL = {
  minimal: "low",
  low: "low",
  medium: "high",
  high: "high",
  xhigh: "max",
  max: "max",
} as const;

/** Dialect fact: Volcengine Ark Doubao Seed 2.x effort mapping (minimal->low because Ark minimal=off). */
export const ARK_SEED2_EFFORT_BY_LEVEL = {
  minimal: "low",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "high",
  max: "high",
} as const;

// ===== Model-level reasoning effort predicates (shared across engines) =====

/** Zhipu GLM-5.2+ supports reasoning_effort alongside thinking.type. */
export function isZhipuEffortModel(modelId: string): boolean {
  const m = /glm-(\d+)(?:\.(\d+))?/i.exec(modelId);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2] ?? 0);
  return major > 5 || (major === 5 && minor >= 2);
}

/** Zhipu GLM-5.3 series: narrow effort domain (low/high/max only). */
export function isZhipuGlm53Model(modelId: string): boolean {
  return /glm-5\.3/i.test(modelId);
}

/** Zhipu always-thinking models (GLM-5.3, GLM-4.7, GLM-4.5V): sending thinking disabled returns 400. */
export function isZhipuForcedThinkingModel(modelId: string): boolean {
  return /glm-5\.3/i.test(modelId) || /glm-4\.7/i.test(modelId) || /glm-4\.5v/i.test(modelId);
}

/** Volcengine Ark Doubao Seed 2.x+: supports reasoning_effort (older doubao only takes thinking.type). */
export function isArkSeed2Model(modelId: string): boolean {
  return /doubao-seed-[2-9]/i.test(modelId);
}

/** DashScope Qwen 3.8+ uses top-level reasoning_effort (mutually exclusive with legacy enable_thinking). */
export function isDashScopeEffortQwenModel(modelId: string): boolean {
  const m = /qwen[-._]?(\d+)(?:\.(\d+))?/i.exec(modelId);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2] ?? 0);
  return major > 3 || (major === 3 && minor >= 8);
}

/** Dialect fact: DashScope Qwen 3.8 effort mapping (xhigh/medium/low/none). */
export const DASHSCOPE_QWEN38_EFFORT_BY_LEVEL = {
  off: "none",
  minimal: "low",
  low: "low",
  medium: "medium",
  high: "xhigh",
  xhigh: "xhigh",
  max: "xhigh",
} as const;

/** Official Xiaomi MiMo hosts (api.xiaomimimo.com / token-plan-cn): use thinking:{type}. */
export function isMiMoOfficialHost(host: string): boolean {
  return host === "api.xiaomimimo.com" || host.endsWith(".xiaomimimo.com");
}

/** SiliconFlow hosted models supporting reasoning_effort alongside enable_thinking. */
export function isSiliconFlowEffortModel(modelId: string): boolean {
  return /deepseek-v4/i.test(modelId) || /glm-5\.2/i.test(modelId);
}

// ===== Gemini 3.x thinkingLevel facts =====
// Pro accepts low/high; non-Pro (e.g. 3.5 Flash) accepts minimal/low/medium/high.
const GEMINI3_PRO_THINKING_LEVEL_BY_LEVEL = {
  minimal: "low",
  low: "low",
  medium: "high",
  high: "high",
  xhigh: "high",
  max: "high",
} as const;
const GEMINI3_THINKING_LEVEL_BY_LEVEL = {
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "high",
  max: "high",
} as const;

/** Gemini 3 Pro matcher (aligned with pi isGemini3ProModel). */
export function isGemini3ProModel(modelId: string): boolean {
  return /gemini-3(?:\.\d+)?-pro/i.test(modelId);
}

/** Gemini 3+ / 4 matcher using thinking_level instead of thinking_budget. */
export function isThinkingLevelGeminiModel(modelId: string): boolean {
  return /\bgemini[-._]?[34]\b/i.test(modelId);
}

/** Map six reasoning levels to Gemini thinking_level (defaults to high for unknown levels). */
export function gemini3ThinkingLevelFor(modelId: string, level: string): string {
  const table = isGemini3ProModel(modelId) ? GEMINI3_PRO_THINKING_LEVEL_BY_LEVEL : GEMINI3_THINKING_LEVEL_BY_LEVEL;
  return (table as Record<string, string>)[level] ?? "high";
}

// ===== OpenAI-compatible vendor thinking protocols (host facts + SiliconFlow allowlist) =====

/** SiliconFlow models supporting enable_thinking (sending it to others returns 400). */
export const SILICONFLOW_THINKING_MODELS: ReadonlySet<string> = new Set([
  "Pro/moonshotai/Kimi-K2.5",
  "Pro/zai-org/GLM-5",
  "Pro/zai-org/GLM-5.1",
  "Pro/zai-org/GLM-4.7",
  "deepseek-ai/DeepSeek-V3.2",
  "Pro/deepseek-ai/DeepSeek-V3.2",
  "Qwen/Qwen3.5-397B-A17B",
  "Qwen/Qwen3.5-122B-A10B",
  "Qwen/Qwen3.5-35B-A3B",
  "Qwen/Qwen3.5-27B",
  "Qwen/Qwen3.5-9B",
  "Qwen/Qwen3.5-4B",
  "zai-org/GLM-4.6",
  "Qwen/Qwen3-8B",
  "Qwen/Qwen3-14B",
  "Qwen/Qwen3-32B",
  "Qwen/Qwen3-30B-A3B",
  "Qwen/Qwen3-235B-A22B",
  "tencent/Hunyuan-A13B-Instruct",
  "zai-org/GLM-4.5V",
  "zai-org/GLM-4.6V",
  "zai-org/GLM-5V-Turbo",
  "deepseek-ai/DeepSeek-V3.1",
  "deepseek-ai/DeepSeek-V3.2-Exp",
  "deepseek-ai/DeepSeek-V3.1-Terminus",
  "Pro/deepseek-ai/DeepSeek-V3.1-Terminus",
  "deepseek-ai/DeepSeek-V4-Flash",
  "Pro/deepseek-ai/DeepSeek-V4-Flash",
  "deepseek-ai/DeepSeek-V4-Pro",
  "Pro/deepseek-ai/DeepSeek-V4-Pro",
]);

/** Upstream vendor thinking toggle protocol:
 *  - enable-thinking-flag: top-level enable_thinking boolean (DashScope, SiliconFlow allowlist).
 *  - thinking-type-object: thinking: { type: 'enabled'|'disabled' } (Volcengine Ark, Zhipu, DeepSeek, Moonshot K2.5/K2.6).
 *  - thinking-mode-flag: top-level thinking_mode boolean (InternLM).
 *  - reasoning-effort: OpenAI top-level reasoning_effort (official, Kimi K3, Hunyuan, StepFun, relays).
 *  - suppress: send no thinking toggle (non-allowlisted SiliconFlow, always-thinking K2.7-code). */
export type OpenAiThinkingSwitchProtocol =
  | "enable-thinking-flag"
  | "thinking-type-object"
  | "thinking-mode-flag"
  | "reasoning-effort"
  | "suppress";

export function openAiThinkingSwitchProtocol(host: string, modelId: string): OpenAiThinkingSwitchProtocol {
  if (host === "dashscope.aliyuncs.com") {
    // Qwen 3.8+ and direct kimi-k3 use reasoning_effort; earlier Qwen/GLM models stay on enable_thinking.
    if (isDashScopeEffortQwenModel(modelId)) return "reasoning-effort";
    if (isKimiK3Model(modelId)) return "reasoning-effort";
    return "enable-thinking-flag";
  }
  if (host === "api.siliconflow.cn") {
    return SILICONFLOW_THINKING_MODELS.has(modelId) ? "enable-thinking-flag" : "suppress";
  }
  if (host === "ark.cn-beijing.volces.com" || host === "open.bigmodel.cn" || host === "api.deepseek.com") {
    return "thinking-type-object";
  }
  // Official Xiaomi MiMo uses generic thinking:{type}.
  if (isMiMoOfficialHost(host)) return "thinking-type-object";
  if (host === "api.moonshot.cn") {
    if (isKimiK3Model(modelId)) return "reasoning-effort"; // K3 removed thinking; effort is the only control
    if (isKimiK27Model(modelId)) return "suppress"; // Always thinking; toggle field rejected
    return "thinking-type-object"; // K2.6/K2.5/kimi-latest
  }
  if (host === "chat.intern-ai.org.cn") return "thinking-mode-flag";
  return "reasoning-effort";
}

// ===== Locked sampling parameters (model-level facts, cross-engine) =====

/** Dialect fact: models with locked sampling params (o-series, exact 'gpt-5', Kimi K2.5+).
 *  Consumed by isModelAllowTemperature; must be reused if workspace temperature is ever wired. */
export function isSamplingLockedModel(modelId: string): boolean {
  return /(^o\d|[/:_-]o\d)/i.test(modelId) || /^gpt[-._]?5$/i.test(modelId) || isKimiSamplingLockedModel(modelId);
}
