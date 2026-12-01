// persistence/provider-tombstone.test.ts — Deletion tombstone regression for preset providers/assistants (same pattern as R1-12 search).
// Locked semantics: 1) missing presets are backfilled when no tombstone exists; 2) tombstoned presets
// stay deleted while others backfill; 3) explicitly present entries win over tombstones (backup restore);
// 4) tombstone deduplication. ID constants mirror preset UUIDs in model-providers/defaultSettings.
// Keep in sync with BUILTIN_PROVIDER_ORDER if preset IDs change.

import { describe, expect, test } from "bun:test";
import { normalizeState } from "./state-load";

const OPENAI_ID = "1eeea727-9ee5-4cae-93e6-6fb01a4d051e";
const DEEPSEEK_ID = "f099ad5b-ef03-446d-8e78-7e36787f780b";
// Second preset assistant in defaults.ts (fixed factory UUID); first default assistant ID is DEFAULT_ASSISTANT_ID.
const PRESET_ASSISTANT_ID = "3d47790c-c415-4b90-9388-751128adb0a0";

function providerIds(state: ReturnType<typeof normalizeState>): string[] {
  return state.settings.providers.map((item) => item.id);
}

function assistantIds(state: ReturnType<typeof normalizeState>): string[] {
  return state.settings.assistants.map((item) => item.id);
}

describe("preset provider deletion tombstones", () => {
  test("no tombstone: missing preset providers are backfilled as usual", () => {
    const state = normalizeState({
      settings: { providers: [{ id: "custom-1", name: "My Relay", apiKey: "sk" }], assistants: [] } as any,
    });
    const ids = providerIds(state);
    expect(ids).toContain("custom-1");
    expect(ids).toContain(OPENAI_ID);
    expect(ids).toContain(DEEPSEEK_ID);
  });

  test("with tombstone: deleted preset provider stays deleted while others backfill", () => {
    const state = normalizeState({
      settings: {
        providers: [{ id: "custom-1", name: "My Relay", apiKey: "sk" }],
        dismissedProviderIds: [OPENAI_ID],
        assistants: [],
      } as any,
    });
    const ids = providerIds(state);
    expect(ids).not.toContain(OPENAI_ID);
    expect(ids).toContain(DEEPSEEK_ID);
    expect(ids).toContain("custom-1");
  });

  test("explicitly present wins: tombstone does not remove existing entry with same id (backup restore)", () => {
    const state = normalizeState({
      settings: {
        providers: [{ id: OPENAI_ID, name: "Manually Re-added OpenAI", apiKey: "sk" }],
        dismissedProviderIds: [OPENAI_ID],
        assistants: [],
      } as any,
    });
    const ids = providerIds(state);
    expect(ids.filter((x) => x === OPENAI_ID)).toHaveLength(1); // kept without duplication
  });

  test("tombstone deduplication", () => {
    const state = normalizeState({
      settings: {
        providers: [],
        dismissedProviderIds: [OPENAI_ID, OPENAI_ID, 42 as unknown as string],
        assistants: [],
      } as any,
    });
    expect(state.settings.dismissedProviderIds).toEqual([OPENAI_ID]);
  });
});

describe("preset assistant deletion tombstones", () => {
  test("no tombstone: missing preset assistants are backfilled", () => {
    const state = normalizeState({
      settings: { providers: [], assistants: [{ id: "my-assistant", name: "My Assistant" }] as any } as any,
    });
    expect(assistantIds(state)).toContain(PRESET_ASSISTANT_ID);
  });

  test("with tombstone: deleted preset assistant stays deleted, custom assistant unaffected", () => {
    const state = normalizeState({
      settings: {
        providers: [],
        assistants: [{ id: "my-assistant", name: "My Assistant" }],
        dismissedAssistantIds: [PRESET_ASSISTANT_ID],
      } as any,
    });
    const ids = assistantIds(state);
    expect(ids).not.toContain(PRESET_ASSISTANT_ID);
    expect(ids).toContain("my-assistant");
  });
});
