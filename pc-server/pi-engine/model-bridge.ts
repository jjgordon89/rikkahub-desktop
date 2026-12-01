// pi-engine/model-bridge.ts — Bridge from our provider/model config to pi model runtime (spec §3.5).
//
// Principle: models and keys live solely in state.json; pi is stateless and hydrated per session.
// Injection uses ModelRuntime's public in-memory registerProvider API (designed for extensions);
// pi's models.json / auth.json never exist on disk (modelsPath: null uses in-memory store).
//
// Contract: incoming provider must be the effective provider (with providerOverwrite already expanded by findModel),
// matching the chat engine verbatim so workspace sessions use the exact model configured in Settings.
import type { Api, KnownApi, Model as PiModel } from "../../pi/packages/ai/src/types.ts";
import { AuthStorage } from "../../pi/packages/coding-agent/src/core/auth-storage.ts";
import { ModelRuntime } from "../../pi/packages/coding-agent/src/core/model-runtime.ts";
import type { ProviderConfigInput } from "../../pi/packages/coding-agent/src/core/provider-composer.ts";
import type { Model, Provider } from "../foundation/types";
import { hostOfProvider } from "../inference-engine/message-builder";
import { applyModelRequestHeaders } from "../model-providers";
import { createPiCredentialStore, isOAuthProvider, oauthFlowFor } from "../model-providers/auth";
import {
  ARK_SEED2_EFFORT_BY_LEVEL,
  budgetTokensFor,
  DASHSCOPE_QWEN38_EFFORT_BY_LEVEL,
  DEEPSEEK_EFFORT_BY_LEVEL,
  DEFAULT_OUTPUT_TOKENS,
  EFFORT_LOW_HIGH_MAX_BY_LEVEL,
  isArkSeed2Model,
  isDashScopeEffortQwenModel,
  isKimiK3Model,
  isSiliconFlowEffortModel,
  isZhipuEffortModel,
  isZhipuForcedThinkingModel,
  isZhipuGlm53Model,
  OPENAI_DEVELOPER_ROLE_ALLOWED,
  openAiMaxTokensField,
  openAiThinkingSwitchProtocol,
  reasoningLevelNormalized,
  ZHIPU_GLM53_EFFORT_BY_LEVEL,
} from "../model-providers/request-dialect";

/** Host (provider, model) identity on the pi side — two shapes, two identity spaces, translated solely here:
 *
 *  - registered (apiKey providers): host provider UUID is used directly as pi providerId (never collides with
 *    pi built-in ids); registerProvider translates host config to pi ProviderConfigInput under our full control.
 *  - builtin (subscription providers): pi identity = flow.piProviderId (openai-codex / kimi-coding ...). Credentials
 *    are short-lived (~15m) OAuth tokens refreshed per request via pi's getAuth through our
 *    CredentialStore lock; Codex also has a dedicated API (openai-codex-responses, /codex path +
 *    account-id header + encrypted reasoning replay) built into pi, so re-registering would duplicate
 *    upstream shaping. Thus built-in definitions (api/baseUrl/compat/effort/limits) are authoritative,
 *    and the host only overlays session identity headers + model custom headers, or clones a template
 *    when the built-in catalog lags behind new vendor model ids. */
export type PiModelMapping =
  | {
      kind: "registered";
      providerId: string;
      /** Upstream model id (sent in request body `model` field). */
      modelId: string;
      config: ProviderConfigInput;
      provider: Provider;
    }
  | {
      kind: "builtin";
      /** pi built-in provider id (OAUTH_FLOWS[flow].piProviderId). */
      providerId: string;
      modelId: string;
      provider: Provider;
      /** Host headers overlaid onto built-in model headers (??= semantics guaranteed by pi merge order: model.headers then options). */
      headers: Record<string, string>;
      /** Host model row: used to clone a same-provider template with this row's id/name/capabilities when absent from built-in catalog. */
      template: Pick<Model, "modelId" | "displayName" | "abilities" | "inputModalities">;
    };

export type PiMappingResult = { ok: true; mapping: PiModelMapping } | { ok: false; reason: string };

// We do not track costs (pi computes display cost from this; all 0s avoids fake numbers).
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
// Our model config has no contextWindow/maxTokens (same as Android). P5: caller passes real limits from
// models.dev (drives pi auto-compaction threshold and request max_tokens),
// falling back to conservative defaults — 128k prefers early compaction on large models over over-reporting on small ones.
const DEFAULT_CONTEXT_WINDOW = 128_000;
// Output cap fallback shares DEFAULT_OUTPUT_TOKENS with the chat engine. Note pi's
// ProviderConfigInput.models[].maxTokens is a required number, and buildBaseOptions falls back with
// `options?.maxTokens ?? model.maxTokens`, sending it on OpenAI-compatible protocols too —
// a known structural difference from the chat engine (which omits it when unset). Since it must be sent,
// it must come from a single source (avoiding regressions like 2026-09-09 GLM-5.3 1210).

/** Caller-injectable model limits. **Caps must already be final** — orchestrator obtains them via
 *  model-providers/model-limits requiredOutputCap (same function as chat engine Claude branch,
 *  already applying dirty-catalog filtering + user override + window clamping); this module maps verbatim:
 *  both engines must send the exact same number for the same config. */
export interface PiModelLimits {
  contextWindow?: number | null;
  maxTokens?: number | null;
}

/** Protocol mapping (spec §3.5). Returns null if unmappable (filtered out honestly). */
export function piApiFor(provider: Provider): KnownApi | null {
  if (provider.type === "claude") return "anthropic-messages";
  if (provider.type === "google") return "google-generative-ai";
  if (provider.type === "openai") {
    if (provider.useResponseApi) return "openai-responses";
    // pi's OpenAI client (official SDK) hardcodes /chat/completions; custom completion paths cannot be passed through.
    const path = provider.chatCompletionsPath || "/chat/completions";
    return path === "/chat/completions" ? "openai-completions" : null;
  }
  return null;
}

function piBaseUrlFor(provider: Provider, api: KnownApi): string {
  const base = provider.baseUrl.replace(/\/+$/, "");
  // Claude normalization (same in both engines): strip trailing /v1 — pi's anthropic SDK appends /v1/messages;
  // chat engine endpointFor does the same, so both engines work with or without /v1.
  // openai (SDK appends /chat/completions or /responses) and google (both bases include /v1beta)
  // share identical conventions and pass through verbatim.
  if (api === "anthropic-messages") return base.replace(/\/v1$/, "");
  return base;
}

/** Explicit pi compat overrides = pi-side translation of the unified request dialect (T4.6 -> T4.7).
 *
 *  Background: pi's detectCompat auto-detects using a Western vendor allowlist, assuming official OpenAI
 *  capabilities for unknown baseUrls (DashScope/Volcengine/SiliconFlow/relays) — sending 'developer'
 *  system role (400 on third-party endpoints) and max_completion_tokens (silently ignored).
 *  Dialect facts live in model-providers/request-dialect (shared with chat engine);
 *  this function translates them field-by-field into pi compat knobs:
 *
 *  - supportsDeveloperRole <- OPENAI_DEVELOPER_ROLE_ALLOWED (same for completions/responses).
 *  - maxTokensField <- openAiMaxTokensField(host) (completions only; responses uses
 *    max_output_tokens. Explicitly setting max_completion_tokens on official hosts ensures
 *    behavior is driven by the dialect rather than coincidental pi detection).
 *  - Thinking toggle (enable_thinking/thinking.type/thinking_mode) from dialect:
 *    declared by openAiThinkingSwitchProtocol (host facts + SiliconFlow allowlist),
 *    translated via piThinkingOverridesFor into pi's thinkingFormat/supportsReasoningEffort
 *    per host without affecting fallback hosts like OpenRouter.
 *  - Thinking effort range from dialect (Kimi K3 removed thinking and only accepts
 *    low/high/max; DeepSeek official uses the same): mapped via pi's
 *    thinkingLevelMap using EFFORT_LOW_HIGH_MAX_BY_LEVEL (same table as chat engine).
 *  - Thinking level is wired (runner passes WORKSPACE_THINKING_LEVEL; pi clamps non-thinking
 *    models to off). Sampling follows isSamplingLockedModel; historical reasoning replay is
 *    automatic in pi (symmetric replay), satisfying K3/DeepSeek requirements and matching
 *    chat engine's default includeHistoryReasoning (workspaces keep reasoning continuity for
 *    agent tool loops).
 *
 *  - claude/google protocols do not use these compat fields. */
function piCompatOverridesFor(provider: Provider, api: KnownApi) {
  if (api === "openai-responses") return { supportsDeveloperRole: OPENAI_DEVELOPER_ROLE_ALLOWED };
  if (api !== "openai-completions") return undefined;
  return {
    supportsDeveloperRole: OPENAI_DEVELOPER_ROLE_ALLOWED,
    maxTokensField: openAiMaxTokensField(hostOfProvider(provider)),
    // Chat engine never sends store (official chat completions defaults to store:false;
    // strict third-party endpoints may reject unknown fields) — suppress pi's default store:false.
    supportsStore: false,
  };
}

/** Thinking budget table for pi settings — projected from chat engine's THINKING_BUDGET_BY_LEVEL
 *  (Android-aligned). Derived so dialect changes propagate automatically. Used by Google 2.x
 *  budget channel (e.g. gemini 2.5 flash). Separate xhigh/max keys rely on vendor patch
 *  ([RIKKAHUB PATCH: budget-xhigh-max] in pi/packages/ai, matching chat engine:
 *  xhigh=16000 / max=32000); minimal uses chat engine fallback 8000.
 *
 */
export const PI_THINKING_BUDGETS: Readonly<Record<"minimal" | "low" | "medium" | "high" | "xhigh" | "max", number>> = {
  minimal: budgetTokensFor("minimal"),
  low: budgetTokensFor("low"),
  medium: budgetTokensFor("medium"),
  high: budgetTokensFor("high"),
  xhigh: budgetTokensFor("xhigh"),
  max: budgetTokensFor("max"),
};

/** Anthropic thinking dialect (mirrors chat engine claudeThinkingPayload — Android-aligned adaptive
 *  dialect: thinking:{type:"adaptive"} + output_config.effort with passthrough levels):
 *  pi defaults to legacy budget dialect (thinking:{type:"enabled"} + budget_tokens, clamping xhigh/max
 *  to high). forceAdaptiveThinking switches to effort; thinkingLevelMap registers all 6 levels
 *  so xhigh/max are not clamped; off is not null so pi sends thinking:{type:"disabled"}
 *  matching chat engine. Known display difference: pi always uses summarized display.
 *
 *
 */
function piAnthropicThinkingOverrides(): { compat: Record<string, unknown>; thinkingLevelMap: Record<string, string> } {
  return {
    compat: { forceAdaptiveThinking: true },
    thinkingLevelMap: { minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
  };
}

/** pi session thinking level (off/minimal/low/medium/high/xhigh/max; SDK clamps to model support,
 *  non-thinking models clamp to off). Sourced from assistant reasoningLevel (same as chat engine):
 *
 *  - off/none -> off: OpenAI omits effort (thinking-type vendors send disabled); Anthropic
 *    respects thinkingLevelMap.off=null (always-thinking models omit field).
 *  - 6 levels -> passthrough: OpenAI collapses via thinkingLevelMap (K3/DeepSeek) or passes through;
 *    Anthropic uses adaptive+effort; Google uses PI_THINKING_BUDGETS.
 *
 *
 *  - auto/unknown -> medium: pi has no "omit for vendor default" auto mode, so use standard coding-agent
 *    default (matches pre-wiring fixed level). */
export type PiThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
const PI_THINKING_LEVELS: readonly PiThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export function piThinkingLevelFor(reasoningLevel: string | null | undefined): PiThinkingLevel {
  const normalized = reasoningLevelNormalized(reasoningLevel);
  return (PI_THINKING_LEVELS as readonly string[]).includes(normalized) ? (normalized as PiThinkingLevel) : "medium";
}

/** pi-side translation of vendor thinking toggles — consumer of openAiThinkingSwitchProtocol (Audit 7).
 *
 *  Fixes: previously Zhipu/DeepSeek (pi allowlist zai/deepseek format) forced thinking:{type:"disabled"}
 *  when level was unwired; DashScope/Volcengine/SiliconFlow (outside pi allowlist) sent no toggle.
 *
 *  Explicit overrides ensure dialect-driven behavior rather than relying on pi auto-detection.
 *
 *
 *  Known degradations: DashScope thinking_budget tuning, K2.6 keep:"all", and InternLM thinking_mode
 *  have no pi knobs; NVIDIA detection is preserved as-is. */
function piThinkingOverridesFor(
  provider: Provider,
  model: Model,
): { compat?: Record<string, unknown>; thinkingLevelMap?: Record<string, string | null> } | undefined {
  const host = hostOfProvider(provider);
  if (host === "integrate.api.nvidia.com") return undefined;
  if (isKimiK3Model(model.modelId) && host !== "dashscope.aliyuncs.com") {
    // K3 (model-level across channels; Bailian direct is an exception using enable_thinking below):
    // pi detects supportsReasoningEffort=false for official moonshot, so re-enable it explicitly;
    // collapsing and non-disableable off (null hides off) come from the shared dialect table.
    //
    return {
      compat: { supportsReasoningEffort: true },
      thinkingLevelMap: { off: null, ...EFFORT_LOW_HIGH_MAX_BY_LEVEL },
    };
  }
  const protocol = openAiThinkingSwitchProtocol(host, model.modelId);
  if (host === "dashscope.aliyuncs.com") {
    // qwen3.8 series (2026-10 official: reasoning_effort recommended, mutually exclusive with legacy):
    // pi native openai format sends top-level effort via qwen3.8 collapse table (off->none).
    // Direct kimi-k3: qwen format sends enable_thinking toggle + effort (max/high/low);
    // off is not null (sends enable_thinking:false); no budget (unsupported).
    //
    if (isDashScopeEffortQwenModel(model.modelId)) {
      return {
        compat: { supportsReasoningEffort: true },
        thinkingLevelMap: { ...DASHSCOPE_QWEN38_EFFORT_BY_LEVEL },
      };
    }
    if (isKimiK3Model(model.modelId)) {
      return {
        compat: { thinkingFormat: "qwen", supportsReasoningEffort: true },
        thinkingLevelMap: EFFORT_LOW_HIGH_MAX_BY_LEVEL,
      };
    }
    // Qwen3~3.7/VL hybrid thinking and direct GLM: enable_thinking + thinking_budget.
    return { compat: { thinkingFormat: "qwen", supportsReasoningEffort: false, thinkingTokenBudgetField: "thinking_budget" } };
  }
  if (protocol === "enable-thinking-flag") {
    // SiliconFlow allowlist: qwen format sends enable_thinking + thinking_budget
    // (same two fields as chat engine; budget from PI_THINKING_BUDGETS, clamped by pi).
    //
    const budgetField = { thinkingTokenBudgetField: "thinking_budget" };
    if (host === "api.siliconflow.cn" && isSiliconFlowEffortModel(model.modelId)) {
      // Hosted V4 / GLM-5.2 also sends reasoning_effort (passthrough; xhigh/max registered
      // for session clamp), matching chat engine.
      return {
        compat: { thinkingFormat: "qwen", supportsReasoningEffort: true, ...budgetField },
        thinkingLevelMap: { xhigh: "xhigh", max: "max" },
      };
    }
    return { compat: { thinkingFormat: "qwen", supportsReasoningEffort: false, ...budgetField } };
  }
  if (protocol === "thinking-type-object") {
    if (host === "api.deepseek.com") {
      // DeepSeek official: pi native deepseek format (thinking:{type}+reasoning_effort),
      // effort via v4 collapse table (2026-09: xhigh->high; off sends thinking:{type:"disabled"}).
      //
      return { compat: { thinkingFormat: "deepseek" }, thinkingLevelMap: { ...DEEPSEEK_EFFORT_BY_LEVEL } };
    }
    if (host === "open.bigmodel.cn") {
      if (isZhipuEffortModel(model.modelId)) {
        // GLM-5.2+: zai format sends thinking:{type,clear_thinking}+reasoning_effort
        // (re-enables effort). 5.3 uses narrow table (max/high/low) and is always-thinking (off=null);
        // 5.2 passes effort through verbatim (7 levels) and allows off->disabled.
        //
        if (isZhipuGlm53Model(model.modelId)) {
          return {
            compat: { thinkingFormat: "zai", supportsReasoningEffort: true },
            thinkingLevelMap: { off: null, ...ZHIPU_GLM53_EFFORT_BY_LEVEL },
          };
        }
        return {
          compat: { thinkingFormat: "zai", supportsReasoningEffort: true },
          thinkingLevelMap: { xhigh: "xhigh", max: "max" },
        };
      }
      if (isZhipuForcedThinkingModel(model.modelId)) {
        // GLM-4.7/4.5V: always-thinking (400 on disabled) without effort — hide off only.
        return { compat: { thinkingFormat: "zai" }, thinkingLevelMap: { off: null } };
      }
      // Other Zhipu models (GLM-4.6/5/5.1 etc.): pi native zai format (effort off).
      return { compat: { thinkingFormat: "zai" } };
    }
    if (host === "ark.cn-beijing.volces.com" && isArkSeed2Model(model.modelId)) {
      // Doubao Seed 2.x: deepseek format supports thinking:{type}+reasoning_effort,
      // mapped via seed2 table (minimal->low, off->disabled).
      //
      return {
        compat: { thinkingFormat: "deepseek", supportsReasoningEffort: true },
        thinkingLevelMap: { ...ARK_SEED2_EFFORT_BY_LEVEL },
      };
    }
    // Older Volcengine (pre-Seed 2) / Moonshot K2.5/K2.6: deepseek format sends thinking:{type}
    // without reasoning_effort. Known diff: chat engine sends keep:"all" for K2.6 (#1586),
    // which pi deepseek format lacks (server strips history thinking by default, no error).
    //
    //
    return { compat: { thinkingFormat: "deepseek", supportsReasoningEffort: false } };
  }
  if (protocol === "thinking-mode-flag" || protocol === "suppress") {
    // InternLM (no thinking_mode knob) / non-allowlisted SiliconFlow (400 on enable_thinking) /
    // K2.7-code (always thinking): suppress all thinking fields, use model default.
    return { compat: { supportsReasoningEffort: false } };
  }
  // reasoning-effort protocol (official/Hunyuan/Step/unknown relays): register xhigh/max
  // explicitly so getSupportedThinkingLevels does not clamp them to high, and map off->none
  // (GPT-5.1+ accepts none, matching chat engine).
  //
  // (the other four levels pass through natively; off maps to none).
  //
  //
  //
  return { thinkingLevelMap: { off: "none", xhigh: "xhigh", max: "max" } };
}

/** User-facing reason when unmappable (shared by model picker filter and error messages).
 *  sessionId: session identity header (§7.4; X-Session-ID + opencode special case) carried into
 *  every pi turn — passed by main & compaction sessions; omitted in tests. */
export function mapProviderModelToPi(provider: Provider, model: Model, limits?: PiModelLimits, sessionId?: string): PiMappingResult {
  if (!model.modelId) return { ok: false, reason: "Model is missing modelId and cannot be mapped to pi engine" };

  // Subscription providers: map to pi built-in provider id and defer to built-in definition.
  // Host baseUrl/protocol are ignored on this path; signed-out providers fail later in pi getAuth.
  //
  if (isOAuthProvider(provider)) {
    const flow = oauthFlowFor(provider);
    if (!flow) return { ok: false, reason: `Subscription provider ${provider.name} has no registered OAuth flow for pi engine` };
    const headers: Record<string, string> = {};
    applyModelRequestHeaders(headers, provider, model, sessionId);
    return {
      ok: true,
      mapping: {
        kind: "builtin",
        providerId: flow.piProviderId,
        modelId: model.modelId,
        provider,
        headers,
        template: {
          modelId: model.modelId,
          displayName: model.displayName,
          abilities: model.abilities,
          inputModalities: model.inputModalities,
        },
      },
    };
  }

  const api = piApiFor(provider);
  if (!api) {
    return {
      ok: false,
      reason:
        provider.type === "openai"
          ? `Custom completions path ${provider.chatCompletionsPath} cannot be mapped to pi engine (OpenAI client hardcodes /chat/completions)`
          : `Provider type ${provider.type} cannot be mapped to pi engine`,
    };
  }

  // Reuse chat engine header semantics (model custom headers + host special cases + session identity).
  const headers: Record<string, string> = {};
  applyModelRequestHeaders(headers, provider, model, sessionId);
  const compatOverrides = piCompatOverridesFor(provider, api);
  // Dispatch thinking overrides by protocol: openai-completions uses vendor dialect matrix;
  // anthropic-messages mirrors chat engine adaptive dialect; google/responses register xhigh/max + off:none.
  //
  //
  //
  //
  //
  const thinkingOverrides =
    api === "openai-completions"
      ? piThinkingOverridesFor(provider, model)
      : api === "anthropic-messages"
        ? piAnthropicThinkingOverrides()
        : { thinkingLevelMap: { off: "none", xhigh: "xhigh", max: "max" } };

  const contextWindow =
    typeof limits?.contextWindow === "number" && limits.contextWindow > 0
      ? limits.contextWindow
      : DEFAULT_CONTEXT_WINDOW;
  // Output cap injected by caller via limits (orchestrator uses requiredOutputCap);
  // no second clamping here so both engines emit the exact same value.
  //
  //
  const maxTokens =
    typeof limits?.maxTokens === "number" && limits.maxTokens > 0 ? limits.maxTokens : DEFAULT_OUTPUT_TOKENS;

  const config: ProviderConfigInput = {
    name: provider.name,
    baseUrl: piBaseUrlFor(provider, api),
    // pi requires an auth key (composeModelProvider throws without one); local keyless endpoints
    // (e.g. ollama) use a placeholder, matching chat engine's empty Bearer.
    apiKey: provider.apiKey || "unused",
    api,
    ...(Object.keys(headers).length ? { headers } : {}),
    models: [
      {
        id: model.modelId,
        name: model.displayName || model.modelId,
        reasoning: model.abilities.includes("REASONING"),
        input: model.inputModalities.includes("IMAGE") ? ["text", "image"] : ["text"],
        cost: ZERO_COST,
        contextWindow,
        maxTokens,
        // Vendor thinking toggle + effort collapse (single-source dialect; see piThinkingOverridesFor).
        ...(thinkingOverrides?.thinkingLevelMap ? { thinkingLevelMap: thinkingOverrides.thinkingLevelMap } : {}),
        // Align request dialect with chat engine (see piCompatOverridesFor / piThinkingOverridesFor).
        ...(compatOverrides || thinkingOverrides?.compat
          ? { compat: { ...compatOverrides, ...thinkingOverrides?.compat } }
          : {}),
      },
    ],
  };
  return { ok: true, mapping: { kind: "registered", providerId: provider.id, modelId: model.modelId, config, provider } };
}

/** Subscription providers: fetch model from pi built-in catalog and overlay host headers. If absent
 *  (new vendor model), clone any built-in model from the same provider as template and override id/name/caps.
 *
 */
function resolveBuiltinPiModel(
  runtime: ModelRuntime,
  mapping: Extract<PiModelMapping, { kind: "builtin" }>,
): PiModel<Api> {
  const exact = runtime.getModel(mapping.providerId, mapping.modelId);
  const template = exact ?? runtime.getModels(mapping.providerId)[0];
  if (!template) {
    throw new Error(`pi built-in catalog does not contain subscription provider ${mapping.providerId} (check pi vendor snapshot)`);
  }
  const base: PiModel<Api> = exact
    ? template
    : {
        ...template,
        id: mapping.template.modelId,
        name: mapping.template.displayName || mapping.template.modelId,
        reasoning: mapping.template.abilities.includes("REASONING"),
        input: mapping.template.inputModalities.includes("IMAGE") ? ["text", "image"] : ["text"],
      };
  if (Object.keys(mapping.headers).length === 0) return base;
  return { ...base, headers: { ...base.headers, ...mapping.headers } };
}

/** Build a zero-disk pi model runtime for a workspace session.
 *  - registered: in-memory single provider/model via registerProvider (host UUID as providerId).
 *  - builtin: use pi built-in provider directly with createPiCredentialStore() backed by host state. */
export async function createPiModelRuntime(
  mapping: PiModelMapping,
): Promise<{ runtime: ModelRuntime; model: PiModel<Api> }> {
  const runtime = await ModelRuntime.create({
    // Key is injected via ProviderConfigInput; use in-memory credential store (file backend eagerly creates
    // empty auth.json, violating zero-disk). modelsPath: null similarly uses in-memory store.
    // Exception: subscription providers read/refresh OAuth credentials from host state.
    credentials: createPiCredentialStore() as unknown as AuthStorage,
    modelsPath: null,
  });
  if (mapping.kind === "builtin") {
    return { runtime, model: resolveBuiltinPiModel(runtime, mapping) };
  }
  runtime.registerProvider(mapping.providerId, mapping.config);
  const model = runtime.getModel(mapping.providerId, mapping.modelId);
  if (!model) {
    throw new Error(`pi runtime did not return registered model ${mapping.providerId}/${mapping.modelId}`);
  }
  return { runtime, model };
}
