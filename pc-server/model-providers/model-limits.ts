// model-providers/model-limits.ts — Single source for model limits (context window / output cap)
//
// Background: models.dev catalog was originally only used for the stats bar denominator, but
// now feeds outbound max_tokens (required by Anthropic and pi). Guessing by name across all
// catalog providers or trusting placeholder rows where output >= context caused hard 400s.
//
// Three rules:
//   1. Look up by endpoint identity, not global name search (3-tier resolveCatalogKeys).
//   2. Output cap must be self-consistent: output < context (discard placeholder rows).
//   3. Take the minimum when multiple catalog providers match the same host (truncation is
//      preferable to a rejected 400 request).
//
// Also: omit max_tokens entirely when the protocol does not require it.

import type { Provider } from "../foundation/types";
// Borrow hostOfProvider from model-providers/index.ts as the single source of endpoint identity.
import { hostOfProvider } from "../inference-engine/message-builder";
import { reportError } from "../observability/app-errors";
import { DEFAULT_OUTPUT_TOKENS, isOfficialOpenAiHost, registeredOutputLimit } from "./request-dialect";

/** Minimal view of models.dev api.json (used by display-names.ts for `name` and this module for `limit`). */
export type ModelCatalog = Record<
  string,
  {
    api?: string;
    models?: Record<
      string,
      { name?: string; limit?: { context?: number; output?: number } } | undefined
    >;
  } | undefined
>;

export type LimitField = "context" | "output";

/** First-party vendor catalog keys (authoritative limits for self-trained models, excluding
 *  aggregator gateways). Keys without an `api` field in models.dev are matched via this table
 *  or officialCatalogKeys. */
const FIRST_PARTY_CATALOG_KEYS: readonly string[] = [
  "openai",
  "azure",
  "anthropic",
  "google",
  "google-vertex",
  "amazon-bedrock",
  "xai",
  "mistral",
  "cohere",
  "perplexity",
  "meta",
  "llama",
  "deepseek",
  "zhipuai",
  "zhipuai-coding-plan",
  "zai",
  "zai-coding-plan",
  "moonshotai",
  "moonshotai-cn",
  "alibaba",
  "alibaba-cn",
  "volcengine",
  "siliconflow",
  "siliconflow-cn",
  "stepfun",
  "stepfun-ai",
  "minimax",
  "minimax-cn",
  "tencent-coding-plan",
  // Tencent MaaS TokenHub (Hunyuan API migrated here; carries official hy3/hy4 limits).
  "tencent-tokenhub",
  "nvidia",
  "modelscope",
  "sensenova",
  "upstage",
  "inception",
  "lmstudio",
];

/** Official host -> catalog key for providers lacking an `api` field in models.dev. */
function officialCatalogKeys(host: string): string[] {
  if (host === "api.anthropic.com") return ["anthropic"];
  if (isOfficialOpenAiHost(host)) return host === "api.openai.com" ? ["openai"] : ["azure"];
  if (host === "generativelanguage.googleapis.com") return ["google"];
  return [];
}

// WeakMap cache of host -> catalog keys keyed by catalog object reference.
const hostIndexCache = new WeakMap<object, Map<string, string[]>>();

function hostIndexOf(catalog: ModelCatalog): Map<string, string[]> {
  const cached = hostIndexCache.get(catalog as object);
  if (cached) return cached;
  const index = new Map<string, string[]>();
  for (const [key, entry] of Object.entries(catalog)) {
    const api = entry?.api;
    if (!api) continue;
    let host: string;
    try {
      host = new URL(api).hostname;
    } catch {
      continue; // Skip malformed api field in catalog
    }
    const bucket = index.get(host);
    if (bucket) bucket.push(key);
    else index.set(host, [key]);
  }
  hostIndexCache.set(catalog as object, index);
  return index;
}

/** Map endpoint identity to candidate catalog keys (3-tier, first hit wins):
 *   1. Exact host match against catalog provider `api` hosts;
 *   2. Official host whitelist (providers without `api` field in catalog);
 *   3. Unknown/proxy host -> search first-party vendor keys only. */
export function resolveCatalogKeys(catalog: ModelCatalog, host: string): string[] {
  const byHost = host ? hostIndexOf(catalog).get(host) : undefined;
  if (byHost?.length) return byHost;
  const official = officialCatalogKeys(host).filter((key) => catalog[key]);
  if (official.length) return official;
  return FIRST_PARTY_CATALOG_KEYS.filter((key) => catalog[key]);
}

/** Match rows within a catalog provider in two tiers: exact id vs version-suffix prefix.
 *  Exact matches must not be mixed with suffix matches when taking min; `-` and `.` anchors
 *  prevent `gpt-4` from matching `gpt-4o`. */
function limitRowTiers(
  models: NonNullable<ModelCatalog[string]>["models"],
  modelId: string,
): [Array<{ context?: number; output?: number }>, Array<{ context?: number; output?: number }>] {
  if (!models) return [[], []];
  const exact: Array<{ context?: number; output?: number }> = [];
  const prefixed: Array<{ context?: number; output?: number }> = [];
  const own = models[modelId]?.limit;
  if (own) exact.push(own);
  for (const key of Object.keys(models)) {
    if (key === modelId) continue;
    if (!key.startsWith(`${modelId}-`) && !key.startsWith(`${modelId}.`)) continue;
    const limit = models[key]?.limit;
    if (limit) prefixed.push(limit);
  }
  return [exact, prefixed];
}

/** Extract target field from a catalog row, returning null if untrusted.
 *  Requires `output < context` to reject placeholder rows where output == context. */
function usableLimit(limit: { context?: number; output?: number }, field: LimitField): number | null {
  const value = limit[field];
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  if (field === "output") {
    const context = limit.context;
    if (typeof context === "number" && context > 0 && value >= context) return null;
  }
  return value;
}

/** Look up model limit by endpoint identity (min across same-tier matches; null if unknown). */
export function lookupModelLimit(
  catalog: ModelCatalog | null,
  host: string,
  modelId: string,
  field: LimitField,
): number | null {
  if (!catalog || !modelId) return null;
  const keys = resolveCatalogKeys(catalog, host);
  if (!keys.length) return null;
  for (const tier of [0, 1] as const) {
    let best: number | null = null;
    for (const key of keys) {
      for (const limit of limitRowTiers(catalog[key]?.models, modelId)[tier]) {
        const value = usableLimit(limit, field);
        if (value != null && (best == null || value < best)) best = value;
      }
    }
    if (best != null) return best;
  }
  return null;
}

/** Context window (stats bar denominator + pi auto-compaction threshold). Null if unknown. */
export function contextWindowFor(catalog: ModelCatalog | null, provider: Provider, modelId: string): number | null {
  return lookupModelLimit(catalog, hostOfProvider(provider), modelId, "context");
}

/** True model output cap. Dialect facts take precedence over catalog; returns null if unknown
 *  (fallbacks belong in requiredOutputCap). */
export function outputLimitFor(catalog: ModelCatalog | null, provider: Provider, modelId: string): number | null {
  const registered = registeredOutputLimit(modelId);
  if (registered != null) return registered;
  return lookupModelLimit(catalog, hostOfProvider(provider), modelId, "output");
}

/** Single source for protocols requiring max_tokens (Anthropic, pi model config).
 *  Precedence: explicit assistant setting > known model cap > DEFAULT_OUTPUT_TOKENS (clamped to context).
 *  Deliberately does NOT clamp explicit user config, and protocols with optional max_tokens omit it when unset. */
export function requiredOutputCap(
  catalog: ModelCatalog | null,
  provider: Provider,
  modelId: string,
  assistantMaxTokens: number | null | undefined,
): number {
  if (typeof assistantMaxTokens === "number" && assistantMaxTokens > 0) return assistantMaxTokens;
  const known = outputLimitFor(catalog, provider, modelId);
  if (known == null) {
    // Unknown cap: use safe fallback and log an info entry (when catalog is loaded) so missing
    // models can be added to OUTPUT_LIMIT_FACTS.
    if (catalog) {
      reportError(
        "provider",
        "info",
        `Max output tokens unknown for model ${modelId} (no trusted value in dialect table or models.dev); using fallback ${DEFAULT_OUTPUT_TOKENS}`,
        undefined,
        "output_limit_unknown",
        { model: modelId, fallback: DEFAULT_OUTPUT_TOKENS },
      );
    }
    return DEFAULT_OUTPUT_TOKENS;
  }
  const window = contextWindowFor(catalog, provider, modelId);
  return window != null && window > 0 ? Math.min(known, window) : known;
}

/** Clamp internal task output caps (OCR 2048, prompt optimization 4096, etc.) to the model's
 *  known output cap so models with lower limits (e.g. Cohere command-r 4000) do not 400. */
export function internalOutputCap(
  catalog: ModelCatalog | null,
  provider: Provider,
  modelId: string,
  desired: number,
): number {
  const cap = outputLimitFor(catalog, provider, modelId);
  return cap != null && cap < desired ? cap : desired;
}
