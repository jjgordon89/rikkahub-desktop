// model-providers/index pure unit tests: capability inference (Kimi generation dialect predicate regression lock).
import { describe, expect, it } from "bun:test";

import {
  SUNSET_PROVIDER_IDS,
  applyModelRequestHeaders,
  applyRequestHeaders,
  builtinProviderRank,
  defaultProviders,
  inferInputModalities,
  inferModelAbilities,
} from "./index";

describe("inferModelAbilities", () => {
  it("Kimi K2.5+ family supports reasoning (dialect predicate; previously missing kimi regex broke UI & both engines)", () => {
    for (const id of [
      "kimi-k3",
      "kimi-k3.5",
      "k3",
      "kimi-k2.5",
      "kimi-k2.6",
      "kimi-k2.7-code",
      "Pro/moonshotai/Kimi-K2.5",
      "kimi-thinking-preview", // caught by thinking keyword (existing behavior)
    ]) {
      expect(inferModelAbilities(id)).toContain("REASONING");
    }
    // Do not misclassify legacy models as reasoning.
    for (const id of ["kimi-latest", "moonshot-v1-8k", "kimi-k2"]) {
      expect(inferModelAbilities(id)).not.toContain("REASONING");
    }
  });

  it("existing pattern regression: mainstream reasoning models recognized, regular models untouched", () => {
    for (const id of ["gpt-5", "o3-mini", "deepseek-reasoner", "qwen3-max", "glm-5", "claude-opus-4-6", "gemini-2.5-pro", "grok-4"]) {
      expect(inferModelAbilities(id)).toContain("REASONING");
    }
    for (const id of ["gpt-4o", "gemini-2.0-flash", "llama-3.3-70b"]) {
      expect(inferModelAbilities(id)).not.toContain("REASONING");
    }
  });

  it("2026-09 newly registered models: Tencent hy3/hy4 etc. get TOOL+REASONING; bare/regular models untouched", () => {
    // Matches APP ModelRegistry: hy3/hy4, mimo-v3, minimax-m3, longcat, step-3.7, muse, bare k3 get toolReasoningAbility().
    for (const id of ["hy3", "hy4-preview", "mimo-v3", "minimax-m3", "longcat-2.0", "step-3.7-flash", "qwen3.8-max", "gpt-5.6", "gpt-6-astra", "muse-spark", "muse-glimmer", "k3", "deepseek-flash"]) {
      const abilities = inferModelAbilities(id);
      expect(abilities).toContain("TOOL");
      expect(abilities).toContain("REASONING");
    }
    // Guard against false positives: words containing hy/mimo should not upgrade; gpt-4o already has TOOL
    // but must not be promoted to REASONING.
    for (const id of ["mystic-hy", "shyte"]) {
      expect(inferModelAbilities(id)).not.toContain("TOOL");
    }
    expect(inferModelAbilities("gpt-4o")).not.toContain("REASONING");
  });

  it("2026-10 model registry update: Claude 5.5 vision + Gemini 4; neighbors untouched", () => {
    // All Claude 5.x models have visionInput (official overview: All current Claude models support
    // text and image input ... and vision, 2026-10-04) — claude-3/claude-4 literals missed
    // variants like claude-opus-5.
    for (const id of ["claude-opus-5-5", "claude-sonnet-5-5", "claude-opus-5", "claude-sonnet-5"]) {
      expect(inferInputModalities(id)).toContain("IMAGE");
    }
    // Gemini 4 matches APP GEMINI_4: TOOL (existing gemini prefix) + REASONING.
    expect(inferModelAbilities("gemini-4-pro")).toContain("REASONING");
    expect(inferModelAbilities("gemini-4-flash")).toContain("REASONING");
    expect(inferModelAbilities("gemini-4-pro")).toContain("TOOL");
    // Guard: gemma-4 does not get REASONING.
    expect(inferModelAbilities("gemma-4-31b-it")).not.toContain("REASONING");
  });

  it("2026-09 new model vision: matches APP visionInput(); text-only models excluded", () => {
    // Models with visionInput(): includes bare k3 (KIMI_K3_ALIAS) and muse family.
    for (const id of ["deepseek-flash", "deepseek-v4.1-flash", "step-3.7-flash", "minimax-m3", "mimo-v3", "mimo-v2.5", "longcat-2.0", "qwen3.8", "glm-5.3-flash", "gpt-5.6", "gpt-6-astra", "k3", "muse-spark"]) {
      expect(inferInputModalities(id)).toContain("IMAGE");
    }
    // Text-only models without visionInput(): hy3/hy4, qwen3.7/3.8-max, glm-5.2/5.3 base.
    for (const id of ["hy3", "hy4", "qwen3.8-max", "qwen3.7-max", "glm-5.2", "glm-5.3"]) {
      expect(inferInputModalities(id)).not.toContain("IMAGE");
    }
  });
});

describe("preset providers (matching APP)", () => {
  it("MiniMax (Claude) / MIMO (OpenAI) registered with APP baseUrls; MaruCode sponsor excluded", () => {
    const byId = new Map(defaultProviders().map((p) => [p.id, p]));
    const minimax = byId.get("b4deabea-20fb-4101-a74c-65679c7e4754");
    expect(minimax?.name).toBe("MiniMax");
    expect(minimax?.type).toBe("claude");
    expect(minimax?.baseUrl).toBe("https://api.minimaxi.com/anthropic/v1");
    const mimo = byId.get("a2bafe83-eaf8-47bf-a8c7-3dd82d89f637");
    expect(mimo?.name).toBe("MIMO");
    expect(mimo?.type).toBe("openai");
    expect(mimo?.baseUrl).toBe("https://api.xiaomimimo.com/v1");
    // MaruCode (afbc54ad-...) is an APP sponsor entry, intentionally excluded.
    expect(byId.has("afbc54ad-807e-4455-9594-7d7a546356ad")).toBe(true);
    // Both participate in preset ordering (finite rank).
    expect(builtinProviderRank(minimax!)).toBeLessThan(Number.MAX_SAFE_INTEGER);
    expect(builtinProviderRank(mimo!)).toBeLessThan(Number.MAX_SAFE_INTEGER);
  });

  it("Tencent Hunyuan default baseUrl migrated to TokenHub (APP 2.5.5 parity)", () => {
    const hunyuan = defaultProviders().find((p) => p.id === "ef5d149b-8e34-404b-818c-6ec242e5c3c5");
    expect(hunyuan?.baseUrl).toBe("https://tokenhub.tencentmaas.com/v1");
  });

  it("RikkaHub is in default set (matching APP full list)", () => {
    const RID = "a8d2d463-e8c0-41f2-b89e-f5eb8e716cce";
    expect(defaultProviders().some((p) => p.id === RID)).toBe(true);
    expect(SUNSET_PROVIDER_IDS.has(RID)).toBe(false);
    // Still participates in builtin ordering (< MAX_SAFE_INTEGER).
    expect(builtinProviderRank({ id: RID } as any)).toBeLessThan(Number.MAX_SAFE_INTEGER);
  });

  it("SUNSET providers do not remain in default providers", () => {
    const ids = new Set(defaultProviders().map((p) => p.id));
    for (const sunsetId of SUNSET_PROVIDER_IDS) {
      expect(ids.has(sunsetId)).toBe(false);
    }
  });
});

// Ledger §7.4 session identity headers (matching Android configureSessionHeaders). Behavior lock:
// optional per-host injection without overriding explicit user headers; shared by both
// applyRequestHeaders and applyModelRequestHeaders.
// applySessionHeaders only reads baseUrl.
describe("session identity headers (§7.4)", () => {
  const assistant = {} as any;
  const model = {} as any;
  const at = (baseUrl: string) => ({ baseUrl }) as any;

  it("injects conversationId when present; falls back to random UUID when missing/empty (#1902)", () => {
    const withId = applyRequestHeaders({}, assistant, at("https://api.openai.com/v1"), model, "conv-123");
    expect(withId["X-Session-ID"]).toBe("conv-123");

    const noArg = applyRequestHeaders({}, assistant, at("https://api.openai.com/v1"), model);
    expect(noArg["X-Session-ID"]).toMatch(/^[0-9a-f-]{36}$/);
    const empty = applyRequestHeaders({}, assistant, at("https://api.openai.com/v1"), model, "");
    expect(empty["X-Session-ID"]).toMatch(/^[0-9a-f-]{36}$/);
    // Fallback ID is unique per call (not cached) and distinct from explicit values.
    expect(noArg["X-Session-ID"]).not.toBe(empty["X-Session-ID"]);
  });

  it("opencode.ai x-opencode-session also uses random fallback when omitted (connectivity/OCR)", () => {
    // OpenCode Zen requires this header (#1902) even for auxiliary calls without conversationId.
    const oc = applyModelRequestHeaders({}, at("https://opencode.ai/zen/v1"), model);
    expect(oc["x-opencode-session"]).toMatch(/^[0-9a-f-]{36}$/);
    // Both headers share the same value (matching Android).
    expect(oc["x-opencode-session"]).toBe(oc["X-Session-ID"]);
  });

  it("adds x-opencode-session for opencode.ai only", () => {
    const oc = applyModelRequestHeaders({}, at("https://opencode.ai/zen/v1"), model, "conv-9");
    expect(oc["X-Session-ID"]).toBe("conv-9");
    expect(oc["x-opencode-session"]).toBe("conv-9");

    const plain = applyModelRequestHeaders({}, at("https://api.openai.com/v1"), model, "conv-9");
    expect(plain["X-Session-ID"]).toBe("conv-9");
    expect("x-opencode-session" in plain).toBe(false);
  });

  it("explicit user custom headers win (??=) over session headers", () => {
    const withCustom = applyRequestHeaders(
      { "X-Session-ID": "user-set" },
      assistant,
      at("https://api.openai.com/v1"),
      model,
      "conv-123",
    );
    expect(withCustom["X-Session-ID"]).toBe("user-set");
  });

  it("both aggregation functions share injection point: pi engine matches chat stream", () => {
    const viaModel = applyModelRequestHeaders({}, at("https://api.deepseek.com/v1"), model, "conv-x");
    const viaRequest = applyRequestHeaders({}, assistant, at("https://api.deepseek.com/v1"), model, "conv-x");
    expect(viaModel["X-Session-ID"]).toBe("conv-x");
    expect(viaRequest["X-Session-ID"]).toBe("conv-x");
  });

  it("host-specific headers do not regress: openrouter X-Title/HTTP-Referer, aihubmix APP-Code", () => {
    const or = applyRequestHeaders({}, assistant, at("https://openrouter.ai/api/v1"), model, "c1");
    expect(or["X-Title"]).toBe("RikkaHub");
    expect(or["HTTP-Referer"]).toBe("https://rikka-ai.com");
    expect(or["X-Session-ID"]).toBe("c1");
    const aih = applyModelRequestHeaders({}, at("https://aihubmix.com/v1"), model, "c2");
    expect(aih["APP-Code"]).toBe("DKHA9468");
    expect(aih["X-Session-ID"]).toBe("c2");
  });
});

// Provider-level custom headers (APP #1952 / mergeCustomHeaders): 3-tier chain provider < assistant
// < model; higher tier wins; blank names silently dropped.
describe("provider-level custom headers (3-tier chain)", () => {
  const at = (baseUrl: string, customHeaders?: unknown) => ({ baseUrl, customHeaders }) as any;
  const headers = (list: Array<[string, string]>) => list.map(([name, value]) => ({ name, value }));

  it("provider headers alone are sent when assistant/model headers are absent", () => {
    const out = applyRequestHeaders({}, {} as any, at("https://api.openai.com/v1", headers([["X-Trace", "t1"]])), {} as any);
    expect(out["X-Trace"]).toBe("t1");
  });

  it("3-tier precedence: model overrides assistant overrides provider", () => {
    const out = applyRequestHeaders(
      {},
      { customHeaders: headers([["X-Lane", "assistant"], ["X-Only-Assistant", "a"]]) } as any,
      at("https://api.openai.com/v1", headers([["X-Lane", "provider"]])),
      { customHeaders: headers([["X-Lane", "model"]]) } as any,
    );
    expect(out["X-Lane"]).toBe("model");
    expect(out["X-Only-Assistant"]).toBe("a");
  });

  it("applyModelRequestHeaders (pi/image/auxiliary) also applies provider < model", () => {
    const out = applyModelRequestHeaders(
      {},
      at("https://api.deepseek.com/v1", headers([["X-Deep", "provider"], ["X-Shared", "provider"]])),
      { customHeaders: headers([["X-Shared", "model"]]) } as any,
    );
    expect(out["X-Deep"]).toBe("provider");
    expect(out["X-Shared"]).toBe("model");
  });

  it("drops blank header names and handles undefined fields safely", () => {
    const out = applyRequestHeaders(
      {},
      {} as any,
      at("https://api.openai.com/v1", [{ value: "v" }, { name: "  ", value: "v" }, { name: "X-Ok" }]),
      {} as any,
    );
    expect(out["X-Ok"]).toBe("");
    expect(Object.keys(out).every((key) => key.trim().length > 0)).toBe(true);
  });
});

describe("subscription preset rows (§6.1) + flow metadata", () => {
  it("Claude subscription follows Anthropic preset with chatCapable:false (workspace only, §6 decision 2)", () => {
    const providers = defaultProviders();
    const anchor = providers.findIndex((p) => p.id === "b2c7e1a4-9f3d-4a6e-8c1b-5d7f9e2a3b14");
    const claudeSub = providers[anchor + 1];
    expect(claudeSub?.id).toBe("d4f86913-80d5-45e4-84ea-3e652ac63cda");
    expect(claudeSub?.authMode).toBe("oauth");
    expect(claudeSub?.type).toBe("claude");
    // flow metadata is the single source for frontend filtering and gating: anthropic is workspace-only.
    const { OAUTH_FLOWS } = require("./auth/flows");
    expect(OAUTH_FLOWS.anthropic.chatCapable).toBe(false);
    for (const flowId of ["openai-codex", "kimi-coding", "github-copilot", "xai"]) {
      expect(OAUTH_FLOWS[flowId].chatCapable ?? true).toBe(true);
    }
  });
});
