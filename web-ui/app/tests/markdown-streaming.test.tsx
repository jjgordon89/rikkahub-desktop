// Render-level invariants for streaming prefix freezing: full pipeline (preProcess -> prefix/tail
// dual Streamdown instances) asserting split visible text equals complete render. Pure-function contract in frozen-prefix.test.ts.
import { describe, expect, test } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import Markdown from "~/components/markdown/markdown";
import { TooltipProvider } from "~/components/ui/tooltip";

// After G7, Button title renders Radix Tooltip, which requires a TooltipProvider in static test renders.

function render(content: string, isAnimating: boolean): string {
  return renderToStaticMarkup(
    React.createElement(TooltipProvider, null, React.createElement(Markdown, { content, isAnimating })),
  );
}

// Visible text (strip tags, collapse whitespace): prefix/tail are two DOM trees; text must match.
function visibleText(html: string): string {
  return html
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, "");
}

// Marker class of Streamdown root container (one per instance)
const STREAMDOWN_ROOT = "space-y-4 whitespace-normal";
const countRoots = (html: string) => html.split(STREAMDOWN_ROOT).length - 1;

const paragraphs = (n: number) =>
  Array.from({ length: n }, (_, i) => `Para ${i} ${"body".repeat(100)}`).join("\n\n");

describe("streaming prefix freezing (render level)", () => {
  test("short streaming content stays single instance", () => {
    const html = render("hello **world**", true);
    expect(countRoots(html)).toBe(1);
    expect(html).toContain('data-streamdown="strong"');
    expect(html).toContain("world");
  });

  test("long streaming content splits into prefix+tail with identical visible text", () => {
    const content = `${paragraphs(10)}\n\n| ColA | ColB |\n| --- | --- |\n| A1 | B1 |`;
    const streaming = render(content, true);
    const done = render(content, false);
    expect(countRoots(streaming)).toBe(2);
    expect(countRoots(done)).toBe(1);
    expect(visibleText(streaming)).toBe(visibleText(done));
  });

  test("unclosed fence stays whole in tail instance and renders once", () => {
    const content = `${paragraphs(6)}\n\n\`\`\`ts\n${"const x = 1;\n".repeat(200)}`;
    const html = render(content, true);
    expect(countRoots(html)).toBe(2);
    expect(html.split('data-language="ts"').length - 1).toBe(1);
    expect(html).toContain("const x = 1;");
  });

  test("completed state (isAnimating=false) is always a single instance regardless of length", () => {
    const html = render(paragraphs(20), false);
    expect(countRoots(html)).toBe(1);
    expect(visibleText(html)).toContain("Para19");
  });
});

describe("table override (issue #58)", () => {
  const TABLE = "| ColA | ColB |\n| --- | --- |\n| A1 | B1 |";

  test("tables use MarkdownTable override with copy button and no built-in Streamdown toolbar", () => {
    const html = render(TABLE, false);
    // Content is preserved (headers and cells)
    expect(visibleText(html)).toContain("ColA");
    expect(visibleText(html)).toContain("A1");
    // Custom override renders code-block-icon-button copy button...
    expect(html).toContain("code-block-icon-button");
    // ...and Streamdown's built-in table toolbar is not rendered
    expect(html).not.toContain('data-streamdown="table-wrapper"');
  });

  test("table copy button is present in both streaming and completed states", () => {
    expect(render(TABLE, true)).toContain("code-block-icon-button");
    expect(render(TABLE, false)).toContain("code-block-icon-button");
  });
});
