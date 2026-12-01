// api/default-models-toggles.test.ts — Persistence tests for fast-model feature toggles.
import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.RIKKAHUB_PC_DATA_DIR = mkdtempSync(join(tmpdir(), "rkh-default-models-test-"));

import type { State } from "../foundation/types";
import { setState, state } from "../persistence/json-store";
import { handleSettingsRoutes } from "./handlers/settings";

async function postDefaultModels(body: Record<string, unknown>): Promise<Response | null> {
  const url = new URL("http://127.0.0.1/api/settings/default-models");
  const request = new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return handleSettingsRoutes(request, url, "settings/default-models");
}

beforeAll(() => {
  setState({
    settings: {
      enableSuggestion: true,
      titleGenerationEnabled: true,
    },
  } as unknown as State);
});

describe("settings/default-models toggle persistence", () => {
  test("persists boolean toggle values", async () => {
    const res = await postDefaultModels({ enableSuggestion: false, titleGenerationEnabled: false });
    expect(res?.status).toBe(200);
    expect(state.settings.enableSuggestion).toBe(false);
    expect(state.settings.titleGenerationEnabled).toBe(false);
  });

  test("preserves omitted toggle when only one is sent", async () => {
    const res = await postDefaultModels({ enableSuggestion: true });
    expect(res?.status).toBe(200);
    expect(state.settings.enableSuggestion).toBe(true);
    expect(state.settings.titleGenerationEnabled).toBe(false);
  });

  test("ignores non-boolean values without overwriting existing state", async () => {
    const res = await postDefaultModels({ enableSuggestion: "yes", titleGenerationEnabled: 1 });
    expect(res?.status).toBe(200);
    expect(state.settings.enableSuggestion).toBe(true);
    expect(state.settings.titleGenerationEnabled).toBe(false);
  });
});
