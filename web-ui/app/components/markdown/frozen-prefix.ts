// ===== Streaming Prefix Freezing =====
// Promotes completed top-level markdown blocks (via Streamdown's parseMarkdownIntoBlocks)
// into a stable frozen prefix so Streamdown's memo skips re-rendering them, leaving only
// the active tail to be re-parsed each frame.
// Safety invariants:
// - The last HOLDBACK blocks are never promoted (protects setext headings, lazy continuations).
// - Footnotes return a single block and naturally skip promotion.
// - Non-prefix changes (regenerate/edit) reset the frozen prefix.
// - Once streaming ends (isAnimating=false), renders as a single full-document instance.
import { parseMarkdownIntoBlocks } from "streamdown";

export interface FrozenPrefix {
  /** Frozen raw markdown prefix (literal prefix of content, aligned on block boundaries). */
  raw: string;
  /** Preprocessed output for the frozen prefix (accumulated incrementally). */
  processed: string;
  /**
   * Tail length at the last failed promotion attempt (0 = none). Prevents re-lexing a
   * growing giant single block (e.g. large table/code fence) on every frame; retries only
   * after the tail grows by RETRY_GROWTH.
   */
  attemptedTailLength: number;
}

export const EMPTY_FROZEN_PREFIX: FrozenPrefix = { raw: "", processed: "", attemptedTailLength: 0 };

/** Minimum active tail length before attempting promotion. */
export const STREAM_TAIL_PROMOTE_THRESHOLD = 3072;
/** Number of trailing blocks held back from promotion. */
export const STREAM_PROMOTE_HOLDBACK_BLOCKS = 2;
/** Additional tail growth required before retrying after a failed promotion. */
export const STREAM_PROMOTE_RETRY_GROWTH = 1024;

// ===== Adaptive Re-render Throttling for Giant Active Tails =====
// Reduces re-render frequency as a growing single block (e.g. huge table) scales up,
// keeping scroll frame budgets bounded.
const TAIL_RENDER_CADENCE_TIERS: ReadonlyArray<{ minLength: number; intervalMs: number }> = [
  { minLength: 32 * 1024, intervalMs: 320 },
  { minLength: 8 * 1024, intervalMs: 160 },
];

/** Minimum re-render interval for a given active tail length; 0 = every frame. */
export function tailRenderIntervalMs(tailLength: number): number {
  for (const tier of TAIL_RENDER_CADENCE_TIERS) {
    if (tailLength >= tier.minLength) return tier.intervalMs;
  }
  return 0;
}

/**
 * Pure, idempotent advance: (prevPrefix, content, preProcess) -> nextPrefix (StrictMode-safe).
 */
export function advanceFrozenPrefix(
  previous: FrozenPrefix,
  content: string,
  preProcess: (segment: string) => string,
): FrozenPrefix {
  const base = content.startsWith(previous.raw) ? previous : EMPTY_FROZEN_PREFIX;
  const tail = content.slice(base.raw.length);
  if (tail.length <= STREAM_TAIL_PROMOTE_THRESHOLD) return base;
  // Skip retry until tail grows by RETRY_GROWTH since last failed attempt
  if (
    base.attemptedTailLength > 0 &&
    tail.length - base.attemptedTailLength < STREAM_PROMOTE_RETRY_GROWTH
  ) {
    return base;
  }
  const blocks = parseMarkdownIntoBlocks(tail);
  if (blocks.length <= STREAM_PROMOTE_HOLDBACK_BLOCKS) {
    return { ...base, attemptedTailLength: tail.length };
  }
  const promoted = blocks.slice(0, blocks.length - STREAM_PROMOTE_HOLDBACK_BLOCKS).join("");
  // Guard: abort promotion if joined blocks don't exactly match content prefix.
  if (!tail.startsWith(promoted)) {
    return { ...base, attemptedTailLength: tail.length };
  }
  return {
    raw: base.raw + promoted,
    processed: base.processed + preProcess(promoted),
    attemptedTailLength: 0,
  };
}
