// conversations/auxiliary — Behavior matrix lock for unconfigured default models.
//
// Background: when no fast model was configured, every turn ended with two failure toasts (title/suggestion
// generation failed). Root cause: modelExists treated the AUTO sentinel (factory default fastModelId) as configured,
// so auxiliary tasks fired requests; findModel missed the sentinel id -> fell back to first provider + guessed
// "auto"->gpt-4o-mini, causing 400 on providers without that model.
//
// Unconfigured behavior tiers for the six default models (locked here):
//   Fast model         = silent tier (null -> caller skips; title falls back to first message, no suggestions);
//   Translate/compact  = fallback tier (falls back to conversationModelIdFor, inline at call sites);
//   Prompt optimize    = fallback tier (system.ts endpoint, falls back via conversation id);
//   OCR                = error tier (requireOcrModelId throws clear error);
//   Image generation   = error tier (guarded at image-gen.ts entry, not in this file).
// Manual 'Regenerate title' endpoint is an exception (explicit user click) and falls back to conversation model — so
// conversationModelIdFor remains an exported public helper.
import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.RIKKAHUB_PC_DATA_DIR = mkdtempSync(join(tmpdir(), "rkh-fastmodel-test-"));

import type { Conversation, State } from "../foundation/types";
import { setState, state } from "../persistence/json-store";
import { conversationModelIdFor, modelExists, requireOcrModelId, resolveFastModelId, resolvePostGenerationModelIds } from "./auxiliary";
import { DEFAULT_AUTO_MODEL_ID } from "../model-providers";

const CONVERSATION = { id: "c1", assistantId: "a1" } as unknown as Conversation;

beforeAll(() => {
  setState({
    settings: {
      assistantId: "a1",
      // Assistant does not override model -> effective model = global chatModelId.
      assistants: [{ id: "a1", chatModelId: null }],
      chatModelId: "chat-model-uuid",
      fastModelId: DEFAULT_AUTO_MODEL_ID,
      providers: [
        {
          id: "p1",
          type: "openai",
          baseUrl: "http://127.0.0.1:0",
          models: [{ id: "chat-model-uuid", modelId: "gpt-x" }, { id: "fast-model-uuid", modelId: "gpt-mini" }],
        },
      ],
    },
  } as unknown as State);
});

describe("modelExists: AUTO sentinel is not configured", () => {
  test("sentinel and empty values return false", () => {
    expect(modelExists(DEFAULT_AUTO_MODEL_ID)).toBe(false);
    expect(modelExists("")).toBe(false);
    expect(modelExists(null)).toBe(false);
    expect(modelExists(undefined)).toBe(false);
  });

  test("recognizes real configured models (by both id and modelId)", () => {
    expect(modelExists("chat-model-uuid")).toBe(true);
    expect(modelExists("gpt-mini")).toBe(true);
  });

  test("returns false for nonexistent id (stale setting after model deletion)", () => {
    expect(modelExists("deleted-model-uuid")).toBe(false);
  });
});

describe("resolveFastModelId: returns null when unconfigured (caller skips silently)", () => {
  test("never configured (AUTO sentinel) -> null, no guessing or error", () => {
    state.settings.fastModelId = DEFAULT_AUTO_MODEL_ID;
    expect(resolveFastModelId()).toBeNull();
  });

  test("explicitly unset (empty string) -> null", () => {
    state.settings.fastModelId = "";
    expect(resolveFastModelId()).toBeNull();
  });

  test("returns configured real model", () => {
    state.settings.fastModelId = "fast-model-uuid";
    expect(resolveFastModelId()).toBe("fast-model-uuid");
  });

  test("configured model deleted -> null (stale id must not trigger guessing)", () => {
    state.settings.fastModelId = "deleted-model-uuid";
    expect(resolveFastModelId()).toBeNull();
  });
});

describe("resolvePostGenerationModelIds: sub-feature toggle gate (single decision point)", () => {
  // Toggle semantics: title off = fall back to first-message naming; suggestions off = skip.
  // Disabled behaves identically to unconfigured, so returning null per channel adds zero caller branches.
  test("legacy state without toggle fields (pre-upgrade) -> treated as enabled", () => {
    state.settings.fastModelId = "fast-model-uuid";
    Reflect.deleteProperty(state.settings, "enableSuggestion");
    Reflect.deleteProperty(state.settings, "titleGenerationEnabled");
    expect(resolvePostGenerationModelIds()).toEqual({ title: "fast-model-uuid", suggestion: "fast-model-uuid" });
  });

  test("both toggles on by default -> both channels use fast model", () => {
    state.settings.enableSuggestion = true;
    state.settings.titleGenerationEnabled = true;
    expect(resolvePostGenerationModelIds()).toEqual({ title: "fast-model-uuid", suggestion: "fast-model-uuid" });
  });

  test("title off only -> title channel null (text fallback), suggestions unaffected", () => {
    state.settings.titleGenerationEnabled = false;
    expect(resolvePostGenerationModelIds()).toEqual({ title: null, suggestion: "fast-model-uuid" });
    state.settings.titleGenerationEnabled = true;
  });

  test("suggestions off only -> suggestion channel null (skipped), title unaffected", () => {
    state.settings.enableSuggestion = false;
    expect(resolvePostGenerationModelIds()).toEqual({ title: "fast-model-uuid", suggestion: null });
    state.settings.enableSuggestion = true;
  });

  test("both channels stay null when fast model is unconfigured regardless of toggles", () => {
    state.settings.fastModelId = DEFAULT_AUTO_MODEL_ID;
    expect(resolvePostGenerationModelIds()).toEqual({ title: null, suggestion: null });
    state.settings.fastModelId = "fast-model-uuid";
  });
});

describe("conversationModelIdFor: fallback for manual title regeneration", () => {
  test("assistant without override -> global chatModelId", () => {
    state.settings.assistants = [{ id: "a1", chatModelId: null }] as never;
    expect(conversationModelIdFor(CONVERSATION)).toBe("chat-model-uuid");
  });

  test("assistant with override -> assistant model", () => {
    state.settings.assistants = [{ id: "a1", chatModelId: "fast-model-uuid" }] as never;
    expect(conversationModelIdFor(CONVERSATION)).toBe("fast-model-uuid");
    state.settings.assistants = [{ id: "a1", chatModelId: null }] as never;
  });
});

// ── Unconfigured behavior matrix for the six default models ─────────
//   Fallback tier (translate/compact/prompt optimize): modelExists false -> conversationModelIdFor fallback.
//     Translate/compact inline this ternary at call sites; prompt optimize uses system.ts endpoint.
//   Silent tier (fast model): null, see above.
//   Error tier (OCR): requireOcrModelId throws a clear error instead of returning "".
//     (Image generation is also error tier in media/image-gen.ts, guarded at its call site.)
describe("requireOcrModelId: error tier (throws when unconfigured)", () => {
  test("unconfigured (sentinel/empty/stale) -> throws error with Settings guidance", () => {
    for (const idValue of [DEFAULT_AUTO_MODEL_ID, "", "deleted-model-uuid"]) {
      state.settings.ocrModelId = idValue;
      expect(() => requireOcrModelId()).toThrow(/OCR/);
      expect(() => requireOcrModelId()).toThrow(/Settings/i);
    }
  });

  test("configured -> returns as-is without guessing", () => {
    state.settings.ocrModelId = "chat-model-uuid";
    expect(requireOcrModelId()).toBe("chat-model-uuid");
  });
});
