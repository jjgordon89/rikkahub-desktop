// lib/tts/text-filter.test.ts — Pre-TTS text filtering
// Ported from Android StringUtilsTest.kt (quotes/brackets), plus stripMarkdown,
// pipeline order (quotes before brackets), pass-through when disabled, and empty fallback.

import { describe, expect, test } from "bun:test";
import {
  extractQuotedContentAsText,
  prepareSpeechText,
  removeBracketedContent,
  stripMarkdown,
} from "./text-filter";

describe("extractQuotedContentAsText (aligned with Android StringUtilsTest)", () => {
  test("curly double quotes", () => {
    expect(extractQuotedContentAsText("He said “hello”")).toBe("hello");
  });
  test("curly single quotes", () => {
    expect(extractQuotedContentAsText("Title is ‘world’")).toBe("world");
  });
  test("ASCII double quotes", () => {
    expect(extractQuotedContentAsText('he said "hello"')).toBe("hello");
  });
  test("ASCII single quotes", () => {
    expect(extractQuotedContentAsText("title is 'world'")).toBe("world");
  });
  test("corner brackets", () => {
    expect(extractQuotedContentAsText("He said 「hello」")).toBe("hello");
  });
  test("white corner brackets", () => {
    expect(extractQuotedContentAsText("Title is 『world』")).toBe("world");
  });
  test("mixed quotes joined in order of appearance with newlines", () => {
    expect(extractQuotedContentAsText("“hello” and ‘world’")).toBe("hello\nworld");
  });
  test("whitespace-only quoted content is ignored", () => {
    expect(extractQuotedContentAsText("“” \"\" '  '")).toBeNull();
  });
  test("returns null when no quotes are present (caller falls back to original)", () => {
    expect(extractQuotedContentAsText("no quotes here")).toBeNull();
  });
});

describe("removeBracketedContent (aligned with Android StringUtilsTest)", () => {
  test("ASCII parentheses", () => {
    expect(removeBracketedContent("hello(aside)world")).toBe("helloworld");
  });
  test("fullwidth parentheses", () => {
    expect(removeBracketedContent("hello（aside）world")).toBe("helloworld");
  });
  test("multiple parentheses", () => {
    expect(removeBracketedContent("hello(note)world（remark）")).toBe("helloworld");
  });
  test("trims outer whitespace", () => {
    expect(removeBracketedContent("(aside) hello ")).toBe("hello");
  });
  test("non-greedy across bracket boundaries", () => {
    expect(removeBracketedContent("a(b)c")).toBe("ac");
  });
  test("returns null when entirely bracketed", () => {
    expect(removeBracketedContent("(all aside)")).toBeNull();
  });
  test("returns null when only whitespace remains", () => {
    expect(removeBracketedContent("（aside） ")).toBeNull();
  });
  test("returns unchanged when no brackets", () => {
    expect(removeBracketedContent("no brackets")).toBe("no brackets");
  });
});

describe("stripMarkdown (aligned with Android MarkdownUtils.stripMarkdown)", () => {
  test("removes inline and fenced code blocks", () => {
    expect(stripMarkdown("Run `npm run dev` now\n```\ncode block\n```\ndone")).toBe("Run  now\n\ndone");
  });
  test("keeps link and image text", () => {
    expect(stripMarkdown("See [docs](https://x.com) and ![img](https://y.com/a.png)")).toBe(
      "See docs and img",
    );
  });
  test("strips bold, italic, and strikethrough markers", () => {
    expect(stripMarkdown("**bold** *italic* ~~strike~~")).toBe("bold italic strike");
  });
  test("strips heading, list, and blockquote markers", () => {
    expect(stripMarkdown("## Heading\n- Item 1\n1. First\n> Quote")).toBe("Heading\nItem 1\nFirst\nQuote");
  });
  test("removes horizontal rules and collapses extra blank lines", () => {
    expect(stripMarkdown("top\n\n\n\n---\n\nbottom")).toBe("top\n\nbottom");
  });
});

describe("prepareSpeechText filter pipeline", () => {
  test("all flags off: still runs stripMarkdown while keeping quotes and brackets", () => {
    expect(prepareSpeechText("He said “hello”(aside)**bold**", {})).toBe("He said “hello”(aside)bold");
  });
  test("onlyReadQuoted: reads dialogue and skips narration", () => {
    expect(prepareSpeechText("*She smiled* “Guess what?” （lightly）", { onlyReadQuoted: true })).toBe(
      "Guess what?",
    );
  });
  test("readOutsideBrackets: skips ASCII and fullwidth parenthetical notes", () => {
    expect(prepareSpeechText("Start（deep breath）(note) continue", { readOutsideBrackets: true })).toBe(
      "Start continue",
    );
  });
  test("pipeline order: extract quotes before removing brackets (matches Android)", () => {
    // Parenthetical inside quotes remains after quote extraction and is then removed.
    expect(
      prepareSpeechText("Narration “Line(whisper) continues”", { onlyReadQuoted: true, readOutsideBrackets: true }),
    ).toBe("Line continues");
  });
  test("empty fallback: returns original text when everything is filtered out", () => {
    expect(prepareSpeechText("(all aside)", { readOutsideBrackets: true })).toBe("(all aside)");
  });
});
