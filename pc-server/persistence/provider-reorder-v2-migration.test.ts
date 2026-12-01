// persistence/provider-reorder-v2-migration.test.ts — 2.0.0-preview-v4 reorder + rename + delist
// behavior lock (2026-09-26). Locks 5 invariants: 1) legacy users (only 1.1.1 flag) get new order + both flags;
// 2) renames only match old default names, leaving custom names untouched; 3) SiliconFlow preserved (restored as preset 2026-10-22);
// 4) idempotent on re-run; 5) backup restore (both flags set, import.ts R4-1) preserves builtin order.

import { describe, expect, test } from "bun:test";
import { normalizeState, PROVIDER_REORDER_MIGRATION, PROVIDER_REORDER_MIGRATION_V2 } from "./state-load";

const DEEPSEEK = "f099ad5b-ef03-446d-8e78-7e36787f780b";
const NA_API = "e7a2b5c3-8f4d-4e6a-9b1c-3d5f7e8a2c04";
const ZHIPU = "3bc40dc1-b11a-46fa-863b-6306971223be";
const MOONSHOT = "d6c4d8c6-3f62-4ca9-a6f3-7ade6b15ecc3";
const KIMI_CODE = "f9622c8b-5037-4540-b875-3d301521367b"; // OAUTH_FLOWS["kimi-coding"].presetProviderId
const HUNYUAN = "ef5d149b-8e34-404b-818c-6ec242e5c3c5";
const MINIMAX = "b4deabea-20fb-4101-a74c-65679c7e4754";
const MIMO = "a2bafe83-eaf8-47bf-a8c7-3dd82d89f637";
const VERCEL = "386e0f29-8228-4512-affe-8fd8add82d88";
const COPILOT = "55bff930-76fb-47e4-a19c-6b48e201bf48"; // OAUTH_FLOWS["github-copilot"].presetProviderId
const SILICONFLOW = "56a94d29-c88b-41c5-8e09-38a7612d6cf8";

const row = (id: string, name: string, apiKey = "") => ({ id, name, apiKey }) as any;

/** Pre-v2 legacy user state: 1.1.1 flag set, providers out of order with old names (including SiliconFlow). */
function legacyState() {
  return {
    appliedMigrations: [PROVIDER_REORDER_MIGRATION],
    settings: {
      providers: [
        row(SILICONFLOW, "硅基流动"),
        row(COPILOT, "GitHub Copilot"),
        row(VERCEL, "Vercel AI Gateway"),
        row(ZHIPU, "智谱AI开放平台"),
        row(DEEPSEEK, "DeepSeek"),
        row(NA_API, "钠API"),
        row(MOONSHOT, "月之暗面"),
        row(KIMI_CODE, "Kimi Code"),
        row(HUNYUAN, "腾讯混元"),
        row(MINIMAX, "MiniMax"),
        row(MIMO, "MIMO"),
      ],
      assistants: [],
    },
  } as any;
}

describe("2.0.0-preview-v4 preset provider reorder migration", () => {
  test("legacy user gets new order + new names + both flags on startup", () => {
    const state = normalizeState(legacyState());
    const ids = state.settings.providers.map((p) => p.id);
    const idx = (id: string) => ids.indexOf(id);

    expect(idx(NA_API)).toBeLessThan(idx(DEEPSEEK));
    expect(idx(DEEPSEEK)).toBeLessThan(idx(ZHIPU));
    expect(idx(ZHIPU)).toBeLessThan(idx(MOONSHOT));
    // Kimi Code subscription anchored next to Moonshot.
    expect(idx(KIMI_CODE)).toBe(idx(MOONSHOT) + 1);
    expect(idx(HUNYUAN)).toBeLessThan(idx(MINIMAX));
    expect(idx(MINIMAX)).toBeLessThan(idx(MIMO));
    // Copilot subscription anchored next to Vercel.
    expect(state.settings.providers[idx(VERCEL) + 1]?.id).toBe(COPILOT);
    // Renames applied.
    const nameOf = (id: string) => state.settings.providers.find((p) => p.id === id)?.name;
    expect(nameOf(ZHIPU)).toBe("智谱");
    expect(nameOf(VERCEL)).toBe("Vercel");
    expect(nameOf(COPILOT)).toBe("Copilot");
    // SiliconFlow restored as preset (delist empty): preserved; new flag written without clearing old flag.
    expect(ids).toContain(SILICONFLOW);
    expect(state.appliedMigrations).toContain(PROVIDER_REORDER_MIGRATION);
    expect(state.appliedMigrations).toContain(PROVIDER_REORDER_MIGRATION_V2);
  });

  test("renames do not overwrite user-customized names", () => {
    const state = normalizeState({
      ...legacyState(),
      settings: {
        ...legacyState().settings,
        providers: [row(ZHIPU, "My Zhipu Relay"), row(VERCEL, "My Gateway"), row(COPILOT, "My Copilot")],
      },
    });
    const names = state.settings.providers.map((p) => p.name);
    expect(names).toContain("My Zhipu Relay");
    expect(names).toContain("My Gateway");
    expect(names).toContain("My Copilot");
  });

  test("SiliconFlow with configured key is preserved (credentials never silently deleted)", () => {
    const state = normalizeState({
      ...legacyState(),
      settings: {
        ...legacyState().settings,
        providers: [row(SILICONFLOW, "硅基流动", "sk-keep")],
      },
    });
    expect(state.settings.providers.some((p) => p.id === SILICONFLOW && p.apiKey === "sk-keep")).toBe(true);
  });

  test("idempotent: re-running normalize keeps order and flags unchanged", () => {
    const once = normalizeState(legacyState());
    const twice = normalizeState(structuredClone(once) as any);
    expect(twice.settings.providers.map((p) => p.id)).toEqual(once.settings.providers.map((p) => p.id));
    expect((twice.appliedMigrations ?? []).filter((m) => m === PROVIDER_REORDER_MIGRATION_V2)).toHaveLength(1);
  });

  test("backup restore (both flags set, R4-1): preserves builtin order, still heals display names", () => {
    const state = normalizeState({
      appliedMigrations: [PROVIDER_REORDER_MIGRATION, PROVIDER_REORDER_MIGRATION_V2],
      settings: {
        providers: [row(DEEPSEEK, "DeepSeek"), row(NA_API, "钠API"), row(ZHIPU, "智谱AI开放平台")],
        assistants: [],
      },
    } as any);
    const ids = state.settings.providers.map((p) => p.id);
    // Order from user backup is preserved (Na API stays after DeepSeek).
    expect(ids.indexOf(DEEPSEEK)).toBeLessThan(ids.indexOf(NA_API));
    // Display names heal unconditionally (independent of migration flags).
    expect(state.settings.providers.find((p) => p.id === ZHIPU)?.name).toBe("智谱");
  });

  test("fresh state: factory list matches final defaultProviders order", () => {
    const state = normalizeState({ settings: { providers: [], assistants: [] } as any } as any);
    expect(state.settings.providers.map((p) => p.name)).toEqual([
      "RikkaHub",
      "OpenAI",
      "Codex",
      "ChatGPT",
      "Anthropic",
      "Claude",
      "Gemini",
      "Gemini (OAuth)",
      "xAI",
      "Grok",
      "钠API",
      "DeepSeek",
      "智谱",
      "月之暗面",
      "Kimi Code",
      "阿里云百炼",
      "火山引擎",
      "腾讯混元",
      "MiniMax",
      "MIMO",
      "阶跃星辰",
      "OpenRouter",
      "Vercel",
      "Copilot",
      "AiHubMix",
      "APIMart",
      "硅基流动",
      "小马算力",
      "302.AI",
      "随想AI网关",
      "MaruCode",
      "MiniMax (Global)",
      "AckAI",
      "UnifyLLM",
    ]);
  });
});
