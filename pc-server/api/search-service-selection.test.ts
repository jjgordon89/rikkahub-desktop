// api/search-service-selection.test.ts — Adding/deleting search services in Settings must not
// hijack the active conversation search service; deleting shifts index or falls back to replacement.
import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.RIKKAHUB_PC_DATA_DIR = mkdtempSync(join(tmpdir(), "rkh-search-selection-test-"));

import type { State } from "../foundation/types";
import { setState, state } from "../persistence/json-store";
import { handleSettingsRoutes } from "./handlers/settings";

function call(method: string, path: string, body?: unknown) {
  const url = new URL(`http://127.0.0.1/api/${path}`);
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { "Content-Type": "application/json" };
    init.body = JSON.stringify(body);
  }
  return handleSettingsRoutes(new Request(url, init), url, path);
}

beforeEach(() => {
  setState({
    settings: {
      searchServices: ["a", "b", "c", "d"].map((id) => ({ id, type: "tavily", name: id })),
      searchServiceSelected: 2,
      dismissedSearchServiceTypes: [],
    },
  } as unknown as State);
});

describe("search service CRUD and active selection", () => {
  test("creating a service does not change active service", async () => {
    const res = await call("POST", "settings/search/service/detail", { id: "e", type: "exa", name: "e" });
    expect(res?.status).toBe(200);
    expect(state.settings.searchServices).toHaveLength(5);
    expect(state.settings.searchServiceSelected).toBe(2);
  });

  test("deleting an item before the active service keeps the same active service", async () => {
    const res = await call("DELETE", "settings/search/service/a");
    expect(res?.status).toBe(200);
    const current = state.settings.searchServices[state.settings.searchServiceSelected] as { id: string };
    expect(current.id).toBe("c");
  });

  test("deleting the active service falls back to replacement", async () => {
    await call("DELETE", "settings/search/service/c");
    const current = state.settings.searchServices[state.settings.searchServiceSelected] as { id: string };
    expect(current.id).toBe("d");
  });
});
