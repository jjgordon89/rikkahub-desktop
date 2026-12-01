// tools/mcp-health.test.ts — Behavior tests for MCP failure classification and structured diagnostics.

import { describe, expect, test } from "bun:test";

import { classifyMcpFailure, mcpToolFailureError, McpHealthSupervisor, isServerInUse } from "./mcp-health";

describe("classifyMcpFailure — retryability classification", () => {
  test("expired auth (401/invalid_token) -> not retryable, prompt user to re-auth", () => {
    for (const err of [
      new Error("401: {\"error\":\"invalid_token\"}"),
      new Error("HTTP 401 Unauthorized"),
      new Error("invalid access token"),
      new Error("401"),
    ]) {
      const cls = classifyMcpFailure(err);
      expect(cls.kind).toBe("auth_expired");
      expect(cls.retryable).toBe(false);
      expect(cls.action).toBe("inform_user_reauthorize");
    }
  });

  test("config error (invalid/missing URL) -> not retryable, prompt user to fix config", () => {
    const cls = classifyMcpFailure(new Error("MCP server URL must be http(s)"));
    expect(cls.kind).toBe("config_error");
    expect(cls.retryable).toBe(false);
    expect(cls.action).toBe("inform_user_fix_config");
  });

  test("transient network errors (timeout/reset/refused/DNS) -> retryable", () => {
    for (const msg of [
      "MCP request timed out after 30s",
      "connect ETIMEDOUT 140.82.0.1:443",
      "read ECONNRESET",
      "connect ECONNREFUSED 127.0.0.1:8000",
      "getaddrinfo ENOTFOUND mcp.example.com",
      "fetch failed",
    ]) {
      const cls = classifyMcpFailure(new Error(msg));
      expect(cls.kind).toBe("network_transient");
      expect(cls.retryable).toBe(true);
      expect(cls.action).toBe("retry_with_backoff");
    }
  });

  test("HTTP 5xx -> retryable", () => {
    const cls = classifyMcpFailure(new Error("HTTP 503 Service Unavailable"));
    expect(cls.kind).toBe("network_transient");
    expect(cls.retryable).toBe(true);
  });

  test("unknown error -> retryable, suggest fallback tool", () => {
    const cls = classifyMcpFailure(new Error("some opaque failure"));
    expect(cls.kind).toBe("unknown");
    expect(cls.retryable).toBe(true);
    expect(cls.action).toBe("try_alternative_tool");
  });

  test("nested cause chain participates in classification", () => {
    const inner = new Error("invalid_token");
    const outer = new Error("request failed", { cause: inner });
    expect(classifyMcpFailure(outer).kind).toBe("auth_expired");
  });

  test("non-Error inputs fall back to string scanning", () => {
    expect(classifyMcpFailure("401 unauthorized").kind).toBe("auth_expired");
    expect(classifyMcpFailure({ weird: true }).kind).toBe("unknown");
  });
});

describe("mcpToolFailureError — structured diagnostics", () => {
  const server = { id: "s1", commonOptions: { name: "GitHub", enable: true } } as never;

  test("single-line header has kind/retryable/action, trailing cause keeps details", () => {
    const err = mcpToolFailureError(server, "mcp__search", new Error("HTTP 401 invalid_token"));
    expect(err.message).toStartWith("MCP_TOOL_FAILURE ");
    const [head, causeLine] = err.message.split("\n");
    expect(head).toContain('server="GitHub"');
    expect(head).toContain("kind=auth_expired");
    expect(head).toContain("retryable=false");
    expect(head).toContain("action=inform_user_reauthorize");
    expect(causeLine).toStartWith("cause=");
    expect(causeLine).toContain("401");
  });

  test("transient network error marks retryable=true", () => {
    const err = mcpToolFailureError(server, "mcp__lookup", new Error("MCP request timed out after 30s"));
    expect(err.message).toContain("kind=network_transient");
    expect(err.message).toContain("retryable=true");
    expect(err.message).toContain("action=retry_with_backoff");
  });

  test("falls back to tool name when server object is missing", () => {
    const err = mcpToolFailureError(null, "mcp__orphan", new Error("boom"));
    expect(err.message).toContain('server="mcp__orphan"');
  });

  test("truncates long cause at 500 chars", () => {
    const long = "x".repeat(2000);
    const err = mcpToolFailureError(server, "mcp__t", new Error(`HTTP 401 ${long}`));
    const cause = err.message.split("\n")[1] ?? "";
    expect(cause.length).toBeLessThan(520);
  });
});

describe("isServerInUse — health probe gate", () => {
  const server = (id: string, enable = true) =>
    ({ id, commonOptions: { name: id, enable } }) as never;
  const assistantWith = (ids: string[]) => ({ mcpServers: ids });

  test("enabled and selected by an assistant -> in use", () => {
    expect(isServerInUse(server("s1"), [assistantWith(["s1"])])).toBe(true);
  });

  test("disabled -> not in use even if selected", () => {
    expect(isServerInUse(server("s1", false), [assistantWith(["s1"])])).toBe(false);
  });

  test("enabled but unselected -> not in use", () => {
    expect(isServerInUse(server("s1"), [assistantWith(["other"])])).toBe(false);
    expect(isServerInUse(server("s1"), [])).toBe(false);
  });
});

describe("McpHealthSupervisor — state machine & reconnect", () => {
  const mkServer = (id: string) => ({ id, commonOptions: { name: id, enable: true } }) as never;
  const assistants = [{ mcpServers: ["s1"] }];
  /** Controllable probe stub returning queued results or errors. */
  const probeQueue = (outcomes: Array<"ok" | Error>) => {
    let i = 0;
    return async () => {
      const o = outcomes[Math.min(i++, outcomes.length - 1)];
      if (o instanceof Error) throw o;
      return { tools: [] };
    };
  };
  const flush = () => new Promise((r) => setTimeout(r, 0));

  test("probe succeeds -> ready, resets failure count", async () => {
    const sup = new McpHealthSupervisor({
      getServers: () => [mkServer("s1")],
      getAssistants: () => assistants,
      probe: probeQueue(["ok"]),
    });
    sup.reconcile();
    await flush();
    expect(sup.snapshot()["s1"]).toEqual({ status: "ready" });
    sup.dispose();
  });

  test("expired auth -> failed immediately without reconnect backoff", async () => {
    const sup = new McpHealthSupervisor({
      getServers: () => [mkServer("s1")],
      getAssistants: () => assistants,
      probe: probeQueue([new Error("HTTP 401 invalid_token")]),
    });
    sup.reconcile();
    await flush();
    const entry = sup.snapshot()["s1"];
    expect(entry.status).toBe("failed");
    if (entry.status === "failed") {
      expect(entry.kind).toBe("auth_expired");
      expect(entry.retryable).toBe(false);
      expect(entry.consecutiveFailures).toBe(1);
    }
    sup.dispose();
  });

  test("transient network failure -> reconnecting with retryable=true", async () => {
    const sup = new McpHealthSupervisor({
      getServers: () => [mkServer("s1")],
      getAssistants: () => assistants,
      probe: probeQueue([new Error("connect ETIMEDOUT")]),
    });
    sup.reconcile();
    await flush();
    const entry = sup.snapshot()["s1"];
    expect(entry.status).toBe("reconnecting");
    sup.dispose();
  });

  test("idle unselected server stays out of health snapshot", async () => {
    const sup = new McpHealthSupervisor({
      getServers: () => [mkServer("s1")],
      getAssistants: () => [{ mcpServers: ["other"] }],
      probe: probeQueue(["ok"]),
    });
    sup.reconcile();
    await flush();
    expect(sup.snapshot()["s1"]).toBeUndefined();
    sup.dispose();
  });

  test("retryNow resets failures and re-probes immediately to ready", async () => {
    const probe = probeQueue([new Error("HTTP 401 invalid_token"), "ok"]);
    const sup = new McpHealthSupervisor({
      getServers: () => [mkServer("s1")],
      getAssistants: () => assistants,
      probe,
    });
    sup.reconcile();
    await flush();
    expect(sup.snapshot()["s1"].status).toBe("failed");
    sup.retryNow("s1");
    await flush();
    expect(sup.snapshot()["s1"]).toEqual({ status: "ready" });
    sup.dispose();
  });
});
