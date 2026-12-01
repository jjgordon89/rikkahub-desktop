// conversations/fork-title.ts — Pure helper for numbered fork titles: "<base> (N)" without stacking.

const FORK_TITLE_SUFFIX_RE = /\((\d+)\)$/;
const EMPTY_TITLE_BASE = "Fork";

export function forkConversationTitle(sourceTitle: string, existingTitles: ReadonlySet<string>): string {
  const trimmed = sourceTitle.trim();
  const suffix = FORK_TITLE_SUFFIX_RE.exec(trimmed);
  const base = (suffix ? trimmed.slice(0, suffix.index) : trimmed).trim() || EMPTY_TITLE_BASE;
  // Terminates in at most existingTitles.size + 1 iterations.
  for (let n = suffix ? Number.parseInt(suffix[1]!, 10) + 1 : 1; ; n += 1) {
    const candidate = `${base}(${n})`;
    if (!existingTitles.has(candidate)) return candidate;
  }
}
