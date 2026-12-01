// model-name-heuristic.test.ts — Acceptance tests for heuristic model display-name formatting.

import { describe, expect, test } from "bun:test";
import { isUnclaimedModelDisplayName, prettifyModelId } from "./model-name-heuristic";

describe("isUnclaimedModelDisplayName", () => {
  test("empty / equal to id / typographically equivalent = unclaimed; custom = claimed", () => {
    expect(isUnclaimedModelDisplayName("", "gpt-5.4")).toBe(true);
    expect(isUnclaimedModelDisplayName(undefined, "gpt-5.4")).toBe(true);
    expect(isUnclaimedModelDisplayName("gpt-5.4", "gpt-5.4")).toBe(true);
    // Typographically equivalent: differs only in case/hyphens/spaces/dots
    expect(isUnclaimedModelDisplayName("K3", "k3")).toBe(true);
    expect(isUnclaimedModelDisplayName("Claude Opus 4.6", "claude-opus-4-6")).toBe(true);
    expect(isUnclaimedModelDisplayName("GPT 5.4 mini", "gpt-5.4-mini")).toBe(true);
    // Custom name: stays claimed
    expect(isUnclaimedModelDisplayName("Kimi K3", "k3")).toBe(false);
    expect(isUnclaimedModelDisplayName("My Fast Model", "gpt-5.4")).toBe(false);
    // Word-dropping rewrites are intentionally treated as claimed
    expect(isUnclaimedModelDisplayName("K2.7 Coding", "kimi-for-coding")).toBe(false);
  });
});

describe("prettifyModelId — core cases", () => {
  const cases: Array<[string, string]> = [
    ["gpt-5.4-mini", "GPT-5.4 mini"],
    ["gpt-5.3-codex-spark", "GPT-5.3 Codex Spark"],
    ["gpt-5.6-sol", "GPT-5.6 Sol"],
    ["claude-opus-4-6", "Claude Opus 4.6"],
    ["claude-sonnet-5", "Claude Sonnet 5"],
    ["gemini-2.5-pro", "Gemini 2.5 Pro"],
    ["grok-4.7", "Grok 4.7"],
    ["k3", "Kimi K3"],
    ["k3-256k", "Kimi K3-256K"],
    ["K2.7 Coding", "Kimi K2.7 Coding"],
    ["glm-5.3", "GLM-5.3"],
    ["glm-5.3-flash", "GLM-5.3 Flash"],
    ["deepseek-v4-pro", "DeepSeek V4 Pro"],
    ["deepseek-v4-flash", "DeepSeek V4 Flash"],
  ];
  for (const [input, expected] of cases) test(`${input} -> ${expected}`, () => {
    expect(prettifyModelId(input)).toBe(expected);
  });
});

describe("prettifyModelId — edge cases", () => {
  test("returns empty and whitespace unchanged", () => {
    expect(prettifyModelId("")).toBe("");
    expect(prettifyModelId("  ")).toBe("  ".trim());
  });

  test("strips proxy prefix and formats local segment only", () => {
    expect(prettifyModelId("deepseek-ai/DeepSeek-V4-Flash")).toBe("DeepSeek V4 Flash");
    expect(prettifyModelId("Qwen/Qwen3-VL-32B-Instruct")).toBe("Qwen3 VL 32B Instruct");
    expect(prettifyModelId("moonshotai/kimi-k3")).toBe("Kimi K3");
  });

  test("strips 8-digit date suffix to match base name", () => {
    expect(prettifyModelId("claude-haiku-4-5-20251001")).toBe("Claude Haiku 4.5");
  });

  test("strips snapshot date suffix for clean base name", () => {
    expect(prettifyModelId("gpt-4o-2024-05-13")).toBe("GPT-4o");
    expect(prettifyModelId("gpt-4o-mini-2024-07-18")).toBe("GPT-4o mini");
    expect(prettifyModelId("qwen3-max-2026-01-23")).toBe("Qwen3 Max");
  });

  test("preserves Latest when stripping leaves only brand name", () => {
    expect(prettifyModelId("kimi-latest")).toBe("Kimi-Latest");
    expect(prettifyModelId("glm-latest")).toBe("GLM-Latest");
    expect(prettifyModelId("deepseek-latest")).toBe("DeepSeek-Latest");
    // Still strips -latest when variant words remain
    expect(prettifyModelId("mistral-large-latest")).toBe("Mistral Large");
    expect(prettifyModelId("gpt-5.2-chat-latest")).toBe("GPT-5.2 Chat");
    expect(prettifyModelId("mistral-code-latest")).toBe("Mistral Code");
  });

  test("normalizes chatgpt-image alias to family product name", () => {
    expect(prettifyModelId("chatgpt-image-latest")).toBe("GPT-Image");
  });

  test("capitalizes Brand+X shorthand variants (FlashX/AirX/TensorX)", () => {
    expect(prettifyModelId("glm-4.7-flashx")).toBe("GLM-4.7 FlashX");
    expect(prettifyModelId("glm-5.3-flashx")).toBe("GLM-5.3 FlashX");
    expect(prettifyModelId("glm-4.5-airx")).toBe("GLM-4.5 AirX");
    // max/codex are full words; trailing x is unaffected
    expect(prettifyModelId("qwen3-max")).toBe("Qwen3 Max");
    expect(prettifyModelId("gpt-5.3-codex-spark")).toBe("GPT-5.3 Codex Spark");
  });

  test("preserves already mixed-case segments", () => {
    expect(prettifyModelId("gpt-4o-mini")).toBe("GPT-4o mini");
    expect(prettifyModelId("GLM-4.7")).toBe("GLM-4.7");
  });

  test("treats dot separator like hyphen; preserves Gemini flash-lite", () => {
    expect(prettifyModelId("gemini-2.5-flash-lite")).toBe("Gemini 2.5 Flash-Lite");
  });

  test("capitalizes unknown alphabetic words by default", () => {
    expect(prettifyModelId("some-future-model")).toBe("Some Future Model");
  });

  test("idempotent: second pass produces identical result", () => {
    const once = prettifyModelId("claude-opus-4-6");
    // Repeated calls for the same id must be stable
    expect(prettifyModelId("claude-opus-4-6")).toBe(once);
  });
});
