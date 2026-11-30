// Batch 2 R7-1 regression: Markdown pipeline must sanitize untrusted content (messages/translations/imports)
// without breaking math, citation badges, tables, etc.
// Uses react-dom/server to render the real Streamdown pipeline (raw -> sanitize -> harden -> KaTeX) and assert HTML.
import { describe, expect, test } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import Markdown from "~/components/markdown/markdown";
import { TooltipProvider } from "~/components/ui/tooltip";

// Same as markdown-streaming.test: code block copy button Tooltip requires TooltipProvider.
function render(content: string): string {
  return renderToStaticMarkup(
    React.createElement(TooltipProvider, null, React.createElement(Markdown, { content })),
  );
}

describe("Markdown sanitization (R7-1)", () => {
  test("strips img onerror event handler", () => {
    const html = render(`before <img src="x" onerror="alert(1)"> after`);
    expect(html).not.toContain("onerror");
    expect(html).toContain("before");
    expect(html).toContain("after");
  });

  test("strips iframe completely", () => {
    const html = render(`hello <iframe src="https://evil.example/"></iframe> world`);
    expect(html).not.toContain("<iframe");
    expect(html).not.toContain("evil.example");
  });

  test("strips script tags", () => {
    const html = render(`text <script>fetch("https://evil.example/x")</script> tail`);
    expect(html).not.toContain("<script");
    expect(html).not.toContain("evil.example");
  });

  test("sanitizes javascript: link protocol", () => {
    const html = render(`[click me](javascript:alert(1))`);
    expect(html).not.toContain("javascript:");
    expect(html).toContain("click me");
  });

  test("allows safe raw HTML subset (sub/sup)", () => {
    // Streamdown custom components attach class/data attrs to sub/sup, so assert tags only.
    const html = render(`H<sub>2</sub>O and x<sup>2</sup>`);
    expect(html).toContain("<sub");
    expect(html).toContain("<sup");
  });
});

describe("Markdown feature regressions (sanitization preserves features)", () => {
  test("inline math $..$ renders with KaTeX", () => {
    const html = render(`Energy formula $E=mc^2$ holds`);
    expect(html).toContain("katex");
    expect(html).toContain("mc");
  });

  test("multiline block math $$..$$ renders in display mode", () => {
    const html = render(`$$\n\\int_0^1 x^2 dx\n$$`);
    expect(html).toContain("katex-display");
  });

  test("\\(..\\) and \\[..\\] syntax render after preprocessing", () => {
    const inline = render(`Einstein said \\(E=mc^2\\)`);
    expect(inline).toContain("katex");
    // \[..\] is collapsed to single-line $$..$$ by preProcess and parsed as text math by remark-math.
    const block = render(`\\[\\sum_{i=1}^n i\\]`);
    expect(block).toContain("katex");
  });

  test("citation badge still renders", () => {
    const html = render(`Conclusion holds [citation,example.com](42)`);
    expect(html).toContain("citation-badge");
  });

  test("GFM table still renders", () => {
    const html = render(`| A | B |\n| - | - |\n| 1 | 2 |`);
    expect(html).toContain("<table");
    expect(html).toContain("<td");
  });

  test("inline code and regular links still render", () => {
    const html = render("Run with `bun test`, see [docs](https://example.com/docs)");
    expect(html).toContain("inline-code");
    expect(html).toContain(`href="https://example.com/docs"`);
  });
});
