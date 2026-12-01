// Injection system unit tests (5.5 test coverage).
// Message templates, regex transforms, and <think> tag extraction are Android-aligned user pipelines.
// Contract: invalid regexes are silently ignored (matching Android), visualOnly is excluded from send-side
// transforms, and <think> tags are split into reasoning parts on output.
import { describe, expect, test } from "bun:test";

import {
  applyInputRegexTransformParts,
  applyMessageTemplateToParts,
  applyOutputTransforms,
  applyRegexesToText,
  renderAssistantMessageTemplate,
} from "./index";
import { message } from "../foundation/utils";
import type { Assistant } from "../foundation/types";

function assistantWith(regexes: unknown[]): Assistant {
  return { regexes } as unknown as Assistant;
}

describe("renderAssistantMessageTemplate", () => {
  test("replaces message and role (lowercased), empty template falls back to {{ message }}", () => {
    expect(renderAssistantMessageTemplate("[{{ role }}] {{ message }}", "hi", "USER")).toBe("[user] hi");
    expect(renderAssistantMessageTemplate("", "hi", "USER")).toBe("hi");
  });
});

describe("applyMessageTemplateToParts", () => {
  test("wraps only text parts and preserves other parts as-is", () => {
    const out = applyMessageTemplateToParts(
      [{ type: "text", text: "hello" }, { type: "image", url: "u" }],
      "user",
      "<{{ message }}>",
    );
    expect(out[0]).toEqual({ type: "text", text: "<hello>" });
    expect(out[1]).toEqual({ type: "image", url: "u" });
  });
});

describe("applyRegexesToText", () => {
  test("global replacement with multiple regexes applied in order", () => {
    const regexes = [
      { findRegex: "a", replaceString: "b" },
      { findRegex: "bb", replaceString: "c" },
    ];
    expect(applyRegexesToText("aa", regexes)).toBe("c");
  });

  test("silently skips invalid regexes (Android fault-tolerance parity)", () => {
    const regexes = [
      { findRegex: "([", replaceString: "x" },
      { findRegex: "b", replaceString: "B" },
    ];
    expect(applyRegexesToText("ab", regexes)).toBe("aB");
  });
});

describe("applyInputRegexTransformParts (USER side)", () => {
  const parts = [{ type: "text" as const, text: "foo bar" }];

  test("skips regexes with enabled=false, visualOnly=true, or scope without USER", () => {
    const noop = assistantWith([
      { findRegex: "foo", replaceString: "X", enabled: false, affectingScope: ["USER"] },
      { findRegex: "foo", replaceString: "X", visualOnly: true, affectingScope: ["USER"] },
      { findRegex: "foo", replaceString: "X", affectingScope: ["ASSISTANT"] },
    ]);
    expect(applyInputRegexTransformParts(parts, noop)).toEqual(parts);
  });

  test("applies regexes matching USER scope", () => {
    const active = assistantWith([{ findRegex: "foo", replaceString: "baz", affectingScope: ["USER"] }]);
    expect(applyInputRegexTransformParts(parts, active)).toEqual([{ type: "text", text: "baz bar" }]);
  });
});

describe("applyOutputTransforms (ASSISTANT output side)", () => {
  test("extracts <think> tags into reasoning part while keeping body text", () => {
    const msg = message("ASSISTANT", [{ type: "text", text: "<think>plan</think>answer" }]);
    applyOutputTransforms(msg, assistantWith([]));
    expect(msg.parts).toHaveLength(2);
    expect(msg.parts[0]).toMatchObject({ type: "reasoning", reasoning: "plan" });
    expect(msg.parts[1]).toMatchObject({ type: "text", text: "answer" });
  });

  test("extracts unclosed <think> tags (streaming truncation tolerance)", () => {
    const msg = message("ASSISTANT", [{ type: "text", text: "<think>half" }]);
    applyOutputTransforms(msg, assistantWith([]));
    expect(msg.parts).toHaveLength(1);
    expect(msg.parts[0]).toMatchObject({ type: "reasoning", reasoning: "half" });
  });

  test("ASSISTANT scope regexes apply to both text and reasoning", () => {
    const msg = message("ASSISTANT", [
      { type: "reasoning", reasoning: "secret plan" },
      { type: "text", text: "secret answer" },
    ]);
    applyOutputTransforms(msg, assistantWith([
      { findRegex: "secret", replaceString: "[redacted]", affectingScope: ["ASSISTANT"] },
    ]));
    expect(msg.parts[0]).toMatchObject({ reasoning: "[redacted] plan" });
    expect(msg.parts[1]).toMatchObject({ text: "[redacted] answer" });
  });

  test("does not extract think tags on non-ASSISTANT messages", () => {
    const msg = message("USER", [{ type: "text", text: "<think>x</think>y" }]);
    applyOutputTransforms(msg, assistantWith([]));
    expect(msg.parts).toEqual([{ type: "text", text: "<think>x</think>y" }]);
  });
});
