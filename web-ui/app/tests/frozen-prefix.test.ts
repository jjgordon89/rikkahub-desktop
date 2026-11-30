// Pure-function contract for streaming prefix freezing: promote/holdback/reset/idempotency.
// Render-level invariants live in markdown-streaming.test.tsx.
import { describe, expect, test } from "bun:test";

import {
  advanceFrozenPrefix,
  EMPTY_FROZEN_PREFIX,
  STREAM_PROMOTE_HOLDBACK_BLOCKS,
  STREAM_PROMOTE_RETRY_GROWTH,
  STREAM_TAIL_PROMOTE_THRESHOLD,
  tailRenderIntervalMs,
} from "~/components/markdown/frozen-prefix";

const identity = (s: string) => s;
const paragraphs = (n: number, size = 400) =>
  Array.from({ length: n }, (_, i) => `Para ${i} ${"x".repeat(size)}`).join("\n\n");

describe("advanceFrozenPrefix", () => {
  test("does not promote when tail is below threshold", () => {
    const content = "a".repeat(STREAM_TAIL_PROMOTE_THRESHOLD - 10);
    expect(advanceFrozenPrefix(EMPTY_FROZEN_PREFIX, content, identity)).toBe(EMPTY_FROZEN_PREFIX);
  });

  test("promotes completed blocks above threshold; never promotes growing last block or its blank separator", () => {
    const content = paragraphs(10);
    const next = advanceFrozenPrefix(EMPTY_FROZEN_PREFIX, content, identity);
    expect(next.raw.length).toBeGreaterThan(0);
    expect(content.startsWith(next.raw)).toBe(true);
    // marked emits blank lines as space tokens: HOLDBACK=2 keeps [blank line + growing last paragraph].
    // Last paragraph stays in active tail, prefixed by the blank-line separator.
    const tail = content.slice(next.raw.length);
    expect(tail).toContain("Para 9");
    expect(next.raw).not.toContain("Para 9");
    expect(tail.startsWith("\n\n")).toBe(true);
  });

  test("is idempotent on repeated calls with same content (StrictMode safe)", () => {
    const content = paragraphs(10);
    const once = advanceFrozenPrefix(EMPTY_FROZEN_PREFIX, content, identity);
    const twice = advanceFrozenPrefix(once, content, identity);
    expect(twice).toEqual(once);
  });

  test("grows prefix monotonically and always remains a literal prefix of content", () => {
    let prefix = EMPTY_FROZEN_PREFIX;
    let previousRawLength = 0;
    for (let n = 4; n <= 24; n += 4) {
      const content = paragraphs(n);
      prefix = advanceFrozenPrefix(prefix, content, identity);
      expect(content.startsWith(prefix.raw)).toBe(true);
      expect(prefix.raw.length).toBeGreaterThanOrEqual(previousRawLength);
      previousRawLength = prefix.raw.length;
    }
    expect(previousRawLength).toBeGreaterThan(0);
  });

  test("resets cleanly when content no longer starts with prefix (regeneration)", () => {
    const first = advanceFrozenPrefix(EMPTY_FROZEN_PREFIX, paragraphs(10), identity);
    const regenerated = Array.from({ length: 10 }, (_, i) => `New ${i} ${"n".repeat(400)}`).join(
      "\n\n",
    );
    const next = advanceFrozenPrefix(first, regenerated, identity);
    expect(regenerated.startsWith(next.raw)).toBe(true);
    expect(next.raw).not.toContain("Para 0");
  });

  test("unclosed code fence is a single block and never split into prefix", () => {
    const content = `${paragraphs(5)}\n\n\`\`\`ts\n${"const x = 1;\n".repeat(400)}`;
    const next = advanceFrozenPrefix(EMPTY_FROZEN_PREFIX, content, identity);
    expect(next.raw).not.toContain("```");
    expect(content.slice(next.raw.length)).toContain("```ts");
  });

  test("streaming table is a single block and stays whole in active tail", () => {
    const rows = Array.from({ length: 200 }, (_, i) => `| row${i} | val${i} |`).join("\n");
    const content = `${paragraphs(5)}\n\n| ColA | ColB |\n| --- | --- |\n${rows}`;
    const next = advanceFrozenPrefix(EMPTY_FROZEN_PREFIX, content, identity);
    expect(next.raw).not.toContain("| ColA |");
    expect(content.slice(next.raw.length)).toContain("| row199 |");
  });

  test("treats document with footnotes as a single block and records failed watermark", () => {
    const content = `${paragraphs(10)}\n\nfootnote ref[^1]\n\n[^1]: footnote body`;
    const next = advanceFrozenPrefix(EMPTY_FROZEN_PREFIX, content, identity);
    expect(next.raw).toBe("");
    expect(next.attemptedTailLength).toBe(content.length);
  });

  test("failed watermark gate: skips per-frame re-splitting until tail grows by RETRY_GROWTH", () => {
    // Single unclosed fence = giant tail with no promotable blocks
    const fence = (lines: number) => `\`\`\`ts\n${"const x = 1;\n".repeat(lines)}`;
    const first = advanceFrozenPrefix(EMPTY_FROZEN_PREFIX, fence(400), identity);
    expect(first.raw).toBe("");
    expect(first.attemptedTailLength).toBeGreaterThan(0);
    // Small growth (< RETRY_GROWTH): returns same object without re-splitting
    const slightly = fence(400) + "y";
    expect(advanceFrozenPrefix(first, slightly, identity)).toBe(first);
    // Growth >= RETRY_GROWTH: retries and advances failed watermark
    const grown = fence(400 + Math.ceil(STREAM_PROMOTE_RETRY_GROWTH / 13) + 1);
    const retried = advanceFrozenPrefix(first, grown, identity);
    expect(retried.attemptedTailLength).toBe(grown.length);
  });

  test("resets failed watermark after successful promotion", () => {
    const next = advanceFrozenPrefix(EMPTY_FROZEN_PREFIX, paragraphs(10), identity);
    expect(next.raw.length).toBeGreaterThan(0);
    expect(next.attemptedTailLength).toBe(0);
  });

  test("accumulates preprocessed output across promoted segments", () => {
    const upper = (s: string) => s.replaceAll("x", "X");
    let prefix = EMPTY_FROZEN_PREFIX;
    prefix = advanceFrozenPrefix(prefix, paragraphs(10), upper);
    prefix = advanceFrozenPrefix(prefix, paragraphs(20), upper);
    expect(prefix.processed).toBe(upper(prefix.raw));
  });
});

describe("tailRenderIntervalMs (adaptive throttle tiers for giant tails)", () => {
  test("returns 0 for small tails and monotonically throttles at 8KB/32KB tiers", () => {
    expect(tailRenderIntervalMs(0)).toBe(0);
    expect(tailRenderIntervalMs(8 * 1024 - 1)).toBe(0);
    expect(tailRenderIntervalMs(8 * 1024)).toBe(160);
    expect(tailRenderIntervalMs(32 * 1024 - 1)).toBe(160);
    expect(tailRenderIntervalMs(32 * 1024)).toBe(320);
    expect(tailRenderIntervalMs(1024 * 1024)).toBe(320);
  });
});
