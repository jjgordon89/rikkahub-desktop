// incremental-shiki.ts — Line-level incremental tokenization for streaming code blocks.
// Uses shiki's getLastGrammarState to tokenize completed lines once and only re-tokenize
// the trailing incomplete line on append-only updates (decoupling per-frame cost from total length).
// Non-append edits reset to a full tokenize; CRLF inputs always do a full tokenize.
import type {
  BundledLanguage,
  BundledTheme,
  GrammarState,
  HighlighterGeneric,
  ThemedToken,
} from "shiki";

export interface TokenizedCode {
  bg: string;
  fg: string;
  tokens: ThemedToken[][];
}

export interface StreamingTokenizeResult {
  result: TokenizedCode;
  /** Whether this call performed a full tokenization (initial/reset/CRLF); callers use this for caching. */
  wasFullTokenize: boolean;
}

export interface StreamingTokenizer {
  tokenize: (code: string) => StreamingTokenizeResult;
}

export function createStreamingTokenizer(
  highlighter: HighlighterGeneric<BundledLanguage, BundledTheme>,
  language: BundledLanguage,
  themes: { light: BundledTheme; dark: BundledTheme },
): StreamingTokenizer {
  let committedText = "";
  let committedTokens: ThemedToken[][] = [];
  let state: GrammarState | undefined;
  let bg = "transparent";
  let fg = "inherit";

  const segmentTokens = (segment: string): ThemedToken[][] => {
    const r = highlighter.codeToTokens(segment, {
      lang: language,
      themes,
      ...(state ? { grammarState: state } : {}),
    });
    bg = r.bg ?? bg;
    fg = r.fg ?? fg;
    return r.tokens;
  };

  const reset = () => {
    committedText = "";
    committedTokens = [];
    state = undefined;
  };

  const tokenize = (code: string): StreamingTokenizeResult => {
    // CRLF: skip incremental path and run a single full tokenization.
    if (code.includes("\r")) {
      reset();
      const tokens = segmentTokens(code);
      state = undefined; // segmentTokens does not advance state; reset defensively
      return { result: { bg, fg, tokens }, wasFullTokenize: true };
    }
    if (!code.startsWith(committedText)) reset();
    const wasFullTokenize = committedText === "";

    let tail = code.slice(committedText.length);
    const lastNewline = tail.lastIndexOf("\n");
    if (lastNewline >= 0) {
      // Commit path: tokenize completed lines in tail (excluding trailing \n) once and advance grammar state.
      const chunk = tail.slice(0, lastNewline);
      const chunkTokens = segmentTokens(chunk);
      state = highlighter.getLastGrammarState(chunkTokens);
      committedTokens = committedTokens.concat(chunkTokens);
      committedText += tail.slice(0, lastNewline + 1);
      tail = tail.slice(lastNewline + 1);
    }
    // Incomplete trailing line: re-tokenize from committed state without advancing state.
    const tailTokens = segmentTokens(tail);
    return {
      result: { bg, fg, tokens: committedTokens.concat(tailTokens) },
      wasFullTokenize,
    };
  };

  return { tokenize };
}
