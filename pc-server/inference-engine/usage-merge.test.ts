// Regression tests for multi-dialect cached token parsing and usage merge semantics (overwrite only when > 0).
import { describe, expect, test } from "bun:test";
import { appendUsageFromRaw } from "./providers";
import { mergeTokenUsage } from "./tool-loop";
import { message } from "../foundation/utils";

function usageOf(raw: Record<string, unknown>) {
  const msg = message("ASSISTANT", []);
  appendUsageFromRaw(msg, { usage: raw });
  return msg.usage as Record<string, number>;
}

describe("appendUsageFromRaw dialect parsing", () => {
  test("OpenAI nested prompt_tokens_details.cached_tokens", () => {
    const usage = usageOf({ prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 64 } });
    expect(usage.cachedTokens).toBe(64);
    expect(usage.promptTokens).toBe(100);
  });

  test("Responses API nested input_tokens_details.cached_tokens", () => {
    const usage = usageOf({ input_tokens: 200, output_tokens: 20, input_tokens_details: { cached_tokens: 128 } });
    expect(usage.cachedTokens).toBe(128);
  });

  test("Moonshot top-level cached_tokens", () => {
    const usage = usageOf({ prompt_tokens: 50, completion_tokens: 5, cached_tokens: 30 });
    expect(usage.cachedTokens).toBe(30);
  });

  test("DeepSeek prompt_cache_hit_tokens", () => {
    const usage = usageOf({ prompt_tokens: 19239, completion_tokens: 500, prompt_cache_hit_tokens: 14976 });
    expect(usage.cachedTokens).toBe(14976);
  });

  test("defaults to 0 when no cache field is present", () => {
    expect(usageOf({ prompt_tokens: 10, completion_tokens: 1 }).cachedTokens).toBe(0);
  });
});

describe("usage merge semantics (overwrite only when > 0)", () => {
  test("trailing event missing cache field does not zero known cachedTokens", () => {
    const msg = message("ASSISTANT", []);
    appendUsageFromRaw(msg, { usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 80 } } });
    appendUsageFromRaw(msg, { usage: { prompt_tokens: 100, completion_tokens: 42 } });
    const usage = msg.usage as Record<string, number>;
    expect(usage.cachedTokens).toBe(80);
    expect(usage.completionTokens).toBe(42);
  });

  test("mergeTokenUsage preserves old value when incoming is 0 and overwrites when > 0", () => {
    const prev = { promptTokens: 100, completionTokens: 10, totalTokens: 110, cachedTokens: 64 };
    const next = { promptTokens: 200, completionTokens: 0, totalTokens: 0, cachedTokens: 0 };
    expect(mergeTokenUsage(prev, next)).toEqual({ promptTokens: 200, completionTokens: 10, totalTokens: 110, cachedTokens: 64 });
  });

  test("mergeTokenUsage preserves contextLimit from previous usage", () => {
    const prev = { promptTokens: 1, completionTokens: 1, totalTokens: 2, cachedTokens: 0, contextLimit: 128000 };
    const next = { promptTokens: 5, completionTokens: 2, totalTokens: 7, cachedTokens: 3 };
    expect((mergeTokenUsage(prev, next) as Record<string, number>).contextLimit).toBe(128000);
  });

  test("mergeTokenUsage returns the other side when one side is empty", () => {
    const only = { promptTokens: 1, completionTokens: 2, totalTokens: 3, cachedTokens: 0 };
    expect(mergeTokenUsage(null, only)).toEqual(only);
    expect(mergeTokenUsage(only, null)).toEqual(only);
  });

  test("mergeTokenUsage updates cumulative generationMs, preserves on missing, omits when zero", () => {
    const base = { promptTokens: 1, completionTokens: 2, totalTokens: 3, cachedTokens: 0 };
    // Cumulative value grows each round -> overwrite.
    const merged = mergeTokenUsage({ ...base, generationMs: 1200 }, { ...base, generationMs: 3400 });
    expect((merged as Record<string, number>).generationMs).toBe(3400);
    // Missing generationMs in trailing event preserves known value.
    const kept = mergeTokenUsage({ ...base, generationMs: 1200 }, { ...base });
    expect((kept as Record<string, number>).generationMs).toBe(1200);
    // Omit field when both sides lack it.
    expect("generationMs" in (mergeTokenUsage({ ...base }, { ...base }) as object)).toBe(false);
  });
});

describe("ensureUsage estimation fallback with duration-only payload", () => {
  test("zero-token payload with generationMs still triggers estimation while preserving duration", async () => {
    const { ensureUsage } = await import("../conversations/helpers");
    const msg = message("ASSISTANT", [{ type: "text", text: "This is a sample assistant reply for token estimation" }]);
    msg.usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0, generationMs: 500 };
    ensureUsage(msg);
    const usage = msg.usage as Record<string, unknown>;
    expect(usage.estimated).toBe(true);
    expect(Number(usage.completionTokens)).toBeGreaterThan(0);
    expect(usage.generationMs).toBe(500);
  });

  test("keeps reported token counts untouched when non-zero", async () => {
    const { ensureUsage } = await import("../conversations/helpers");
    const msg = message("ASSISTANT", [{ type: "text", text: "text" }]);
    msg.usage = { promptTokens: 10, completionTokens: 20, totalTokens: 30, cachedTokens: 0, generationMs: 800 };
    ensureUsage(msg);
    expect(msg.usage).toMatchObject({ promptTokens: 10, completionTokens: 20, generationMs: 800 });
    expect((msg.usage as Record<string, unknown>).estimated).toBeUndefined();
  });

  test("field-level fallback: keeps real promptTokens and estimates missing completionTokens", async () => {
    // Some Anthropic-compatible endpoints report only input_tokens with output_tokens=0.
    const { ensureUsage } = await import("../conversations/helpers");
    const { estimateTokens } = await import("../foundation/utils");
    const text = "Early autumn morning, the mist has not yet cleared. ".repeat(30);
    const msg = message("ASSISTANT", [{ type: "text", text }]);
    msg.usage = { promptTokens: 106, completionTokens: 0, totalTokens: 106, cachedTokens: 3, generationMs: 12800 };
    ensureUsage(msg);
    const usage = msg.usage as Record<string, unknown>;
    expect(usage.promptTokens).toBe(106); // keep real value
    expect(Number(usage.completionTokens)).toBe(estimateTokens(text)); // estimate missing side
    expect(usage.cachedTokens).toBe(3); // keep cachedTokens
    expect(usage.generationMs).toBe(12800); // keep generationMs
    expect(usage.estimated).toBe(true); // mark as estimated
    expect(Number(usage.totalTokens)).toBe(106 + estimateTokens(text));
  });

  test("treats residual completionTokens=1 from message_start as missing and estimates", async () => {
    // Anthropic message_start emits output_tokens=1; treat residual 1 as missing when delta omits usage.
    const { ensureUsage } = await import("../conversations/helpers");
    const { estimateTokens } = await import("../foundation/utils");
    const text = "Long assistant reply body, far exceeding a single token. ".repeat(40);
    const msg = message("ASSISTANT", [{ type: "text", text }]);
    msg.usage = { promptTokens: 3200, completionTokens: 1, totalTokens: 3201, cachedTokens: 0, generationMs: 21000 };
    ensureUsage(msg);
    const usage = msg.usage as Record<string, unknown>;
    expect(usage.promptTokens).toBe(3200); // keep real input
    expect(Number(usage.completionTokens)).toBe(estimateTokens(text)); // residual 1 replaced by estimate
    expect(usage.generationMs).toBe(21000);
    expect(usage.estimated).toBe(true);
  });

  test("reasoning model estimation includes both body text and reasoning", async () => {
    // Include both text and reasoning tokens so reasoning-heavy models are not under-estimated.
    const { ensureUsage } = await import("../conversations/helpers");
    const { estimateTokens } = await import("../foundation/utils");
    const reasoning = "Step-by-step reasoning with intermediate calculations and self-checks. ".repeat(80);
    const text = "Short conclusion.";
    const msg = message("ASSISTANT", [
      { type: "reasoning", reasoning },
      { type: "text", text },
    ]);
    ensureUsage(msg);
    const completionTokens = Number((msg.usage as Record<string, unknown>).completionTokens);
    expect(completionTokens).toBe(estimateTokens(text) + estimateTokens(reasoning));
    expect(completionTokens).toBeGreaterThan(estimateTokens(text));
  });
});
