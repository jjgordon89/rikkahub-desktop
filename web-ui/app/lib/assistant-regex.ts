import type { AssistantProfile } from "~/types";

type AffectScope = "USER" | "ASSISTANT";

function regexScopes(value: unknown): Set<AffectScope> {
  const items = Array.isArray(value) ? value.map(String) : [];
  return new Set(
    items
      .map((item) => item.toUpperCase())
      .filter((item): item is AffectScope => item === "USER" || item === "ASSISTANT"),
  );
}

// Assistant regex compilation cache + ReDoS protection:
//   1. Module-level cache compiles each pattern once (null = invalid or blacklisted);
//   2. Rejects overly long patterns (> 500 chars);
//   3. Blacklists any pattern whose single replace exceeds the time budget.
const MAX_PATTERN_LENGTH = 500;
const SLOW_PATTERN_BUDGET_MS = 50;
const REGEX_CACHE_MAX_ENTRIES = 300;
const regexCache = new Map<string, RegExp | null>();

function compiledRegex(findRegex: string): RegExp | null {
  const cached = regexCache.get(findRegex);
  if (cached !== undefined) return cached;
  let compiled: RegExp | null = null;
  if (findRegex.length <= MAX_PATTERN_LENGTH) {
    try {
      compiled = new RegExp(findRegex, "g");
    } catch {
      compiled = null;
    }
  }
  // Cap cache size to prevent unbounded growth from malicious imports.
  if (regexCache.size >= REGEX_CACHE_MAX_ENTRIES) regexCache.clear();
  regexCache.set(findRegex, compiled);
  return compiled;
}

export function applyAssistantRegexes(
  text: string,
  assistant: AssistantProfile | null | undefined,
  scope: AffectScope,
  visual: boolean,
) {
  if (!assistant || !Array.isArray(assistant.regexes) || assistant.regexes.length === 0) {
    return text;
  }

  return assistant.regexes.reduce((current, regex) => {
    if (!regex || typeof regex !== "object" || Array.isArray(regex)) return current;
    if (
      regex.enabled === false ||
      regex.visualOnly !== visual ||
      !regexScopes(regex.affectingScope).has(scope)
    ) {
      return current;
    }

    const findRegex = String(regex.findRegex ?? "").trim();
    if (!findRegex) return current;

    const pattern = compiledRegex(findRegex);
    if (!pattern) return current;

    const startedAt = performance.now();
    try {
      return current.replace(pattern, String(regex.replaceString ?? ""));
    } catch {
      return current;
    } finally {
      const elapsed = performance.now() - startedAt;
      if (elapsed > SLOW_PATTERN_BUDGET_MS) {
        regexCache.set(findRegex, null);
        console.warn(
          `[assistant-regex] pattern disabled for this session (took ${Math.round(elapsed)}ms): ${findRegex.slice(0, 80)}`,
        );
      }
    }
  }, text);
}
