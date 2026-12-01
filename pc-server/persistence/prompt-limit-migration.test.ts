// Batch 7 R1-11 regression: title/suggestion prompt length-limit migration must only update unmodified old defaults.
// Old code ran an unconditional regex replace on startup ("not exceed 10 characters" -> 15/18), silently
// overwriting custom prompts that intentionally used 10. New code uses stateless exact matching: upgrade
// only when equal to the full old default; no migration flag (pc-backup.json does not export flags — R1-12),
// idempotent and naturally round-trips through backups.
import { describe, expect, test } from "bun:test";
import { normalizeState } from "./state-load";
import {
  DEFAULT_SUGGESTION_PROMPT,
  DEFAULT_TITLE_PROMPT,
  SUGGESTION_CHARACTER_LIMIT,
  TITLE_CHARACTER_LIMIT,
} from "../app-config/prompts";

const legacyTitle = DEFAULT_TITLE_PROMPT.replace(`not exceed ${TITLE_CHARACTER_LIMIT} characters`, "not exceed 10 characters");
const legacySuggestion = DEFAULT_SUGGESTION_PROMPT.replace(`not exceed ${SUGGESTION_CHARACTER_LIMIT} characters`, "not exceed 10 characters");

describe("R1-11 prompt length-limit migration (stateless exact match)", () => {
  test("exact match on old default -> upgrades to new default", () => {
    const state = normalizeState({
      settings: { titlePrompt: legacyTitle, suggestionPrompt: legacySuggestion } as never,
    });
    expect(state.settings.titlePrompt).toBe(DEFAULT_TITLE_PROMPT);
    expect(state.settings.suggestionPrompt).toBe(DEFAULT_SUGGESTION_PROMPT);
  });

  test("user-customized prompt (including explicit 10 characters) is preserved", () => {
    const custom = "Summarize into a title, not exceed 10 characters, no punctuation.";
    const state = normalizeState({
      settings: { titlePrompt: custom, suggestionPrompt: custom } as never,
    });
    expect(state.settings.titlePrompt).toBe(custom);
    expect(state.settings.suggestionPrompt).toBe(custom);
  });

  test("empty value backfills current default; current default passes idempotently", () => {
    const state = normalizeState({
      settings: { titlePrompt: "", suggestionPrompt: DEFAULT_SUGGESTION_PROMPT } as never,
    });
    expect(state.settings.titlePrompt).toBe(DEFAULT_TITLE_PROMPT);
    expect(state.settings.suggestionPrompt).toBe(DEFAULT_SUGGESTION_PROMPT);
  });
});
