// Batch 3 R3-3 regression: normalizeState must strip persisted mcpServers[].ssePostEndpoint.
// This field is a runtime session cache (often with sessionId) that was mistakenly saved to settings;
// it becomes invalid on restart. Stripping unconditionally on load also covers values restored from backups.
import { describe, expect, test } from "bun:test";
import { normalizeState } from "./state-load";
import type { JsonValue } from "../foundation/types";

function servers(state: ReturnType<typeof normalizeState>) {
  return state.settings.mcpServers as Array<Record<string, JsonValue>>;
}

describe("R3-3 mcpServers.ssePostEndpoint stripping", () => {
  test("persisted ssePostEndpoint is stripped while other fields are preserved", () => {
    const state = normalizeState({
      settings: {
        mcpServers: [
          {
            id: "s1",
            type: "sse",
            url: "https://mcp.example/sse",
            ssePostEndpoint: "https://mcp.example/messages?sessionId=stale",
            commonOptions: { enable: true, name: "X", headers: [], tools: [] },
          },
        ],
      } as any,
    });
    const s = servers(state)[0];
    expect("ssePostEndpoint" in s).toBe(false);
    expect(s.id).toBe("s1");
    expect(s.url).toBe("https://mcp.example/sse");
    expect((s.commonOptions as Record<string, JsonValue>).name).toBe("X");
  });

  test("streamable_http server without this field passes through unchanged", () => {
    const state = normalizeState({
      settings: {
        mcpServers: [{ id: "s2", type: "streamable_http", url: "https://mcp.example/mcp", commonOptions: { enable: true } }],
      } as any,
    });
    expect("ssePostEndpoint" in servers(state)[0]).toBe(false);
    expect(servers(state)[0].id).toBe("s2");
  });
});
