// components/settings/providers/common.ts — Pure helpers and constants for provider settings
// (type inference, endpoint preview matching server endpointFor, format conversion).

import { createId } from "~/lib/id";
import type { ProviderProfile } from "~/types";
import { textValue } from "~/components/settings/shared";

// Base URL conversion on API format switch lives in lib/provider-base-urls.ts
// (locked by pc-server/api/provider-base-urls.test.ts round-trip matrix).
import { type ProviderKind, baseUrlForKindSwitch } from "~/lib/provider-base-urls";

// Best-effort model-type inference from model id; falls back to CHAT when nothing matches.
// Used to pre-fill the per-model type selector when the user toggles a model on. Users can
// always override in the model row (parity with Android, which makes this manual).
export function inferModelType(modelId: string): "CHAT" | "IMAGE" | "EMBEDDING" {
  const id = String(modelId ?? "").toLowerCase();
  if (!id) return "CHAT";
  if (
    /(text-embedding|^embedding|-embed(ding)?|bge|e5|gte|m3-embedding|nomic-embed|jina-embed)/.test(
      id,
    )
  )
    return "EMBEDDING";
  if (
    /(gpt-image|dall-e|dalle|imagen|stable-diffusion|sd[\d-]|flux|midjourney|kolors|qwen-image|wanx|hunyuan-dit|seedream|cogview|recraft)/.test(
      id,
    )
  )
    return "IMAGE";
  return "CHAT";
}

export function applyAutoModelType<M extends { modelId?: string; type?: string }>(model: M): M {
  if (model.type && model.type !== "CHAT") return model;
  const inferred = inferModelType(String(model.modelId ?? ""));
  if (inferred === "CHAT") return model;
  return { ...model, type: inferred };
}

export function providerKind(provider: ProviderProfile): string {
  return textValue(provider.type) || "openai";
}

export function balanceOptionOf(provider: ProviderProfile): Record<string, unknown> {
  return provider.balanceOption && typeof provider.balanceOption === "object"
    ? (provider.balanceOption as Record<string, unknown>)
    : {};
}

export function defaultPathForKind(kind: ProviderKind, responseApi = false): string {
  if (kind === "openai") return responseApi ? "/responses" : "/chat/completions";
  if (kind === "claude") return "/messages";
  return "/models/{model}:generateContent";
}

// Official "Get API Key" URLs for built-in providers, matched case-insensitively by baseUrl substring.
const PROVIDER_GET_KEY_URLS: Array<{ match: RegExp; url: string }> = [
  { match: /naapi\.cc/i, url: "https://naapi.cc/" },
  { match: /aihubmix\.com/i, url: "https://aihubmix.com" },
  { match: /apimart\.ai/i, url: "https://go.apimart.ai/gh-rikkahub" },
  { match: /siliconflow\.cn/i, url: "https://siliconflow.cn/" },
  { match: /tokenpony\.cn/i, url: "https://www.tokenpony.cn/79clb" },
  { match: /302\.ai/i, url: "https://302.ai/" },
  { match: /sui-xiang\.com/i, url: "https://sui-xiang.com" },
  { match: /muteki\.site/i, url: "https://api.muteki.site/register?aff=Rikkahub&promo=Rikkahub" },
  { match: /ackai\.fun/i, url: "https://ackai.fun/register?aff=jxpP" },
  { match: /unifyllm\.(top|com)/i, url: "https://www.unifyllm.com/" },
];
export function providerGetKeyUrl(baseUrl: string): string | null {
  for (const entry of PROVIDER_GET_KEY_URLS) {
    if (entry.match.test(baseUrl)) return entry.url;
  }
  return null;
}

export function endpointPreview(provider: ProviderProfile): string {
  const kind = providerKind(provider) as ProviderKind;
  const base = textValue(provider.baseUrl).replace(/\/+$/, "");
  if (!base) return defaultPathForKind(kind, provider.useResponseApi === true);
  if (kind === "openai")
    return `${base}${provider.useResponseApi === true ? textValue(provider.responsesPath) || "/responses" : textValue(provider.chatCompletionsPath) || "/chat/completions"}`;
  // Claude URL normalization: matches server endpointFor (strip trailing /v1, append /v1/messages).
  if (kind === "claude") return `${base.replace(/\/v1$/, "")}/v1/messages`;
  // issue10: Gemini auth uses x-goog-api-key header; omit ?key= from preview URL.
  return `${base}/models/{model}:generateContent`;
}

export function modelListEndpointPreview(provider: ProviderProfile): string {
  const kind = providerKind(provider) as ProviderKind;
  const base = textValue(provider.baseUrl).replace(/\/+$/, "");
  if (!base) return kind === "google" ? "/models?pageSize=100" : "/models";
  if (kind === "google") return `${base}/models?pageSize=100`;
  // Claude URL normalization: matches server modelsEndpointFor.
  if (kind === "claude") return `${base.replace(/\/v1$/, "")}/v1/models`;
  return `${base}/models`;
}

export function createProvider(): ProviderProfile {
  return {
    id: createId(),
    type: "openai",
    enabled: true,
    name: "Custom Provider",
    builtIn: false,
    shortDescription: "User-added OpenAI-compatible API",
    description: "",
    apiKey: "",
    baseUrl: "https://api.example.com/v1",
    chatCompletionsPath: "/chat/completions",
    useResponseApi: false,
    responsesPath: "/responses",
    // Matches Android OpenAI provider default (commit e63d017)
    includeHistoryReasoning: true,
    models: [],
    balanceOption: { enabled: false, apiPath: "/credits", resultPath: "data.total_credits" },
  };
}

export const KIND_LABEL_KEYS: Record<ProviderKind, string> = {
  openai: "settings:providers.kind.openai",
  claude: "settings:providers.kind.claude",
  google: "settings:providers.kind.google",
};
export const PROVIDER_KINDS = Object.keys(KIND_LABEL_KEYS) as ProviderKind[];

// Two OpenAI request protocols; defaults to Chat Completions when useResponseApi is unset.
export const OPENAI_FORMATS = [
  { responseApi: false, labelKey: "settings:providers.openai_format.chat" },
  { responseApi: true, labelKey: "settings:providers.openai_format.responses" },
] as const;

/** Format label for detail header: resolves OpenAI format to its specific protocol. */
export function providerFormatLabelKey(kind: ProviderKind, provider: ProviderProfile): string {
  if (kind !== "openai") return KIND_LABEL_KEYS[kind];
  return OPENAI_FORMATS[provider.useResponseApi === true ? 1 : 0].labelKey;
}

/** Whether the endpoint suffix was customized for the current format (OpenAI only). */
export function hasCustomEndpointPath(provider: ProviderProfile): boolean {
  if (providerKind(provider) !== "openai") return false;
  const chat = textValue(provider.chatCompletionsPath) || "/chat/completions";
  const responses = textValue(provider.responsesPath) || "/responses";
  return chat !== "/chat/completions" || responses !== "/responses";
}

export function normalizeKindPatch(provider: ProviderProfile, kind: ProviderKind): ProviderProfile {
  return {
    ...provider,
    type: kind,
    baseUrl: baseUrlForKindSwitch(provider.id, textValue(provider.baseUrl), kind),
    useResponseApi: kind === "openai" ? provider.useResponseApi === true : false,
    // Interactions is Google-only; reset to false when switching away from google.
    useInteractionsApi: kind === "google" ? provider.useInteractionsApi === true : false,
    // Keep chatCompletionsPath and responsesPath separate.
    chatCompletionsPath: defaultPathForKind(kind),
    // Reset responsesPath on kind switch to avoid stale custom paths.
    responsesPath: "/responses",
  };
}
