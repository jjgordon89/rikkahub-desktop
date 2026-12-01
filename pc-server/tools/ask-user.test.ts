// tools/ask-user.test.ts — Tests for ask_user normalization, answer merging, and serialization contract.
import { describe, expect, test } from "bun:test";
import {
  ASK_USER_MAX_QUESTIONS,
  buildAskUserAnswerMap,
  buildAskUserPending,
  mergeAskUserAnswer,
  normalizeAskUserQuestions,
  parseAskUserAnswer,
  serializeAskUserAnswer,
  type AskUserQuestion,
} from "./ask-user";

describe("normalizeAskUserQuestions — normalization and clamping", () => {
  test("defaults invalid/missing selection_type to text while keeping valid values", () => {
    const result = normalizeAskUserQuestions([
      { id: "a", question: "Q1" },
      { id: "b", question: "Q2", selection_type: "bogus" },
      { id: "c", question: "Q3", selection_type: "multi" },
    ]);
    expect("questions" in result && result.questions.map((q) => q.selectionType)).toEqual([
      "text",
      "text",
      "multi",
    ]);
    const single = normalizeAskUserQuestions([{ id: "d", question: "Q4", selection_type: "single" }]);
    expect("questions" in single && single.questions[0]?.selectionType).toBe("single");
  });

  test("drops malformed items missing id/question and filters blank options", () => {
    const result = normalizeAskUserQuestions([
      { id: "", question: "no id" },
      { id: "ok", question: "  " },
      { id: "good", question: "real", options: ["A", "", "  ", "B", 5, null] },
      "not-an-object",
      null,
    ]);
    expect("questions" in result && result.questions).toEqual([
      { id: "good", question: "real", selectionType: "text", options: ["A", "B"] },
    ]);
  });

  test("returns error when zero valid questions or exceeding limit", () => {
    expect("error" in normalizeAskUserQuestions([])).toBe(true);
    expect("error" in normalizeAskUserQuestions([{ id: "x" }])).toBe(true);
    const tooMany = Array.from({ length: ASK_USER_MAX_QUESTIONS + 1 }, (_, i) => ({
      id: `q${i}`,
      question: `Q${i}`,
    }));
    expect("error" in normalizeAskUserQuestions(tooMany)).toBe(true);
    expect("questions" in normalizeAskUserQuestions(tooMany.slice(0, ASK_USER_MAX_QUESTIONS))).toBe(true);
  });

  test("accepts string array options for legacy/mobile compatibility", () => {
    const result = normalizeAskUserQuestions([
      { id: "a", question: "pick", selection_type: "single", options: ["x", "y"] },
    ]);
    expect("questions" in result && result.questions[0]?.options).toEqual(["x", "y"]);
  });
});

describe("mergeAskUserAnswer / buildAskUserAnswerMap — answer merging", () => {
  test("multi joins selected options and trailing custom text with commas", () => {
    expect(mergeAskUserAnswer("multi", ["A", "B"], "extra note")).toBe("A, B, extra note");
    expect(mergeAskUserAnswer("multi", ["A"], "")).toBe("A");
    expect(mergeAskUserAnswer("multi", [], "custom only")).toBe("custom only");
  });

  test("text/single uses custom text and falls back to first selected option when empty", () => {
    expect(mergeAskUserAnswer("text", [], "free response")).toBe("free response");
    expect(mergeAskUserAnswer("single", ["Option A"], "Option A")).toBe("Option A");
    expect(mergeAskUserAnswer("single", ["Option A"], "")).toBe("Option A");
  });

  test("buildAskUserAnswerMap maps per question and defaults missing drafts to empty string", () => {
    const questions: AskUserQuestion[] = [
      { id: "s", question: "Single", selectionType: "single", options: ["Yes", "No"] },
      { id: "m", question: "Multi", selectionType: "multi", options: ["Opt1", "Opt2"] },
      { id: "t", question: "Text", selectionType: "text", options: [] },
    ];
    const map = buildAskUserAnswerMap(questions, {
      s: { selected: [], customText: "Yes" },
      m: { selected: ["Opt1", "Opt2"], customText: "Opt3" },
      // t unanswered
    });
    expect(map).toEqual({ s: "Yes", m: "Opt1, Opt2, Opt3", t: "" });
  });
});

describe("serialize/parse — flat contract and tolerance", () => {
  test("round-trip serializes flat {answers:{qid:string}} and parses back", () => {
    const map = { q1: "A", q2: "x, y, custom" };
    expect(parseAskUserAnswer(serializeAskUserAnswer(map))).toEqual(map);
    expect(serializeAskUserAnswer(map)).toBe('{"answers":{"q1":"A","q2":"x, y, custom"}}');
  });

  test("parse returns empty map for invalid JSON or non-object answers", () => {
    expect(parseAskUserAnswer("not json")).toEqual({});
    expect(parseAskUserAnswer('{"answers":"nope"}')).toEqual({});
    expect(parseAskUserAnswer("[]")).toEqual({});
    expect(parseAskUserAnswer("")).toEqual({});
  });

  test("parse joins array values defensively", () => {
    expect(parseAskUserAnswer('{"answers":{"q1":"A","q2":["a","b"],"q3":5}}')).toEqual({
      q1: "A",
      q2: "a, b",
    });
  });
});

describe("buildAskUserPending — chat engine pending sentinel", () => {
  test("returns pending sentinel with normalized questions for valid input", () => {
    const pending = buildAskUserPending({
      questions: [{ id: "a", question: "Q", selection_type: "multi", options: ["x"] }],
    });
    expect("pending" in pending && pending.pending).toBe(true);
    expect("questions" in pending && pending.questions[0]?.selectionType).toBe("multi");
    expect("note" in pending && typeof pending.note).toBe("string");
  });

  test("returns error for invalid input", () => {
    expect("error" in buildAskUserPending({ questions: [] })).toBe(true);
    expect("error" in buildAskUserPending({})).toBe(true);
  });
});
