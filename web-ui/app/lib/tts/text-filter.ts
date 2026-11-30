/**
 * Pre-TTS text preprocessing.
 * Filter order matches Android (ChatMessageActions.kt / VoiceMode.kt):
 * extract quotes -> remove brackets -> stripMarkdown -> chunker.
 * Each step returns null if emptied, falling back to the previous text in prepareSpeechText.
 */

/** Quote pairs in match priority order (matching Android): CJK double/single, ASCII double/single, corner brackets. */
const QUOTE_PATTERNS: readonly RegExp[] = [
  /“([^”]*?)”/g, // CJK double quotes
  /‘([^’]*?)’/g, // CJK single quotes
  /"([^"]*?)"/g, // ASCII double quotes
  /'([^']*?)'/g, // ASCII single quotes
  /「([^」]*?)」/g, // Corner brackets
  /『([^』]*?)』/g, // White corner brackets
];

/** Extract and join all quoted segments; returns null if none found. */
export function extractQuotedContentAsText(text: string, separator = "\n"): string | null {
  const contents: string[] = [];
  for (const pattern of QUOTE_PATTERNS) {
    // Create a fresh RegExp each time to avoid shared lastIndex state on /g regexes.
    for (const match of text.matchAll(new RegExp(pattern.source, "g"))) {
      const content = match[1];
      if (content && content.trim().length > 0) contents.push(content);
    }
  }
  return contents.length > 0 ? contents.join(separator) : null;
}

/** Remove ASCII and full-width parentheses and their contents; returns null if emptied. */
export function removeBracketedContent(text: string): string | null {
  const result = text.replace(/\([^)]*?\)|（[^）]*?）/g, "").trim();
  return result.length > 0 ? result : null;
}

/**
 * Strip Markdown formatting to plain text (matching Android MarkdownUtils.kt) so TTS does not read syntax characters.
 */
export function stripMarkdown(text: string): string {
  return text
    .replace(/```[\s\S]*?```|`[^`]*?`/g, "") // Code blocks and inline code
    .replace(/!?\[([^\]]+)\]\([^)]*\)/g, "$1") // Images/links, keep alt/label text
    .replace(/\*\*([^*]+?)\*\*/g, "$1") // Bold
    .replace(/\*([^*]+?)\*/g, "$1") // Italic
    .replace(/__([^_]+?)__/g, "$1") // Underscore bold
    .replace(/_([^_]+?)_/g, "$1") // Underscore italic
    .replace(/~~([^~]+?)~~/g, "$1") // Strikethrough
    .replace(/^#+\s*/gm, "") // Headings
    .replace(/^\s*[-*+]\s+/gm, "") // Unordered lists
    .replace(/^\s*\d+\.\s+/gm, "") // Ordered lists
    .replace(/^>\s*/gm, "") // Blockquotes
    .replace(/^(\s*[-*_]){3,}\s*$/gm, "") // Horizontal rules
    .replace(/\n{3,}/g, "\n\n") // Collapse excess blank lines
    .trim();
}

export interface SpeechFilterOptions {
  /** Speak only quoted dialogue (skips narration). */
  onlyReadQuoted?: boolean;
  /** Skip parenthetical remarks (ASCII and full-width parentheses). */
  readOutsideBrackets?: boolean;
}

/**
 * Main pre-TTS filter entry point: quotes -> brackets -> stripMarkdown, falling back if any step empties the text.
 */
export function prepareSpeechText(text: string, options: SpeechFilterOptions): string {
  let out = text;
  if (options.onlyReadQuoted) out = extractQuotedContentAsText(out) ?? out;
  if (options.readOutsideBrackets) out = removeBracketedContent(out) ?? out;
  return stripMarkdown(out);
}
