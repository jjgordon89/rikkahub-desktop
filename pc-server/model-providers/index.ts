// pc-server/model-providers/index.ts — Provider/Model configuration and metadata
// Discipline: owns Provider/Model defaults, capability inference, ordering, and migration constants; does not write state.json directly.

import type { Assistant, JsonValue, Model, Provider } from "../foundation/types";
import { id, isRecord, mergeObjects, uniqueStrings } from "../foundation/utils";
import { hostOfProvider } from "../inference-engine/message-builder";
import { state } from "../persistence/json-store";
import { OAUTH_FLOWS } from "./auth/flows";
import { isKimiK3Model, isKimiReasoningModel } from "./request-dialect";

export const DEFAULT_AUTO_MODEL_ID = "b7055fb4-39f9-4042-a88a-0d80ed76cf08";

export function inferModelAbilities(modelId: string): string[] {
  const name = modelId.toLowerCase();
  const abilities: string[] = [];
  if (/(^|[/:_-])(gpt-[4-6]|o[134]|claude|gemini|deepseek|qwen|qwq|qvq|glm|kimi|moonshot|doubao|hunyuan|hy[3-9]|grok|llama|mistral|mixtral|command|sonar|perplexity|mimo|minimax|longcat|step|muse)/i.test(modelId) || isKimiK3Model(modelId)) {
    abilities.push("TOOL");
  }
  // Reasoning detection mirrors Android's ModelRegistry. Note that Claude family names like
  // `claude-opus-4-6` don't contain literal "claude-4" as a substring (there's `opus` between),
  // so we match either the legacy `claude-3.7 / claude-4` patterns OR any modern variant of
  // claude-{opus,sonnet,haiku}-X to catch all Anthropic models 3.5+ which all support thinking.
  // Kimi generation uses dialect predicate (K2.5+ supports reasoning); existing models self-heal via enrichModel.
  // gemini-4: pre-registered to align with Android ModelRegistry.GEMINI_4.
  if (
    /(gpt-[56]|^o[134]|[/:_-]o[134]|reason|reasoning|thinking|deepseek-r1|deepseek-reasoner|deepseek-v4|deepseek.*v4|deepseek-flash|qwq|qvq|qwen3|glm-[45]|glm-z1|hunyuan-a13b|[/:_-]hy[3-9]|^hy[3-9]|mimo-v2|mimo-v3|minimax[-/_]?m[-._]?3|longcat|step[-._]?3|muse|claude-3[.-]7|claude-4|claude-(opus|sonnet|haiku)-(3[.-]7|[4-9]|\d{2,})|gemini-2[.-]5|gemini-[34]|grok-4)/i.test(
      name,
    ) ||
    isKimiReasoningModel(name)
  ) {
    abilities.push("REASONING");
  }
  return uniqueStrings(abilities);
}

export function inferModelTools(_modelId: string): JsonValue[] {
  // Previously this auto-tagged many models (gemini-2/sonar/perplexity/grok/glm-4.5/etc.)
  // with the built-in search tool, so the chat input's "model built-in search" toggle
  // started ON by default for fresh users. That violated the principle of "no surprise
  // network calls" — users could send a message and unwittingly trigger search billing /
  // upstream rate limits. Built-in search must be opt-in, configured per-model in the
  // model edit dialog -> Built-in Tools tab. Returning empty here means new fetched models
  // arrive with no tools and the toggle defaults OFF.
  return [];
}

export function inferInputModalities(modelId: string, raw?: any): string[] {
  const declared = [
    ...(Array.isArray(raw?.input_modalities) ? raw.input_modalities : []),
    ...(Array.isArray(raw?.inputModalities) ? raw.inputModalities : []),
  ].map((item) => String(item).toUpperCase());
  if (declared.length) return uniqueStrings(declared);
  // Vision (image input) registry, aligned with Android ModelRegistry visionInput():
  //   deepseek-flash/v4.1, step-3, minimax-m3, mimo-v2.5/v3, longcat-2.0, qwen3.7/3.8 (non-Max),
  //   gpt-5/gpt-6, glm-4v/5.3-flash. Text-only (excluded): hy3/hy4, qwen3.7/3.8-max, glm-5.2/5.3.
  //   Claude: include claude-(opus|sonnet|haiku)-\d modern variants for 5.x+.
  return /(vision|visual|vl|omni|gpt-4o|gpt-4\.1|gpt-5|gpt-6|gemini|claude-3|claude-4|claude-(opus|sonnet|haiku)-\d|qwen.*vl|qwen3[.-]?[78](?!.*max)|glm-4v|glm-5[.-]3[.-]?flash|deepseek.*(flash|v[-._]?4)|step[-._]?3|minimax[-._/]?m[-._]?3|longcat|mimo[-_./:]?v?2[-_./:]?5|mimo[-_./:]?v?2[-_./:]?omni|mimo[-_./:]?v?3|muse|grok-vision|llava|pixtral)/i.test(modelId) || isKimiK3Model(modelId)
    ? ["TEXT", "IMAGE"]
    : ["TEXT"];
}

export function inferOutputModalities(modelId: string, raw?: any): string[] {
  const declared = [
    ...(Array.isArray(raw?.output_modalities) ? raw.output_modalities : []),
    ...(Array.isArray(raw?.outputModalities) ? raw.outputModalities : []),
    ...(Array.isArray(raw?.modalities) ? raw.modalities : []),
  ].map((item) => String(item).toUpperCase());
  if (declared.length) return uniqueStrings(declared);
  return /(dall-e|gpt-image|image|imagen|flux|stable-diffusion|sd3|midjourney|recraft)/i.test(modelId)
    ? ["TEXT", "IMAGE"]
    : ["TEXT"];
}

export function enrichModel(input: Model, raw?: any): Model {
  const abilities = uniqueStrings([...(input.abilities ?? []), ...inferModelAbilities(input.modelId)]);
  const inputModalities = uniqueStrings([...(input.inputModalities ?? []), ...inferInputModalities(input.modelId, raw)]);
  const outputModalities = uniqueStrings([...(input.outputModalities ?? []), ...inferOutputModalities(input.modelId, raw)]);
  const tools = (input.tools?.length ? input.tools : inferModelTools(input.modelId)) as JsonValue[];
  return {
    ...input,
    abilities,
    inputModalities: inputModalities.length ? inputModalities : ["TEXT"],
    outputModalities: outputModalities.length ? outputModalities : ["TEXT"],
    tools,
  };
}

export function model(modelId: string, displayName = modelId): Model {
  return enrichModel({
    id: id(),
    modelId,
    displayName,
    type: "CHAT",
    inputModalities: ["TEXT"],
    outputModalities: ["TEXT"],
    abilities: [],
    tools: [],
  });
}

export function provider(input: Partial<Provider> & Pick<Provider, "id" | "name" | "baseUrl">): Provider {
  return {
    type: "openai",
    enabled: false,
    builtIn: true,
    shortDescription: "",
    description: "",
    apiKey: "",
    chatCompletionsPath: "/chat/completions",
    useResponseApi: false,
    // Align with Android ProviderSetting.OpenAI.includeHistoryReasoning default (commit e63d017)
    includeHistoryReasoning: true,
    promptCaching: false,
    promptCacheTtl: "5m",
    promptCacheKey: false,
    // Only the sunset built-in RikkaHub provider defaulted to testPassed; kept for legacy user states that still have a key configured.
    testPassed: input.id === "a8d2d463-e8c0-41f2-b89e-f5eb8e716cce",
    models: [],
    balanceOption: { enabled: false, apiPath: "/credits", resultPath: "data.total_usage" },
    ...input,
  };
}

// Sunset preset providers removed from defaults. On normalize, prune only entries without an apiKey
// so configured user credentials are never silently deleted.
export const DEFAULT_CODEX_PROVIDER_ID = "7ce7e322-b995-4b0c-9d48-42e08dcfcdda";
export const DEFAULT_GEMINI_OAUTH_PROVIDER_ID = "2b6c1f84-73ad-4e35-b0c7-1a9e4d5f8c21";

export const SUNSET_PROVIDER_IDS = new Set<string>();

// Fixed IDs for 1.1.1 provider migration (rename / backfill models by ID).
export const TENCENT_PROVIDER_ID = "ef5d149b-8e34-404b-818c-6ec242e5c3c5";
export const NA_API_PROVIDER_ID = "e7a2b5c3-8f4d-4e6a-9b1c-3d5f7e8a2c04";
// Preset models for NaAPI; only backfilled when models is empty so user customizations are preserved.
export const NA_API_PRESET_MODELS = [
  "claude-opus-4-6",
  "gpt-5.5",
  "deepseek-ai/DeepSeek-V4-Flash",
  "deepseek-ai/DeepSeek-V4-Pro",
];

// -- Subscription provider presets (OAuth) --
// Fixed UUIDs must never change once released. Source of truth is OAUTH_FLOWS[*].presetProviderId in auth/flows.ts.
export const OAUTH_PROVIDER_IDS: Record<string, string> = Object.fromEntries(
  Object.values(OAUTH_FLOWS).map((flow) => [flow.id, flow.presetProviderId]),
);

// Anchor map for placing OAuth subscription providers next to their sibling API provider.
// Skipped if the anchor was deleted/tombstoned. Copilot anchors after Vercel.
export const OAUTH_PROVIDER_ANCHOR_AFTER: Record<string, string> = {
  "7ce7e322-b995-4b0c-9d48-42e08dcfcdda": "1eeea727-9ee5-4cae-93e6-6fb01a4d051e", // Codex → OpenAI
  [OAUTH_PROVIDER_IDS["openai-codex"]]: "7ce7e322-b995-4b0c-9d48-42e08dcfcdda", // ChatGPT → Codex
  [OAUTH_PROVIDER_IDS["kimi-coding"]]: "d6c4d8c6-3f62-4ca9-a6f3-7ade6b15ecc3", // -> Moonshot
  [OAUTH_PROVIDER_IDS["xai"]]: "ff3cde7e-0f65-43d7-8fb2-6475c99f5990", // → xAI(P2)
  [OAUTH_PROVIDER_IDS["anthropic"]]: "b2c7e1a4-9f3d-4a6e-8c1b-5d7f9e2a3b14", // → Anthropic(P3)
  [OAUTH_PROVIDER_IDS["github-copilot"]]: "386e0f29-8228-4512-affe-8fd8add82d88", // → Vercel(P2)
  "google-gemini-oauth": "6ab18148-c138-4394-a46f-1cd8c8ceaa6d", // → Gemini
  "2b6c1f84-73ad-4e35-b0c7-1a9e4d5f8c21": "6ab18148-c138-4394-a46f-1cd8c8ceaa6d", // → Gemini
};

// Desired preset provider order by ID. Built-in providers are ordered accordingly while user-added
// custom providers remain after built-in providers in their relative order. Idempotent.
const BUILTIN_PROVIDER_ORDER: readonly string[] = [
  "a8d2d463-e8c0-41f2-b89e-f5eb8e716cce", // RikkaHub
  "1eeea727-9ee5-4cae-93e6-6fb01a4d051e", // OpenAI
  "7ce7e322-b995-4b0c-9d48-42e08dcfcdda", // Codex
  "b2c7e1a4-9f3d-4a6e-8c1b-5d7f9e2a3b14", // Anthropic
  "6ab18148-c138-4394-a46f-1cd8c8ceaa6d", // Gemini
  "google-gemini-oauth", // Gemini (OAuth)
  "ff3cde7e-0f65-43d7-8fb2-6475c99f5990", // xAI
  "e7a2b5c3-8f4d-4e6a-9b1c-3d5f7e8a2c04", // NaAPI
  "f099ad5b-ef03-446d-8e78-7e36787f780b", // DeepSeek
  "3bc40dc1-b11a-46fa-863b-6306971223be", // Zhipu
  "d6c4d8c6-3f62-4ca9-a6f3-7ade6b15ecc3", // Moonshot
  "f76cae46-069a-4334-ab8e-224e4979e58c", // Alibaba DashScope
  "3dfd6f9b-f9d9-417f-80c1-ff8d77184191", // Volcengine
  "ef5d149b-8e34-404b-818c-6ec242e5c3c5", // Tencent Hunyuan
  // Presets aligned with mobile app additions.
  "b4deabea-20fb-4101-a74c-65679c7e4754", // MiniMax
  "a2bafe83-eaf8-47bf-a8c7-3dd82d89f637", // MIMO
  "f4f8870e-82d3-495b-9b64-d58e508b3b2c", // StepFun
  "d5734028-d39b-4d41-9841-fd648d65440e", // OpenRouter
  "386e0f29-8228-4512-affe-8fd8add82d88", // Vercel
  "1b1395ed-b702-4aeb-8bc1-b681c4456953", // AiHubMix
  "2a05506f-3a59-450a-a493-33a82bc85a81", // APIMart
  "56a94d29-c88b-41c5-8e09-38a7612d6cf8", // SiliconFlow
  "da020a90-f7b3-4c29-b90e-c511a0630630", // TokenPony
  "da93779f-3956-48cc-82ef-67bb482eaaf7", // 302.AI
  "aecf04fd-cb5c-4582-aed2-e8bf393923fd", // SuiXiang AI Gateway
  "afbc54ad-807e-4455-9594-7d7a546356ad", // MaruCode
  "b55716c7-e465-4666-a788-4243aab13fb3", // MiniMax (Global)
  "53027b08-1b58-43d5-90ed-29173203e3d8", // AckAI
  "4da09554-8844-4cc8-a4a9-fe1b2515e91b", // UnifyLLM
];

export function builtinProviderRank(providerItem: Provider): number {
  const idx = BUILTIN_PROVIDER_ORDER.indexOf(providerItem.id);
  return idx === -1 ? Number.MAX_SAFE_INTEGER : idx;
}

// Place each anchored OAuth subscription provider immediately after its anchor provider.
// Idempotent, does not depend on appliedMigrations, and leaves providers in place if anchor is missing.
export function placeOAuthProvidersAfterAnchors(providers: Provider[]): Provider[] {
  const list = [...providers];
  // Process in anchor list order so multiple moves preserve relative positions.
  const entries = Object.entries(OAUTH_PROVIDER_ANCHOR_AFTER)
    .map(([oauthId, anchorId]) => ({ oauthId, anchorId, anchorIdx: list.findIndex((p) => p.id === anchorId) }))
    .filter((entry) => entry.anchorIdx !== -1)
    .sort((a, b) => a.anchorIdx - b.anchorIdx);
  for (const { oauthId, anchorId } of entries) {
    const oauthIdx = list.findIndex((p) => p.id === oauthId);
    if (oauthIdx === -1) continue; // not present (tombstoned/deleted)
    const anchorIdx = list.findIndex((p) => p.id === anchorId);
    if (anchorIdx === -1) continue; // defensive guard
    if (oauthIdx === anchorIdx + 1) continue; // already adjacent
    const [moved] = list.splice(oauthIdx, 1);
    // If oauth preceded anchor, removing it shifts anchorIdx down by 1.
    const newAnchorIdx = list.findIndex((p) => p.id === anchorId);
    list.splice(newAnchorIdx + 1, 0, moved);
  }
  return list;
}

export function defaultProviders(): Provider[] {
  return [
    provider({
      id: "a8d2d463-e8c0-41f2-b89e-f5eb8e716cce",
      name: "RikkaHub",
      baseUrl: "https://api.rikka-ai.com/v1",
      shortDescription: "Official RikkaHub aggregated API",
      description: "Official RikkaHub aggregated API with high concurrency and reliability",

    }),
    provider({
      id: "1eeea727-9ee5-4cae-93e6-6fb01a4d051e",
      name: "OpenAI",
      baseUrl: "https://api.openai.com/v1",
      shortDescription: "Official OpenAI API",


    }),
    provider({
      id: "7ce7e322-b995-4b0c-9d48-42e08dcfcdda",
      name: "Codex",
      baseUrl: "https://chatgpt.com/backend-api/codex",
      shortDescription: "OpenAI Codex endpoint (multi-account rotation & quota lookup)",
      authMode: "oauth",
      useResponseApi: true,

    }),
    // Subscription provider (authMode: "oauth"), placed next to its sibling API preset.
    // Starts disabled with empty apiKey; credentials are stored in oauth after login.
    provider({
      id: OAUTH_PROVIDER_IDS["openai-codex"],
      name: "ChatGPT",
      baseUrl: "https://chatgpt.com/backend-api/codex",
      shortDescription: "Sign in with ChatGPT Plus/Pro subscription, no API key required",
      authMode: "oauth",
      useResponseApi: true,
    }),
    provider({
      id: "b2c7e1a4-9f3d-4a6e-8c1b-5d7f9e2a3b14",
      type: "claude",
      name: "Anthropic",
      baseUrl: "https://api.anthropic.com/v1",
      shortDescription: "Native Anthropic Claude API",
      // Aligned with current generation; existing user models are preserved by mergeById.

    }),
    // Claude subscription provider (workspace-only: chatCapable: false; gated in resolve and excluded from chat model picker).
    provider({
      id: OAUTH_PROVIDER_IDS["anthropic"],
      type: "claude",
      name: "Claude",
      baseUrl: "https://api.anthropic.com/v1",
      shortDescription: "Sign in with Claude Pro/Max subscription (workspace only)",
      authMode: "oauth",
    }),
    provider({
      id: "6ab18148-c138-4394-a46f-1cd8c8ceaa6d",
      type: "google",
      name: "Gemini",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      enabled: true,
      shortDescription: "Official Google Gemini API",

    }),
    provider({
      id: "google-gemini-oauth",
      type: "google",
      name: "Gemini (OAuth)",
      baseUrl: "https://cloudaicompanion.googleapis.com",
      enabled: false,
      shortDescription: "Sign in with Google OAuth (multi-account rotation & quota lookup)",
      authMode: "oauth",
    }),
    provider({ id: "ff3cde7e-0f65-43d7-8fb2-6475c99f5990", name: "xAI", baseUrl: "https://api.x.ai/v1", useResponseApi: true }),
    // Grok subscription provider (api.x.ai/v1 responses, scope includes api:access).
    provider({
      id: OAUTH_PROVIDER_IDS["xai"],
      name: "Grok",
      baseUrl: "https://api.x.ai/v1",
      shortDescription: "Sign in with SuperGrok / X Premium subscription, no API key required",
      authMode: "oauth",
      useResponseApi: true,
    }),
    provider({
      id: "e7a2b5c3-8f4d-4e6a-9b1c-3d5f7e8a2c04",
      name: "钠API",
      baseUrl: "https://naapi.cc/v1",
      shortDescription: "NaAPI provides 100+ top global models including ChatGPT, Claude, and Gemini",
      description: "NaAPI provides 100+ top global models including ChatGPT, Claude, and Gemini, focusing on competitive pricing and superior stability.",
      balanceOption: { enabled: true, apiPath: "/credits", resultPath: "data.total_credits" },
    }),
    provider({
      id: "f099ad5b-ef03-446d-8e78-7e36787f780b",
      name: "DeepSeek",
      baseUrl: "https://api.deepseek.com/v1",
      shortDescription: "Official DeepSeek API",
      balanceOption: { enabled: true, apiPath: "/user/balance", resultPath: "balance_infos[0].total_balance" },
    }),
    provider({ id: "3bc40dc1-b11a-46fa-863b-6306971223be", name: "智谱", baseUrl: "https://open.bigmodel.cn/api/paas/v4" }),
    provider({
      id: "d6c4d8c6-3f62-4ca9-a6f3-7ade6b15ecc3",
      name: "月之暗面",
      baseUrl: "https://api.moonshot.cn/v1",
      balanceOption: { enabled: true, apiPath: "/users/me/balance", resultPath: "data.available_balance" },
    }),
    // Kimi Code subscription provider (adjacent to Moonshot).
    provider({
      id: OAUTH_PROVIDER_IDS["kimi-coding"],
      type: "claude",
      name: "Kimi Code",
      baseUrl: "https://api.kimi.com/coding",
      shortDescription: "Sign in with Kimi subscription, no API key required",
      authMode: "oauth",
    }),
    provider({ id: "f76cae46-069a-4334-ab8e-224e4979e58c", name: "阿里云百炼", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1" }),
    provider({ id: "3dfd6f9b-f9d9-417f-80c1-ff8d77184191", name: "火山引擎", baseUrl: "https://ark.cn-beijing.volces.com/api/v3" }),
    // Aligned with APP 2.5.5: new installs point Hunyuan API to Tencent TokenHub; existing user URLs are not migrated.
    provider({ id: "ef5d149b-8e34-404b-818c-6ec242e5c3c5", name: "腾讯混元", baseUrl: "https://tokenhub.tencentmaas.com/v1" }),
    // Built-in providers aligned with mobile app UUIDs; models are fetched via /models after configuring an API key.
    provider({
      id: "b4deabea-20fb-4101-a74c-65679c7e4754",
      type: "claude",
      name: "MiniMax",
      baseUrl: "https://api.minimaxi.com/anthropic/v1",
      shortDescription: "Official MiniMax Anthropic-compatible endpoint",
    }),
    provider({
      id: "a2bafe83-eaf8-47bf-a8c7-3dd82d89f637",
      name: "MIMO",
      baseUrl: "https://api.xiaomimimo.com/v1",
      shortDescription: "Official Xiaomi MiMo OpenAI-compatible API",
    }),
    provider({ id: "f4f8870e-82d3-495b-9b64-d58e508b3b2c", name: "阶跃星辰", baseUrl: "https://api.stepfun.com/v1" }),
    provider({
      id: "d5734028-d39b-4d41-9841-fd648d65440e",
      name: "OpenRouter",
      baseUrl: "https://openrouter.ai/api/v1",
      shortDescription: "OpenRouter API gateway",
      balanceOption: { enabled: true, apiPath: "/credits", resultPath: "data.total_credits - data.total_usage" },
    }),
    provider({
      id: "386e0f29-8228-4512-affe-8fd8add82d88",
      name: "Vercel",
      baseUrl: "https://ai-gateway.vercel.sh/v1",
      shortDescription: "Vercel AI Gateway",
      balanceOption: { enabled: true, apiPath: "/credits", resultPath: "balance" },
    }),
    // GitHub Copilot subscription (anchored after Vercel); per-account baseUrl is derived from access token proxy-ep after login.
    provider({
      id: OAUTH_PROVIDER_IDS["github-copilot"],
      name: "Copilot",
      shortDescription: "Sign in with GitHub Copilot subscription, no API key required",
      baseUrl: "https://api.individual.githubcopilot.com",

      authMode: "oauth",
    }),
    provider({
      id: "1b1395ed-b702-4aeb-8bc1-b681c4456953",
      name: "AiHubMix",
      baseUrl: "https://aihubmix.com/v1",
      shortDescription: "Supports 200+ models including GPT, Claude, and Gemini",
      description: "High-concurrency, reliable API for OpenAI, Claude, Google Gemini, and more\nWebsite: https://aihubmix.com",
    }),
    provider({
      id: "2a05506f-3a59-450a-a493-33a82bc85a81",
      name: "APIMart",
      baseUrl: "https://api.apimart.ai/v1",
      shortDescription: "AI image/video generation, GPT-Image-2 from $0.006/image",
      description: "APIMart is a low-cost AI image/video generation API platform with unified async APIs and pay-as-you-go pricing.",
    }),
    provider({
      id: "56a94d29-c88b-41c5-8e09-38a7612d6cf8",
      name: "硅基流动",
      baseUrl: "https://api.siliconflow.cn/v1",
      shortDescription: "SiliconCloud LLM cloud service",
    }),
    provider({
      id: "da020a90-f7b3-4c29-b90e-c511a0630630",
      name: "小马算力",
      baseUrl: "https://api.tokenpony.cn/v1",
      shortDescription: "Unified API gateway for Chinese LLM models",
      description: "TokenPony provides a unified API gateway for Chinese LLM models\nWebsite: https://www.tokenpony.cn/79clb",
    }),
    provider({
      id: "da93779f-3956-48cc-82ef-67bb482eaaf7",
      name: "302.AI",
      baseUrl: "https://api.302.ai/v1",
      shortDescription: "Enterprise AI aggregation platform",
      description: "Enterprise AI services, Website: https://302.ai/",
    }),
    provider({
      id: "aecf04fd-cb5c-4582-aed2-e8bf393923fd",
      name: "随想AI网关",
      baseUrl: "https://sui-xiang.com/v1",
      shortDescription: "Relay service for Claude, Codex, Gemini, and more (1:1 top-up)",
      description: "Reliable API relay service for Claude, Codex, Gemini, and more with 1:1 pay-as-you-go pricing and multi-route failover.\nWebsite: https://sui-xiang.com",
    }),
    provider({
      id: "afbc54ad-807e-4455-9594-7d7a546356ad",
      name: "MaruCode",
      baseUrl: "https://api.muteki.site/v1",
      useResponseApi: true,
      shortDescription: "Self-hosted pool for Codex, Claude Code, GPT Image, and more",
      description: "MaruCode API with self-hosted pools for Codex, Claude Code, GPT Image, and WebSocket support with transparent pricing.",
    }),
    provider({
      id: "b55716c7-e465-4666-a788-4243aab13fb3",
      type: "claude",
      name: "MiniMax (Global)",
      baseUrl: "https://api.minimax.io/anthropic/v1",
      shortDescription: "MiniMax International Anthropic-compatible endpoint",
      promptCaching: false,
    }),
    provider({
      id: "53027b08-1b58-43d5-90ed-29173203e3d8",
      name: "AckAI",
      baseUrl: "https://ackai.fun/v1",
      shortDescription: "Direct access at 50% of official pricing",
      description: "Access major AI models directly at 50% of official pricing.\nWebsite: https://ackai.fun",
    }),
    provider({
      id: "4da09554-8844-4cc8-a4a9-fe1b2515e91b",
      name: "UnifyLLM",
      baseUrl: "https://apicn.unifyllm.top/v1",
      shortDescription: "One-stop LLM API relay platform",
      description: "One-stop LLM API relay platform\nWebsite: https://www.unifyllm.com/",
    }),
  ];
}
/*

      authMode: "oauth",
    }),
  ];
}

*/
export function findModel(modelId: string | null | undefined) {
  const wanted = modelId || state.settings.chatModelId;
  for (const provider of state.settings.providers) {
    const modelItem = provider.models.find((item) => item.id === wanted || item.modelId === wanted);
    if (modelItem) {
      // Per-model provider override: if this model carries a `providerOverwrite` object,
      // it replaces the parent provider entirely for outbound requests (baseUrl, apiKey,
      // type, etc.). Mirrors Android's `Model.findProvider()` (PreferencesStore.kt:648):
      //   if (providerOverwrite != null) return providerOverwrite.copyProvider(models=[])
      // We spread the override on top of the parent so any fields the override omits
      // (like `enabled`, `id`, `testPassed`) fall through to the parent — these are
      // bookkeeping fields the override doesn't need to redefine. `models: []` is also
      // forced because the override carries its own (irrelevant) model list in Android;
      // we use the parent's `modelItem` regardless.
      const overwrite = modelItem.providerOverwrite;
      if (overwrite && typeof overwrite === "object" && overwrite.type) {
        const effectiveProvider = { ...provider, ...overwrite, id: provider.id, models: [] } as Provider;
        return { provider: effectiveProvider, model: modelItem };
      }
      return { provider, model: modelItem };
    }
  }
  return { provider: state.settings.providers.find((item) => item.enabled) ?? state.settings.providers[0], model: model("auto", "Auto") };
}

// Store full request/response bodies in logs by default; optional limit is only for hard-truncated summaries.
export function jsonBody(value: unknown, limit?: number): string {
  const text = JSON.stringify(value, null, 2);
  if (limit !== undefined && text.length > limit) return `${text.slice(0, limit)}\n\n... [truncated ${text.length - limit} chars]`;
  return text;
}

export function textBody(value: string, limit?: number): string {
  if (limit !== undefined && value.length > limit) return `${value.slice(0, limit)}\n\n... [truncated ${value.length - limit} chars]`;
  return value;
}

import { keyRoulette } from "./key-roulette";

export function modelsEndpointFor(providerItem: Provider) {
  const base = providerItem.baseUrl.replace(/\/+$/, "");
  if (providerItem.type === "google") return `${base}/models?pageSize=100`;
  // Normalize Claude URL: strip trailing /v1 and append /v1/models so both with and without /v1 work.
  if (providerItem.type === "claude") return `${base.replace(/\/v1$/, "")}/v1/models`;
  return `${base}/models`;
}

export function providerHeaders(providerItem: Provider) {
  const headers: Record<string, string> = {};
  const activeKey = keyRoulette.next(providerItem.apiKey, providerItem.id);
  if (providerItem.type === "openai") headers.Authorization = `Bearer ${activeKey}`;
  // Gemini auth uses x-goog-api-key header (consistent with Android non-Vertex path; relay gateways often reject ?key= query).
  if (providerItem.type === "google") headers["x-goog-api-key"] = activeKey;
  if (providerItem.type === "claude") {
    headers["x-api-key"] = activeKey;
    headers["anthropic-version"] = "2023-06-01";
  }
  return headers;
}

export function customHeaderRecords(assistant: Assistant, modelItem?: Model) {
  return [
    ...(Array.isArray(assistant.customHeaders) ? assistant.customHeaders : []),
    ...(Array.isArray(modelItem?.customHeaders) ? modelItem.customHeaders : []),
  ].filter(isRecord);
}

// Session identity headers (aligned with Android configureSessionHeaders): attach X-Session-ID
// (and x-opencode-session for opencode) for upstream session affinity and prompt cache hits.
// Rules:
//  1) Always inject: fall back to a random UUID if conversationId is omitted (required by OpenCode Zen).
//  2) Use ??= so explicit user custom headers take precedence.
//  3) Single injection point shared by applyRequestHeaders and applyModelRequestHeaders.
function applySessionHeaders(
  headers: Record<string, string>,
  baseUrl: string,
  conversationId: string | null | undefined,
) {
  const sessionId = conversationId || crypto.randomUUID();
  headers["X-Session-ID"] ??= sessionId;
  if (hostOfProvider({ baseUrl } as Provider) === "opencode.ai") {
    headers["x-opencode-session"] ??= sessionId;
  }
}

export function providerCustomHeaderRecords(providerItem: Provider) {
  return (Array.isArray((providerItem as { customHeaders?: unknown }).customHeaders)
    ? (providerItem as { customHeaders: JsonValue[] }).customHeaders
    : []
  ).filter(isRecord);
}

export function modelCustomHeaderRecords(modelItem?: Model) {
  return (Array.isArray(modelItem?.customHeaders) ? modelItem.customHeaders : []).filter(isRecord);
}

// Host-specific headers (aligned with Android configureReferHeaders), shared by applyModelRequestHeaders and applyRequestHeaders.
function applyHostSpecialHeaders(headers: Record<string, string>, providerItem: Provider) {
  const host = hostOfProvider(providerItem);
  if (host === "aihubmix.com") headers["APP-Code"] ??= "DKHA9468";
  if (host === "openrouter.ai") {
    headers["X-Title"] ??= "RikkaHub";
    headers["HTTP-Referer"] ??= "https://rikka-ai.com";
  }
}

export function applyModelRequestHeaders(
  headers: Record<string, string>,
  providerItem: Provider,
  modelItem?: Model,
  sessionId?: string | null,
) {
  // Precedence chain: provider < model (no assistant layer; used by pi engine / image gen).
  for (const header of [...providerCustomHeaderRecords(providerItem), ...modelCustomHeaderRecords(modelItem)]) {
    const name = String(header.name ?? header.key ?? "").trim();
    if (name) headers[name] = String(header.value ?? "");
  }
  applyHostSpecialHeaders(headers, providerItem);
  applySessionHeaders(headers, providerItem.baseUrl, sessionId);
  return headers;
}

export function applyRequestHeaders(
  headers: Record<string, string>,
  assistant: Assistant,
  providerItem: Provider,
  modelItem?: Model,
  sessionId?: string | null,
) {
  // Precedence chain: provider < assistant < model; host-specific and session headers use ??= fallback.
  for (const header of [...providerCustomHeaderRecords(providerItem), ...customHeaderRecords(assistant, modelItem)]) {
    const name = String(header.name ?? header.key ?? "").trim();
    if (name) headers[name] = String(header.value ?? "");
  }
  applyHostSpecialHeaders(headers, providerItem);
  applySessionHeaders(headers, providerItem.baseUrl, sessionId);
  return headers;
}

export function decodeCustomBodyValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed) return "";
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

export function applyCustomBody<T extends Record<string, any>>(body: T, assistant: Assistant, modelItem?: Model): T {
  const entries = [
    ...(Array.isArray(assistant.customBodies) ? assistant.customBodies : []),
    ...(Array.isArray(modelItem?.customBodies) ? modelItem.customBodies : []),
  ].filter(isRecord);
  if (entries.length === 0) return body;
  let next: Record<string, any> = { ...body };
  for (const entry of entries) {
    const key = String(entry.key ?? entry.name ?? "").trim();
    if (!key) continue;
    const value = decodeCustomBodyValue(entry.value);
    const existing = next[key];
    next[key] = isRecord(existing) && isRecord(value)
      ? mergeObjects(existing as Record<string, any>, value as Record<string, any>)
      : value;
  }
  return next as T;
}

export function applyModelCustomBody<T extends Record<string, any>>(body: T, modelItem?: Model): T {
  const entries = (Array.isArray(modelItem?.customBodies) ? modelItem.customBodies : []).filter(isRecord);
  if (entries.length === 0) return body;
  let next: Record<string, any> = { ...body };
  for (const entry of entries) {
    const key = String(entry.key ?? entry.name ?? "").trim();
    if (!key) continue;
    const value = decodeCustomBodyValue(entry.value);
    const existing = next[key];
    next[key] = isRecord(existing) && isRecord(value)
      ? mergeObjects(existing as Record<string, any>, value as Record<string, any>)
      : value;
  }
  return next as T;
}

export function customBodyEntriesForForm(modelItem?: Model) {
  return (Array.isArray(modelItem?.customBodies) ? modelItem.customBodies : [])
    .filter(isRecord)
    .map((entry: Record<string, JsonValue>) => ({
      key: String(entry.key ?? entry.name ?? "").trim(),
      value: decodeCustomBodyValue(entry.value),
    }))
    .filter((entry) => entry.key.length > 0);
}

export function customFormValue(value: unknown) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

export function normalizeFetchedModels(providerItem: Provider, raw: any): Model[] {
  const items = providerItem.type === "google" ? raw.models ?? [] : raw.data ?? raw.models ?? [];
  const models = (Array.isArray(items) ? items : [])
    .map((item: any) => {
      const rawId = String(item.id ?? item.name ?? item.model ?? "").trim();
      const modelId = rawId.replace(/^models\//, "");
      if (!modelId) return null;
      const displayName = String(item.display_name ?? item.displayName ?? item.name ?? modelId).replace(/^models\//, "");
      return enrichModel(model(modelId, displayName || modelId), item);
    })
    .filter(Boolean) as Model[];
  const byId = new Map<string, Model>();
  for (const item of models) byId.set(item.modelId, item);
  return [...byId.values()].sort((a, b) => a.modelId.localeCompare(b.modelId));
}

export function firstProviderModel(providerItem: Provider, preferredModelId?: string, fetchedModels: Model[] = []) {
  const preferred = preferredModelId?.trim();
  if (preferred && preferred !== "auto") return preferred;
  const configured = providerItem.models.find((item) => item.modelId && item.modelId !== "auto")?.modelId;
  if (configured) return configured;
  const fetched = fetchedModels.find((item) => item.modelId && item.modelId !== "auto")?.modelId;
  if (fetched) return fetched;
  const fallback = providerItem.models.find((item) => item.modelId)?.modelId;
  if (fallback && fallback !== "auto") return fallback;
  throw new Error("No test model is available. Fetch the provider model list or select a model first.");
}

export function providerTestModel(providerItem: Provider, selectedModel: string, fetchedModels: Model[] = []) {
  return (
    providerItem.models.find((item) => item.modelId === selectedModel || item.id === selectedModel)
    ?? fetchedModels.find((item) => item.modelId === selectedModel || item.id === selectedModel)
    ?? model(selectedModel, selectedModel)
  );
}

export function providerTestCorePassed(checks: Array<{ mode: string; ok: boolean }>) {
  const nonStream = checks.find((item) => item.mode === "non_stream");
  const stream = checks.find((item) => item.mode === "stream");
  return nonStream?.ok === true || stream?.ok === true;
}
