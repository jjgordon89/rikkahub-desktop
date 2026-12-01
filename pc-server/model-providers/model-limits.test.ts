// Cross-engine contract for outbound output token limits (max_tokens family).
//
// Motivation: Zhipu GLM-5.3 previously sent 1048576/1041128 from a reseller placeholder row
// where output == context, causing 400 errors.
// Two guards:
// - A (behavior): executable assertions for limit resolution and safety, including the GLM-5.3 repro.
// - B (completeness): every file constructing outbound output-limit wire fields must be registered.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import type { Provider } from "../foundation/types";
import { clearAppErrors, recentAppErrors } from "../observability/app-errors";
import { provider } from "./index";
import {
  contextWindowFor,
  internalOutputCap,
  lookupModelLimit,
  outputLimitFor,
  requiredOutputCap,
  resolveCatalogKeys,
  type ModelCatalog,
} from "./model-limits";
import { DEFAULT_OUTPUT_TOKENS, OUTPUT_LIMIT_FACTS, registeredOutputLimit } from "./request-dialect";

function at(baseUrl: string, type: Provider["type"] = "openai"): Provider {
  return provider({ id: "p", name: "P", baseUrl, apiKey: "k", type, models: [] });
}

/** Fixture catalog shape reproducing the incident:
 *  - zhipuai / zhipuai-coding-plan on open.bigmodel.cn (authoritative 131072);
 *  - digitalocean placeholder row with output == context == 1048576;
 *  - openrouter row with 262144.
 *  glm-5.1 is unregistered in the dialect table, exercising the pure catalog path. */
const CATALOG: ModelCatalog = {
  zhipuai: {
    api: "https://open.bigmodel.cn/api/paas/v4",
    models: {
      "glm-5.3": { limit: { context: 1_000_000, output: 131_072 } },
      "glm-5.2": { limit: { context: 1_000_000, output: 131_072 } },
      "glm-5.1": { limit: { context: 1_000_000, output: 131_072 } },
    },
  },
  "zhipuai-coding-plan": {
    api: "https://open.bigmodel.cn/api/coding/paas/v4",
    models: {
      "glm-5.3": { limit: { context: 1_000_000, output: 200_000 } },
      "glm-5.2": { limit: { context: 1_000_000, output: 200_000 } },
      "glm-5.1": { limit: { context: 1_000_000, output: 200_000 } },
    },
  },
  digitalocean: {
    api: "https://inference.do-ai.run/v1",
    models: {
      "glm-5.3": { limit: { context: 1_048_576, output: 1_048_576 } },
      "glm-5.2": { limit: { context: 262_144, output: 262_144 } },
      "glm-5.1": { limit: { context: 262_144, output: 262_144 } },
    },
  },
  openrouter: {
    api: "https://openrouter.ai/api/v1",
    models: {
      "z-ai/glm-5.3": { limit: { context: 1_310_720, output: 262_144 } },
      "z-ai/glm-5.2": { limit: { context: 1_048_576, output: 131_072 } },
      "z-ai/glm-5.1": { limit: { context: 1_048_576, output: 131_072 } },
    },
  },
  // First-party vendors without an api field (SDK built-in endpoints): matched via official host allowlist.
  anthropic: {
    models: {
      "claude-sonnet-4-5": { limit: { context: 1_000_000, output: 64_000 } },
      "claude-haiku-4-5": { limit: { context: 200_000, output: 64_000 } },
    },
  },
  openai: {
    models: {
      "gpt-5": { limit: { context: 400_000, output: 128_000 } },
      "gpt-5.2-chat-latest": { limit: { context: 128_000, output: 16_384 } },
    },
  },
  google: { models: { "gemini-2.5-pro": { limit: { context: 1_048_576, output: 65_536 } } } },
  // Tencent TokenHub (Hunyuan endpoint): hy3 128000 < 256000 is valid; hunyuan-2.0 is a placeholder (output==context).
  "tencent-tokenhub": {
    api: "https://tokenhub.tencentmaas.com/v1",
    models: {
      hy3: { limit: { context: 256_000, output: 128_000 } },
      "hunyuan-2.0": { limit: { context: 262_144, output: 262_144 } },
    },
  },
};

describe("A behavior: endpoint-aware limit resolution (GLM-5.3 1210 repro)", () => {
  test("Zhipu endpoint -> Zhipu catalog, not first name collision", () => {
    const zhipu = at("https://open.bigmodel.cn/api/paas/v4");
    // Unregistered glm-5.1 exercises pure catalog path: two keys on same host (131072 + 200000)
    // take min (too small truncates; too large causes 400).
    expect(outputLimitFor(CATALOG, zhipu, "glm-5.1")).toBe(131_072);
    expect(requiredOutputCap(CATALOG, zhipu, "glm-5.1", null)).toBe(131_072);
  });

  test("incident values (1048576 / 1041128) can no longer occur", () => {
    const zhipu = at("https://open.bigmodel.cn/api/paas/v4", "claude");
    // 1048576 came from digitalocean output==context placeholder; 1041128 was after subtracting prompt headroom.
    const cap = requiredOutputCap(CATALOG, zhipu, "glm-5.3", null);
    expect(cap).toBe(131_072);
    expect(cap).toBeLessThan(1_041_128);
    // Same value via Anthropic-compatible endpoint: limit is model-level, protocol-independent.
    expect(requiredOutputCap(CATALOG, at("https://open.bigmodel.cn/api/anthropic", "claude"), "glm-5.3", null)).toBe(131_072);
  });

  test("discards placeholder rows where output >= context", () => {
    // digitalocean has only an output==context placeholder (262144/262144) -> treated as not found.
    const dirty = at("https://inference.do-ai.run/v1");
    expect(lookupModelLimit(CATALOG, "inference.do-ai.run", "glm-5.1", "output")).toBeNull();
    expect(outputLimitFor(CATALOG, dirty, "glm-5.1")).toBeNull();
    // context field is not subject to this check.
    expect(contextWindowFor(CATALOG, dirty, "glm-5.1")).toBe(262_144);
    // Not found -> fallback, always smaller than context window.
    expect(requiredOutputCap(CATALOG, dirty, "glm-5.1", null)).toBe(DEFAULT_OUTPUT_TOKENS);
    // Same dirty row was the source of 1048576 in the legacy implementation.
    expect(lookupModelLimit(CATALOG, "inference.do-ai.run", "glm-5.3", "output")).toBeNull();
  });

  test("official host allowlist resolves vendors without catalog api field", () => {
    expect(outputLimitFor(CATALOG, at("https://api.anthropic.com/v1", "claude"), "claude-sonnet-4-5")).toBe(64_000);
    expect(outputLimitFor(CATALOG, at("https://api.openai.com/v1"), "gpt-5")).toBe(128_000);
    expect(
      outputLimitFor(CATALOG, at("https://generativelanguage.googleapis.com/v1beta", "google"), "gemini-2.5-pro"),
    ).toBe(65_536);
    // Azure also uses official host detection (shared isOfficialOpenAiHost).
    expect(resolveCatalogKeys(CATALOG, "my-rg.openai.azure.com")).not.toContain("openrouter");
  });

  test("Tencent Hunyuan TokenHub endpoint resolves hy3 limit via catalog key", () => {
    // TokenHub baseUrl matches tencent-tokenhub catalog key directly via host index.
    expect(resolveCatalogKeys(CATALOG, "tokenhub.tencentmaas.com")).toEqual(["tencent-tokenhub"]);
    expect(outputLimitFor(CATALOG, at("https://tokenhub.tencentmaas.com/v1"), "hy3")).toBe(128_000);
    // Placeholder row still discarded (hunyuan-2.0 output==context).
    expect(outputLimitFor(CATALOG, at("https://tokenhub.tencentmaas.com/v1"), "hunyuan-2.0")).toBeNull();
  });

  test("suffix rows do not participate in min when exact row exists", () => {
    // Exact gpt-5 is 128000; gpt-5.2-chat-latest is 16384.
    expect(outputLimitFor(CATALOG, at("https://api.openai.com/v1"), "gpt-5")).toBe(128_000);
  });

  test("unknown relay falls back to first-party vendor limit instead of random catalog hit", () => {
    const relay = at("https://api.some-relay.example/v1");
    // Relays forward first-party models, so first-party limits are a safe approximation.
    expect(outputLimitFor(CATALOG, relay, "claude-sonnet-4-5")).toBe(64_000);
    // Absent from first-party set -> fallback (never borrow openrouter/digitalocean rows).
    expect(outputLimitFor(CATALOG, relay, "totally-unknown-model-x")).toBeNull();
    expect(requiredOutputCap(CATALOG, relay, "totally-unknown-model-x", null)).toBe(DEFAULT_OUTPUT_TOKENS);
  });

  test("aggregator gateway rows are excluded from first-party fallback", () => {
    // Unknown endpoint must not borrow openrouter's z-ai/glm-5.1 value.
    expect(outputLimitFor(CATALOG, at("https://api.some-relay.example/v1"), "z-ai/glm-5.1")).toBeNull();
    // Direct openrouter endpoint still uses its own row.
    expect(outputLimitFor(CATALOG, at("https://openrouter.ai/api/v1"), "z-ai/glm-5.1")).toBe(131_072);
    expect(outputLimitFor(CATALOG, at("https://openrouter.ai/api/v1"), "z-ai/glm-5.3")).toBe(131_072);
  });
});

describe("A behavior: dialect registry takes precedence over catalog", () => {
  test("registered model uses first-party doc value even when catalog disagrees", () => {
    // Construct a disagreeing catalog entry to verify registry precedence.
    const wrong: ModelCatalog = {
      zhipuai: {
        api: "https://open.bigmodel.cn/api/paas/v4",
        models: { "glm-5.3": { limit: { context: 1_000_000, output: 999_999 } } },
      },
    };
    expect(outputLimitFor(wrong, at("https://open.bigmodel.cn/api/paas/v4"), "glm-5.3")).toBe(131_072);
  });

  test("registry matches by model-level regex across channels", () => {
    for (const host of ["open.bigmodel.cn", "api.z.ai", "api.some-relay.example", "openrouter.ai"]) {
      expect(outputLimitFor(CATALOG, at(`https://${host}/v1`), "glm-5.3")).toBe(131_072);
      expect(outputLimitFor(CATALOG, at(`https://${host}/v1`), "glm-5.3-flash")).toBe(131_072);
    }
    expect(registeredOutputLimit("GLM-5.3")).toBe(131_072); // Case-insensitive
    expect(registeredOutputLimit("glm-5.1")).toBeNull(); // Unregistered -> defer to catalog
  });

  test("every registry entry must include a dated source", () => {
    for (const fact of OUTPUT_LIMIT_FACTS) {
      expect(fact.cap).toBeGreaterThan(0);
      // Source must include verification date for future review.
      expect(fact.source).toMatch(/\d{4}-\d{2}-\d{2}/);
      expect(fact.source.length).toBeGreaterThan(20);
    }
  });
});

describe("A behavior: three limit-source boundaries", () => {
  const zhipu = at("https://open.bigmodel.cn/api/paas/v4");

  test("explicit user config is not clamped (surface upstream 400 instead of silently shrinking)", () => {
    // User-configured 500000 > 131072 is sent as-is so upstream 400 + classifyOutputCapError explains it.
    expect(requiredOutputCap(CATALOG, zhipu, "glm-5.3", 500_000)).toBe(500_000);
    expect(requiredOutputCap(CATALOG, zhipu, "glm-5.3", 1024)).toBe(1024);
    // Invalid values (0/negative/NaN) are treated as unset.
    expect(requiredOutputCap(CATALOG, zhipu, "glm-5.3", 0)).toBe(131_072);
    expect(requiredOutputCap(CATALOG, zhipu, "glm-5.3", -1)).toBe(131_072);
    expect(requiredOutputCap(CATALOG, zhipu, "glm-5.3", undefined)).toBe(131_072);
  });

  test("internal budgets are clamped to the model real limit", () => {
    // Internal constants (OCR 2048, connectivity test 4096) must yield when a model's limit is lower.
    const tight: ModelCatalog = {
      cohere: { models: { "command-r-08-2024": { limit: { context: 128_000, output: 4_000 } } } },
    };
    const relay = at("https://api.some-relay.example/v1");
    expect(internalOutputCap(tight, relay, "command-r-08-2024", 4096)).toBe(4_000);
    // Keep our smaller budget when model limit is higher.
    expect(internalOutputCap(CATALOG, zhipu, "glm-5.3", 2048)).toBe(2048);
    // Keep our budget when catalog has no entry.
    expect(internalOutputCap(CATALOG, relay, "unknown-model", 4096)).toBe(4096);
  });

  test("unloaded catalog (startup window) falls back cleanly without error", () => {
    expect(outputLimitFor(null, zhipu, "gpt-5")).toBeNull();
    expect(contextWindowFor(null, zhipu, "gpt-5")).toBeNull();
    expect(requiredOutputCap(null, zhipu, "gpt-5", null)).toBe(DEFAULT_OUTPUT_TOKENS);
  });

  test("fallback value is always smaller than any active model context window", () => {
    // Strict endpoints check input + max_tokens <= context, so fallback must stay well below context.
    expect(DEFAULT_OUTPUT_TOKENS).toBeLessThanOrEqual(64_000);
  });
});

describe("A behavior: log info trace when limit is unknown", () => {
  const relay = at("https://api.some-relay.example/v1");

  test("catalog loaded but model missing -> logs info with model name and fallback", () => {
    clearAppErrors();
    requiredOutputCap(CATALOG, relay, "brand-new-model-2027", null);
    const entry = recentAppErrors().find((item) => item.code === "output_limit_unknown");
    expect(entry).toBeDefined();
    // info goes to error center only (no global toast).
    expect(entry?.severity).toBe("info");
    expect(entry?.params?.model).toBe("brand-new-model-2027");
    expect(entry?.params?.fallback).toBe(DEFAULT_OUTPUT_TOKENS);
  });

  test("known models do not log trace", () => {
    clearAppErrors();
    requiredOutputCap(CATALOG, at("https://open.bigmodel.cn/api/paas/v4"), "glm-5.3", null);
    requiredOutputCap(CATALOG, at("https://api.openai.com/v1"), "gpt-5", null);
    // Explicit user config does not log trace.
    requiredOutputCap(CATALOG, relay, "brand-new-model-2027", 8192);
    expect(recentAppErrors().filter((item) => item.code === "output_limit_unknown")).toHaveLength(0);
  });

  test("unloaded catalog does not log trace", () => {
    clearAppErrors();
    requiredOutputCap(null, relay, "gpt-5", null);
    expect(recentAppErrors().filter((item) => item.code === "output_limit_unknown")).toHaveLength(0);
  });
});

// -- B completeness: registry of files constructing outbound output-limit wire fields --
// Every listed file has been audited to use model-limits (or is part of it).
const REGISTERED_OUTPUT_CAP_FILES: ReadonlySet<string> = new Set([
  // Main generation: Claude uses requiredOutputCap; OpenAI/Google send only when user-configured.
  "conversations/orchestrator.ts",
  // Auxiliary tasks (title/suggest/translate/compact/optimize/OCR): requiredOutputCap + internalOutputCap.
  "conversations/auxiliary.ts",
  // Connectivity test: internalOutputCap.
  "model-providers/checks.ts",
  // Google generationConfig: maxOutputTokens sent only when user-configured.
  "inference-engine/message-builder.ts",
  // Workspace engine bridge: limit value injected by orchestrator via requiredOutputCap.
  "pi-engine/model-bridge.ts",
  // Dialect facts single source: OUTPUT_LIMIT_FACTS + DEFAULT_OUTPUT_TOKENS (part of model-limits).
  "model-providers/request-dialect.ts",
]);

/** Wire-field matcher indicating a file sets outbound output token limits. */
const OUTPUT_CAP_MARKERS = [
  "max_tokens:",
  "max_completion_tokens:",
  "max_output_tokens:",
  "maxOutputTokens",
  "maxTokensField",
] as const;

const SERVER_ROOT = join(import.meta.dir, "..");
const SKIP_DIRS = new Set(["node_modules", "scripts", "test-utils", "dist"]);

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...sourceFiles(full));
      continue;
    }
    if (!entry.endsWith(".ts") || entry.endsWith(".test.ts")) continue;
    out.push(full);
  }
  return out;
}

/** Strip comments before scanning so doc comments mentioning wire fields do not trigger false positives. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split(/\r?\n/)
    .map((line) => line.replace(/(^|[^:"'`])\/\/.*$/, "$1"))
    .join("\n");
}

describe("B completeness: output-limit construction sites must be registered", () => {
  test("construction site files match registry", () => {
    const found = new Set<string>();
    for (const file of sourceFiles(SERVER_ROOT)) {
      const source = stripComments(readFileSync(file, "utf8"));
      if (!OUTPUT_CAP_MARKERS.some((marker) => source.includes(marker))) continue;
      found.add(relative(SERVER_ROOT, file).replaceAll("\\", "/"));
    }
    const unregistered = [...found].filter((file) => !REGISTERED_OUTPUT_CAP_FILES.has(file)).sort();
    expect(
      unregistered,
      `Unregistered files setting outbound output limits:\n  ${unregistered.join("\n  ")}\n`
        + "Rules: (1) omit the field when optional and unset by user; (2) when required (Anthropic/pi), "
        + "use requiredOutputCap or internalOutputCap from model-providers/model-limits, then register in REGISTERED_OUTPUT_CAP_FILES.",
    ).toEqual([]);
    const stale = [...REGISTERED_OUTPUT_CAP_FILES].filter((file) => !found.has(file)).sort();
    expect(stale, `Stale registry entries (files no longer set output limits):\n  ${stale.join("\n  ")}`).toEqual([]);
  });

  test("single source: no file outside model-limits reads catalog limit.output directly", () => {
    // catalog[...].models[...].limit may only be read inside model-limits.
    const offenders: string[] = [];
    for (const file of sourceFiles(SERVER_ROOT)) {
      const rel = relative(SERVER_ROOT, file).replaceAll("\\", "/");
      if (rel === "model-providers/model-limits.ts") continue;
      const source = stripComments(readFileSync(file, "utf8"));
      if (/\.limit\s*\?\.\s*\[?["']?(output|context)/.test(source) || /limit\?\.\[field\]/.test(source)) {
        offenders.push(rel);
      }
    }
    expect(
      offenders.sort(),
      `Files reading models.dev limit directly, bypassing model-limits:\n  ${offenders.join("\n  ")}`,
    ).toEqual([]);
  });
});
