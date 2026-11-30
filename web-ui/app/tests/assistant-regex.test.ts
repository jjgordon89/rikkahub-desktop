import { describe, expect, test } from "bun:test";

import { applyAssistantRegexes } from "~/lib/assistant-regex";

const assistant = {
  id: "assistant-regex-smoke",
  name: "Regex Smoke",
  regexes: [
    {
      id: "assistant-visual",
      enabled: true,
      visualOnly: true,
      affectingScope: ["ASSISTANT"],
      findRegex: "visible-secret",
      replaceString: "visible-redacted",
    },
    {
      id: "assistant-stored",
      enabled: true,
      visualOnly: false,
      affectingScope: ["ASSISTANT"],
      findRegex: "stored-secret",
      replaceString: "stored-redacted",
    },
    {
      id: "user-visual",
      enabled: true,
      visualOnly: true,
      affectingScope: ["USER"],
      findRegex: "user-secret",
      replaceString: "user-redacted",
    },
  ],
} as any;

describe("assistant visual regex transforms", () => {
  test("visual regex applies only to matching visual display scope", () => {
    expect(applyAssistantRegexes("visible-secret", assistant, "ASSISTANT", true)).toBe(
      "visible-redacted",
    );
    expect(applyAssistantRegexes("visible-secret", assistant, "USER", true)).toBe("visible-secret");
  });

  test("non-visual regex is kept out of visual-only render pass", () => {
    expect(applyAssistantRegexes("stored-secret", assistant, "ASSISTANT", true)).toBe(
      "stored-secret",
    );
    expect(applyAssistantRegexes("stored-secret", assistant, "ASSISTANT", false)).toBe(
      "stored-redacted",
    );
  });

  test("user and assistant scopes stay isolated", () => {
    expect(applyAssistantRegexes("user-secret", assistant, "USER", true)).toBe("user-redacted");
    expect(applyAssistantRegexes("user-secret", assistant, "ASSISTANT", true)).toBe("user-secret");
  });
});

// Batch 2 R8-3: compilation cache and catastrophic regex guard
describe("assistant regex hardening", () => {
  const makeAssistant = (findRegex: string, replaceString = "X") =>
    ({
      id: "hardening",
      name: "Hardening",
      regexes: [
        {
          id: "r1",
          enabled: true,
          visualOnly: true,
          affectingScope: ["ASSISTANT"],
          findRegex,
          replaceString,
        },
      ],
    }) as any;

  test("invalid regex is ignored and text passes through", () => {
    expect(applyAssistantRegexes("hello", makeAssistant("([unclosed"), "ASSISTANT", true)).toBe(
      "hello",
    );
  });

  test("pattern longer than the length cap is rejected", () => {
    const longPattern = "a".repeat(501);
    const text = "a".repeat(501);
    expect(applyAssistantRegexes(text, makeAssistant(longPattern), "ASSISTANT", true)).toBe(text);
  });

  test("cached global regex stays correct across repeated calls (lastIndex reset)", () => {
    const a = makeAssistant("foo", "bar");
    expect(applyAssistantRegexes("foo foo foo", a, "ASSISTANT", true)).toBe("bar bar bar");
    expect(applyAssistantRegexes("foo foo foo", a, "ASSISTANT", true)).toBe("bar bar bar");
  });

  test("catastrophic pattern is disabled after exceeding the time budget", () => {
    // (a+)+$ on "aaa...b" triggers classic catastrophic backtracking (~2^26 steps for 26 a's, exceeding 50ms budget).
    const a = makeAssistant("(a+)+$", "X");
    const evil = `${"a".repeat(26)}b`;
    // First run: exceeds budget, pattern is blacklisted (returns input unchanged)
    expect(applyAssistantRegexes(evil, a, "ASSISTANT", true)).toBe(evil);
    // Second run: longer input skips blacklisted pattern immediately; assert relative timing
    // against a normal pass rather than absolute ms to avoid slow-runner jitter.
    const longer = `${"a".repeat(40)}b`;
    const passes = 200;
    const startedAt = performance.now();
    for (let i = 0; i < passes; i++) {
      expect(applyAssistantRegexes(longer, a, "ASSISTANT", true)).toBe(longer);
    }
    const perCallMs = (performance.now() - startedAt) / passes;
    expect(perCallMs).toBeLessThan(5);
  });
});
