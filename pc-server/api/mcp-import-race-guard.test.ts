// Full-audit H1/H2 regression: during long awaits in MCP sync/detail (tool sync handshake), backup restore/import
// replaces state.settings wholesale (bypassing per-id locks). Without a guard, upsertById would reinsert stale
// servers into the new settings. Guard = re-check identity before write: if the captured entry is gone -> 409.
// Driven via real routes with module mocks for timing:
//   - tools/mcp syncMcpServerTools -> controllable deferred (import happens before sync finishes)
//   - app-config updateSettings -> in-memory only, no disk write or broadcast
// Note: bun mock.module is global across test files, so spread real modules and override only target exports;
// never mock json-store (state is a live let binding).
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";

import type { State } from "../foundation/types";
import type { JsonValue } from "../foundation/types";
import type { Settings } from "../foundation/types/settings";
import { setState, state } from "../persistence/json-store";

import * as actualAppConfig from "../app-config";
import * as actualMcp from "../tools/mcp";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

let syncGate = deferred();
let gateEnabled = false;

mock.module("../app-config", () => ({
  ...actualAppConfig,
  updateSettings: (next: Settings) => { setState({ ...(state ?? {}), settings: next } as State); },
}));
mock.module("../tools/mcp", () => ({
  ...actualMcp,
  syncMcpServerTools: async (server: Record<string, JsonValue>) => {
    if (gateEnabled) await syncGate.promise;
    return {
      ...server,
      commonOptions: {
        ...(server.commonOptions as Record<string, JsonValue>),
        connected: true,
        tools: [{ name: "demo", enable: true }],
        lastSyncAt: Date.now(),
        lastSyncError: "",
      },
    };
  },
}));

const { handleSettingsRoutes } = await import("./handlers/settings");

const priorState = state;

function makeServer(id: string): Record<string, JsonValue> {
  return {
    id,
    type: "streamable_http",
    url: "http://localhost:9/mcp",
    commonOptions: { enable: true, name: id, headers: [], tools: [], lastSyncAt: null, lastSyncError: "", connected: false },
  };
}

function makeSettings(servers: Record<string, JsonValue>[]) {
  return {
    assistantId: "a1",
    assistants: [],
    providers: [],
    mcpServers: servers,
    proxyConfig: { type: "none" },
  };
}

function post(path: string, body: unknown): Promise<Response | null> {
  const request = new Request(`http://localhost/api/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return handleSettingsRoutes(request, new URL(request.url), path);
}

beforeAll(() => {
  setState({ settings: makeSettings([]) } as unknown as State);
});

afterAll(() => {
  setState(priorState);
});

describe("MCP import race guard (H1/H2)", () => {
  test("H1 sync: settings replaced during sync (server deleted by import) -> 409 and no resurrection", async () => {
    const server = makeServer("h1-srv");
    setState({ settings: makeSettings([server]) } as unknown as State);

    syncGate = deferred();
    gateEnabled = true;
    const pending = post("settings/mcp-server/sync", { serverId: "h1-srv" });
    await Bun.sleep(0); // Let route reach syncMcpServerTools await

    // Simulate backup restore: replace settings without this server
    setState({ settings: makeSettings([]) } as unknown as State);

    syncGate.resolve();
    gateEnabled = false;
    const response = await pending;
    expect(response?.status).toBe(409);
    expect((state.settings.mcpServers as JsonValue[]).length).toBe(0);
  });

  test("H2 detail update: settings replaced during save -> 409 and no resurrection", async () => {
    const server = makeServer("h2-srv");
    setState({ settings: makeSettings([server]) } as unknown as State);

    syncGate = deferred();
    gateEnabled = true;
    const pending = post("settings/mcp-server/detail", {
      ...server,
      commonOptions: { ...(server.commonOptions as Record<string, JsonValue>) },
    });
    await Bun.sleep(0);

    setState({ settings: makeSettings([]) } as unknown as State);

    syncGate.resolve();
    gateEnabled = false;
    const response = await pending;
    expect(response?.status).toBe(409);
    expect((state.settings.mcpServers as JsonValue[]).length).toBe(0);
  });

  test("control: detail save succeeds normally without interference", async () => {
    const server = makeServer("ok-srv");
    setState({ settings: makeSettings([server]) } as unknown as State);

    gateEnabled = false;
    const response = await post("settings/mcp-server/detail", { ...server });
    expect(response?.status).toBe(200);
    const items = state.settings.mcpServers as Array<Record<string, JsonValue>>;
    expect(items.length).toBe(1);
    const common = items[0].commonOptions as Record<string, JsonValue>;
    expect(common.connected).toBe(true);
  });

  test("control: newly created server still persists under concurrent import", async () => {
    setState({ settings: makeSettings([]) } as unknown as State);

    syncGate = deferred();
    gateEnabled = true;
    const server = makeServer("new-srv");
    const pending = post("settings/mcp-server/detail", { ...server });
    await Bun.sleep(0);

    // Import replaces settings; new creation has no stale writeback issue and should insert normally
    setState({ settings: makeSettings([]) } as unknown as State);

    syncGate.resolve();
    gateEnabled = false;
    const response = await pending;
    expect(response?.status).toBe(200);
    expect((state.settings.mcpServers as JsonValue[]).length).toBe(1);
  });
});
