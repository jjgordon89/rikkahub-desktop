// Regression tests for default assistant prompt cur_datetime -> cur_date migration.
import { describe, expect, test } from "bun:test";
import { normalizeState } from "./state-load";
import { DEFAULT_ASSISTANT_SYSTEM_PROMPT } from "../app-config/defaults";

const legacyPrompt = DEFAULT_ASSISTANT_SYSTEM_PROMPT.replace("- Date: {{cur_date}}", "- Time: {{cur_datetime}}");

describe("D7 default assistant prompt migration", () => {
  test("upgrades exact legacy default prompt to new default", () => {
    expect(legacyPrompt).not.toBe(DEFAULT_ASSISTANT_SYSTEM_PROMPT);
    const state = normalizeState({
      settings: { assistants: [{ id: "a-1", name: "Legacy Default", systemPrompt: legacyPrompt }] } as never,
    });
    const migrated = state.settings.assistants.find((a) => a.id === "a-1");
    expect(migrated?.systemPrompt).toBe(DEFAULT_ASSISTANT_SYSTEM_PROMPT);
  });

  test("preserves custom prompts even if they contain cur_datetime", () => {
    const custom = "My prompt with {{cur_datetime}} on purpose.";
    const state = normalizeState({
      settings: { assistants: [{ id: "a-2", name: "Custom", systemPrompt: custom }] } as never,
    });
    expect(state.settings.assistants.find((a) => a.id === "a-2")?.systemPrompt).toBe(custom);
  });

  test("is idempotent on current default prompt", () => {
    const state = normalizeState({
      settings: { assistants: [{ id: "a-3", name: "New Default", systemPrompt: DEFAULT_ASSISTANT_SYSTEM_PROMPT }] } as never,
    });
    expect(state.settings.assistants.find((a) => a.id === "a-3")?.systemPrompt).toBe(DEFAULT_ASSISTANT_SYSTEM_PROMPT);
  });
});
