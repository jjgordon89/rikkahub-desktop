// media/asr.test.ts — Cross-platform fidelity for ASR normalization (backup C4).
// Contract: Android has 5 ASR providers (openai_realtime/dashscope/volcengine/mimo/step), while PC implements
// only the first 3. normalizeAsrProviders must preserve unimplemented discriminators like mimo/step verbatim
// instead of collapsing them to openai_realtime, so Android->PC->Android round-trips do not silently drop
// MiMo/Step ASR configs. isPcKnownAsrType is the single check for whether PC can consume a provider.
import { describe, expect, test } from "bun:test";

import { PC_KNOWN_ASR_TYPES } from "../foundation/types";
import { isPcKnownAsrType, normalizeAsrProviders } from "./asr";

describe("normalizeAsrProviders cross-platform fidelity (backup C4)", () => {
  test("applies default templates for the 3 PC-supported providers", () => {
    const list = normalizeAsrProviders([
      { type: "dashscope", id: "d1", name: "D", apiKey: "k" },
    ]);
    const d = list.find((p) => p.id === "d1");
    expect(d?.type).toBe("dashscope");
    expect(d?.websocketUrl).toContain("dashscope"); // Applied dashscope default template
  });

  test("preserves mimo/step (Android-only, unimplemented on PC) discriminators instead of collapsing to openai_realtime", () => {
    const list = normalizeAsrProviders([
      { type: "mimo", id: "m1", name: "MiMo ASR", apiKey: "k", baseUrl: "https://api.xiaomimimo.com/v1", model: "mimo-v2.5-asr" },
      { type: "step", id: "s1", name: "Step ASR", apiKey: "k", baseUrl: "https://api.stepfun.com", model: "stepaudio-2.5-asr" },
    ]);
    const mimo = list.find((p) => p.id === "m1");
    const step = list.find((p) => p.id === "s1");
    expect(mimo?.type).toBe("mimo");
    expect(step?.type).toBe("step");
    // Unimplemented types do not get the OpenAI default template; fields pass through verbatim for Android.
    expect(mimo?.websocketUrl).toBe("");
    expect((mimo as unknown as Record<string, unknown>)?.model).toBe("mimo-v2.5-asr");
  });

  test("fills skeleton id when missing on unknown type and falls back name to type string", () => {
    const list = normalizeAsrProviders([{ type: "mimo", apiKey: "k" } as any]);
    const item = list.find((p) => p.type === "mimo");
    expect(item).toBeTruthy();
    expect(typeof item!.id).toBe("string");
    expect(item!.id.length).toBeGreaterThan(0);
    expect(item!.name).toBe("mimo");
  });

  test("falls back dirty data missing type to openai_realtime (crash guard)", () => {
    const list = normalizeAsrProviders([{ id: "x1", name: "X", apiKey: "k" } as any]);
    expect(list.find((p) => p.id === "x1")?.type).toBe("openai_realtime");
  });
});

describe("isPcKnownAsrType (single source for consumer-side degradation)", () => {
  test("returns true for the 3 PC-supported providers and false for mimo/step/unknown", () => {
    for (const t of PC_KNOWN_ASR_TYPES) expect(isPcKnownAsrType(t)).toBe(true);
    expect(isPcKnownAsrType("mimo")).toBe(false);
    expect(isPcKnownAsrType("step")).toBe(false);
    expect(isPcKnownAsrType("bogus")).toBe(false);
    expect(isPcKnownAsrType(undefined)).toBe(false);
  });
});
