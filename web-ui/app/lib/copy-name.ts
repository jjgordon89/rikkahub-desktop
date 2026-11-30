// lib/copy-name.ts — pure '(N)' numeric suffix generator for duplicated settings items.
//
// Aligns with forkConversationTitle (Android 458c16df/95fed05e): 'Name (N)' avoids stacking
// 'Copy Copy'. Strips existing (N) before incrementing; ignores non-numeric suffixes like (abc).
// copySkillDirName uses '-n' suffix to satisfy skill directory naming rules (lowercase/digits/hyphens).



const NUMERIC_SUFFIX_RE = /\s*\((\d+)\)$/;

export function copyItemName(sourceName: string, existingNames: ReadonlySet<string>): string {
  const trimmed = sourceName.trim();
  const suffix = NUMERIC_SUFFIX_RE.exec(trimmed);
  const base = (suffix ? trimmed.slice(0, suffix.index) : trimmed).trim() || "Copy";
  for (let n = suffix ? Number.parseInt(suffix[1]!, 10) + 1 : 1; ; n += 1) {
    const candidate = `${base} (${n})`;
    if (!existingNames.has(candidate)) return candidate;
  }
}

/** Skill directory name variant: uses "-n" suffix (no spaces/parens), stripping any existing "-n". */
export function copySkillDirName(sourceName: string, existingNames: ReadonlySet<string>): string {
  const trimmed = sourceName.trim();
  const match = /-(\d+)$/.exec(trimmed);
  const base = (match ? trimmed.slice(0, match.index) : trimmed).trim() || "skill";
  for (let n = match ? Number.parseInt(match[1]!, 10) + 1 : 1; ; n += 1) {
    const candidate = `${base}-${n}`;
    if (!existingNames.has(candidate)) return candidate;
  }
}
