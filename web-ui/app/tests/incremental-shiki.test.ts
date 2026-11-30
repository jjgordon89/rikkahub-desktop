// incremental-shiki.test.ts — Token-by-token parity between line-incremental and full Shiki tokenization.
// Verifies that any append-only sequence produces identical render fields to full codeToTokens.
import { describe, expect, test, beforeAll } from "bun:test";
import { createHighlighter, type BundledLanguage, type BundledTheme, type HighlighterGeneric, type ThemedToken } from "shiki";
import { createStreamingTokenizer } from "~/components/markdown/incremental-shiki";

const THEMES = { light: "catppuccin-latte", dark: "catppuccin-mocha" } as const;

let highlighter: HighlighterGeneric<BundledLanguage, BundledTheme>;

beforeAll(async () => {
  highlighter = await createHighlighter({
    langs: ["tsx", "python", "markdown"],
    themes: [THEMES.light, THEMES.dark],
  });
});

/** Snapshot of render-relevant token fields consumed by TokenSpan (excludes offset metadata). */
function renderShape(tokens: ThemedToken[][]): string {
  return JSON.stringify(
    tokens.map((line) =>
      line.map((t) => [t.content, t.color, t.bgColor, t.fontStyle, t.htmlStyle ?? null]),
    ),
  );
}

function fullTokenize(code: string, lang: BundledLanguage) {
  return highlighter.codeToTokens(code, { lang, themes: THEMES });
}

/** Feed slices incrementally and assert parity with full tokenization on every frame. */
function expectIncrementalMatchesFull(code: string, lang: BundledLanguage, steps: number[]) {
  const tokenizer = createStreamingTokenizer(highlighter, lang, THEMES);
  for (const end of steps) {
    const partial = code.slice(0, end);
    const { result } = tokenizer.tokenize(partial);
    const full = fullTokenize(partial, lang);
    expect(renderShape(result.tokens)).toBe(renderShape(full.tokens));
    expect(result.bg).toBe(full.bg ?? "transparent");
    expect(result.fg).toBe(full.fg ?? "inherit");
  }
}

const TSX_SAMPLE = `import * as React from "react";
// comment: with unicode and \`backticks\`
const tpl = \`multi
line \${1 + 2} template
still inside\`;
/* block
   comment */
export function App({ items }: { items: string[] }) {
  return (
    <div className="a">
      {items.map((it) => (
        <span key={it}>{it}</span>
      ))}
    </div>
  );
}
`;

const PY_SAMPLE = `def compute(x):
    """docstring
    spanning lines"""
    s = '''triple
    quoted'''
    return [i * x for i in range(100)]  # comment

class Foo:
    pass
`;

describe("createStreamingTokenizer", () => {
  test("char-by-char append matches full tokenization (tsx: multiline template, JSX, block comments)", () => {
    const steps: number[] = [];
    for (let i = 1; i <= TSX_SAMPLE.length; i += 7) steps.push(i);
    steps.push(TSX_SAMPLE.length);
    expectIncrementalMatchesFull(TSX_SAMPLE, "tsx", steps);
  });

  test("line/chunk append matches full tokenization (python: docstrings / triple quotes)", () => {
    const steps = [1, 5, 20, 60, 61, 62, 100, 180, PY_SAMPLE.length];
    expectIncrementalMatchesFull(PY_SAMPLE, "python", steps);
  });

  test("markdown with nested fenced blocks matches full tokenization", () => {
    const md = "# title\n\n```js\nconst a = 1;\n```\n\n- item **bold**\n";
    const steps = [3, 10, 15, 22, 30, md.length];
    expectIncrementalMatchesFull(md, "markdown", steps);
  });

  test("empty string and single line without newline", () => {
    expectIncrementalMatchesFull("const x = 1;", "tsx", [0, 1, 5, 12]);
  });

  test("consecutive blank lines advance state properly", () => {
    const code = "const a = 1;\n\n\nconst b = 2;\n";
    const steps = [12, 13, 14, 15, 20, code.length];
    expectIncrementalMatchesFull(code, "tsx", steps);
  });

  test("non-append edit resets cleanly and matches full tokenization", () => {
    const tokenizer = createStreamingTokenizer(highlighter, "tsx", THEMES);
    const first = tokenizer.tokenize("const a = 1;\nconst b = 2;\n");
    expect(first.wasFullTokenize).toBe(true);
    // Revert to different content
    const edited = "let z = 'other';\nconst c = 3;";
    const { result, wasFullTokenize } = tokenizer.tokenize(edited);
    expect(wasFullTokenize).toBe(true);
    expect(renderShape(result.tokens)).toBe(renderShape(fullTokenize(edited, "tsx").tokens));
    // Resume appending on the incremental path
    const grown = edited + "\nconst d = 4;";
    const second = tokenizer.tokenize(grown);
    expect(second.wasFullTokenize).toBe(false);
    expect(renderShape(second.result.tokens)).toBe(renderShape(fullTokenize(grown, "tsx").tokens));
  });

  test("CRLF content falls back to full path and matches full tokenization", () => {
    const crlf = "const a = 1;\r\n\r\nconst b = 2;\r\n";
    const tokenizer = createStreamingTokenizer(highlighter, "tsx", THEMES);
    const { result, wasFullTokenize } = tokenizer.tokenize(crlf);
    expect(wasFullTokenize).toBe(true);
    expect(renderShape(result.tokens)).toBe(renderShape(fullTokenize(crlf, "tsx").tokens));
    // Appending after CRLF stays on full path and remains consistent
    const grown = crlf + "const c = 3;";
    const next = tokenizer.tokenize(grown);
    expect(next.wasFullTokenize).toBe(true);
    expect(renderShape(next.result.tokens)).toBe(renderShape(fullTokenize(grown, "tsx").tokens));
  });

  test("repeated calls with identical content are idempotent (StrictMode guard)", () => {
    const tokenizer = createStreamingTokenizer(highlighter, "tsx", THEMES);
    const code = "const a = `open\ntemplate";
    const r1 = tokenizer.tokenize(code);
    const r2 = tokenizer.tokenize(code);
    expect(renderShape(r1.result.tokens)).toBe(renderShape(r2.result.tokens));
    expect(renderShape(r2.result.tokens)).toBe(renderShape(fullTokenize(code, "tsx").tokens));
  });
});
