// lib/provider-base-urls.ts — Provider base URL registry and API format switching (pure functions, zero deps).
// Kept standalone outside settings/providers/ so pc-server bun tests can import it directly without pulling React.
// When changing tables/logic here, re-run the round-trip matrix in pc-server/api/provider-base-urls.test.ts.

export type ProviderKind = "openai" | "claude" | "google";

// Official default base URL per protocol. Used for: (1) new provider fallback; (2) checking whether a URL
// is machine-filled when switching API type; (3) Base URL input placeholder.
export const DEFAULT_BASE_URLS: Record<ProviderKind, string> = {
  openai: "https://api.openai.com/v1",
  claude: "https://api.anthropic.com/v1",
  google: "https://generativelanguage.googleapis.com/v1beta",
};

// Factory base URLs for built-in providers (mirrors model-providers/index.ts defaultProviders, id -> base).
// Used for machine-URL detection and Type-2 fallback when switching formats — always falls back to its own base.
// Keep in sync when adding built-in providers.
export const BUILTIN_BASE_URLS: Record<string, string> = {
  "1eeea727-9ee5-4cae-93e6-6fb01a4d051e": "https://api.openai.com/v1",
  "b2c7e1a4-9f3d-4a6e-8c1b-5d7f9e2a3b14": "https://api.anthropic.com/v1",
  "6ab18148-c138-4394-a46f-1cd8c8ceaa6d": "https://generativelanguage.googleapis.com/v1beta",
  "google-gemini-oauth": "https://cloudaicompanion.googleapis.com",
  "2b6c1f84-73ad-4e35-b0c7-1a9e4d5f8c21": "https://cloudaicompanion.googleapis.com",
  "7ce7e322-b995-4b0c-9d48-42e08dcfcdda": "https://chatgpt.com/backend-api/codex",
  "a8d2d463-e8c0-41f2-b89e-f5eb8e716cce": "https://api.rikka-ai.com/v1",
  "1b1395ed-b702-4aeb-8bc1-b681c4456953": "https://aihubmix.com/v1",
  "2a05506f-3a59-450a-a493-33a82bc85a81": "https://api.apimart.ai/v1",
  "56a94d29-c88b-41c5-8e09-38a7612d6cf8": "https://api.siliconflow.cn/v1",
  "da020a90-f7b3-4c29-b90e-c511a0630630": "https://api.tokenpony.cn/v1",
  "da93779f-3956-48cc-82ef-67bb482eaaf7": "https://api.302.ai/v1",
  "aecf04fd-cb5c-4582-aed2-e8bf393923fd": "https://sui-xiang.com/v1",
  "afbc54ad-807e-4455-9594-7d7a546356ad": "https://api.muteki.site/v1",
  "53027b08-1b58-43d5-90ed-29173203e3d8": "https://ackai.fun/v1",
  "4da09554-8844-4cc8-a4a9-fe1b2515e91b": "https://apicn.unifyllm.top/v1",
  "b55716c7-e465-4666-a788-4243aab13fb3": "https://api.minimax.io/anthropic/v1",
  "ff3cde7e-0f65-43d7-8fb2-6475c99f5990": "https://api.x.ai/v1",
  "f099ad5b-ef03-446d-8e78-7e36787f780b": "https://api.deepseek.com/v1",
  "f76cae46-069a-4334-ab8e-224e4979e58c": "https://dashscope.aliyuncs.com/compatible-mode/v1",
  "3dfd6f9b-f9d9-417f-80c1-ff8d77184191": "https://ark.cn-beijing.volces.com/api/v3",
  "ef5d149b-8e34-404b-818c-6ec242e5c3c5": "https://tokenhub.tencentmaas.com/v1",
  "3bc40dc1-b11a-46fa-863b-6306971223be": "https://open.bigmodel.cn/api/paas/v4",
  "d6c4d8c6-3f62-4ca9-a6f3-7ade6b15ecc3": "https://api.moonshot.cn/v1",
  "f4f8870e-82d3-495b-9b64-d58e508b3b2c": "https://api.stepfun.com/v1",
  "e7a2b5c3-8f4d-4e6a-9b1c-3d5f7e8a2c04": "https://naapi.cc/v1",
  "d5734028-d39b-4d41-9841-fd648d65440e": "https://openrouter.ai/api/v1",
  "386e0f29-8228-4512-affe-8fd8add82d88": "https://ai-gateway.vercel.sh/v1",
  "b4deabea-20fb-4101-a74c-65679c7e4754": "https://api.minimaxi.com/anthropic/v1",
  "a2bafe83-eaf8-47bf-a8c7-3dd82d89f637": "https://api.xiaomimimo.com/v1",
};

// Official multi-protocol URL registry: official endpoints per API format for each provider.
//   Type 1 (mirror endpoints): different base per format (e.g. DeepSeek openai=/v1, claude=/anthropic);
//     list every supported format, as omitted ones fall back to factory base.
//   Type 2 (same-base multi-protocol): claude endpoint lives at /v1/messages under the same base;
//     leave empty so switching falls back to the provider's own factory base.
// Machine-URL detection checks this table + factory base + protocol defaults, so configs previously
// overwritten by old switching bugs self-heal on next switch.
// Verified against vendor docs (2026-09-15):
//   DeepSeek   https://api-docs.deepseek.com/guides/anthropic_api/
//   Moonshot   https://platform.kimi.ai/docs/guide/claude-code-kimi (global /anthropic, cn domain verified same path)
//   Zhipu      https://docs.bigmodel.cn/cn/guide/develop/claude/introduction
//   Volcengine https://www.volcengine.com/docs/82379/2160841 (pay-as-you-go; Agent Plan uses /api/coding)
//   Alibaba    https://help.aliyun.com/zh/model-studio/claude-code FAQ (/api/v2/anthropic returns 404)
//   Hunyuan    https://cloud.tencent.com/document/product/1729/127293 (legacy mirror; after migrating to
//              TokenHub in 2026-10, Anthropic endpoint is /v1/messages on the same base, so entry removed)
//   StepFun    https://platform.stepfun.com/docs/zh/step-plan/integrations/claude-code (Step Plan subscription)
//   Gemini     https://ai.google.dev/gemini-api/docs/openai (google native -> openai compat layer)
// Anthropic has no official public OpenAI compat layer. Only register vendor-documented endpoints.
export const PROVIDER_FORMAT_BASES: Record<string, Partial<Record<ProviderKind, string>>> = {
  // DeepSeek (Type 1: claude mirror at /anthropic; openai factory is /v1)
  "f099ad5b-ef03-446d-8e78-7e36787f780b": {
    claude: "https://api.deepseek.com/anthropic",
  },
  // Moonshot (Type 1)
  "d6c4d8c6-3f62-4ca9-a6f3-7ade6b15ecc3": {
    claude: "https://api.moonshot.cn/anthropic",
  },
  // Zhipu (Type 1)
  "3bc40dc1-b11a-46fa-863b-6306971223be": {
    claude: "https://open.bigmodel.cn/api/anthropic",
  },
  // Volcengine (Type 1)
  "3dfd6f9b-f9d9-417f-80c1-ff8d77184191": {
    claude: "https://ark.cn-beijing.volces.com/api/compatible",
  },
  // Alibaba DashScope (Type 1)
  "f76cae46-069a-4334-ab8e-224e4979e58c": {
    claude: "https://dashscope.aliyuncs.com/apps/anthropic",
  },
  // Tencent Hunyuan (Type 2, aligned with APP 2.5.5: migrated to TokenHub at tokenhub.tencentmaas.com.
  // TokenHub supports Anthropic at /v1/messages on the same base — left empty as Type 2.
  // Legacy api.hunyuan.cloud.tencent.com /anthropic mirror is frozen; existing user configs pointing there are treated as custom.)
  // StepFun (Type 1: Step Plan subscription endpoint)
  "f4f8870e-82d3-495b-9b64-d58e508b3b2c": {
    claude: "https://api.stepfun.com/step_plan",
  },
  // Gemini (Type 1: reverse, openai compat layer; google native is factory)
  "6ab18148-c138-4394-a46f-1cd8c8ceaa6d": {
    openai: "https://generativelanguage.googleapis.com/v1beta/openai",
  },
  // xAI / OpenRouter / Vercel Gateway / NaAPI / Big Three (OpenAI/Claude/Google):
  // Type 2 or N/A, no registry entry. x.ai FAQ confirms Anthropic SDK uses /v1.
  // MiniMax / MIMO: no verified official cross-protocol mirror; left empty.
};

function normalizeTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

// Whether the current base URL is "machine-filled" — empty, any protocol default, this provider's factory base,
// or any registered format URL for this provider (compared after stripping trailing slashes). Any other value
// (proxies / custom gateways) is treated as custom and never overwritten.
export function isMachineBaseUrl(providerId: string, baseUrl: string): boolean {
  const trimmed = normalizeTrailingSlash(baseUrl);
  if (!trimmed) return true;
  const formatBases = Object.values(PROVIDER_FORMAT_BASES[providerId] ?? {});
  const machineUrls = [
    ...Object.values(DEFAULT_BASE_URLS),
    ...Object.values(BUILTIN_BASE_URLS),
    ...formatBases,
  ];
  return machineUrls.some((u) => normalizeTrailingSlash(u) === trimmed);
}

// Resolve base URL when switching API type (priority top-to-bottom):
//   1. Custom user URL -> keep untouched.
//   2. Target format registered for this provider -> use registered URL (Type 1 mirror).
//   3. Provider has a factory base -> fall back to factory base (Type 2 same-base, or safe fallback).
//      Never fall back to another vendor's protocol default — except for the Big Three whose factory base
//      IS a protocol default (switching format switches to the target protocol's default).
//   4. No factory base (custom provider) -> protocol default.
// Empty URLs also fall through 2-4.
export function baseUrlForKindSwitch(providerId: string, baseUrl: string, kind: ProviderKind): string {
  const registered = PROVIDER_FORMAT_BASES[providerId]?.[kind];
  // Registry lookup only applies when the current URL is machine-filled; custom URLs are never touched (R2).
  if (isMachineBaseUrl(providerId, baseUrl)) {
    if (registered) return registered;
    const builtin = BUILTIN_BASE_URLS[providerId];
    // If factory base itself is a protocol default (Big Three) or absent (custom provider), follow protocol default;
    // otherwise return to the provider's own factory base.
    if (!builtin || Object.values(DEFAULT_BASE_URLS).includes(builtin)) {
      return DEFAULT_BASE_URLS[kind];
    }
    return builtin;
  }
  return normalizeTrailingSlash(baseUrl) || DEFAULT_BASE_URLS[kind];
}
