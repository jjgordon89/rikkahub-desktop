// api/proxy-merge.test.ts — Field-level merge contract for settings/proxy (explicit empty string clears).
import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.RIKKAHUB_PC_DATA_DIR = mkdtempSync(join(tmpdir(), "rkh-proxy-merge-test-"));

import type { State } from "../foundation/types";
import { setState, state } from "../persistence/json-store";
import { handleSettingsRoutes } from "./handlers/settings";

async function postProxy(body: unknown): Promise<Response | null> {
  const url = new URL("http://127.0.0.1/api/settings/proxy");
  const request = new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return handleSettingsRoutes(request, url, "settings/proxy");
}

beforeEach(() => {
  setState({
    settings: {
      proxyConfig: {
        mode: "manual",
        url: "http://127.0.0.1:7890",
        username: "alice",
        password: "secret",
        bypassRules: "*.corp",
        userAgent: "Custom/1.0",
      },
    },
  } as unknown as State);
});

describe("settings/proxy field-level merge", () => {
  test("sending only userAgent preserves proxy fields", async () => {
    const res = await postProxy({ userAgent: "Other/2.0" });
    expect(res?.status).toBe(200);
    expect(state.settings.proxyConfig).toEqual({
      mode: "manual",
      url: "http://127.0.0.1:7890",
      username: "alice",
      password: "secret",
      bypassRules: "*.corp",
      userAgent: "Other/2.0",
    });
  });

  test("sending only proxy fields preserves userAgent", async () => {
    await postProxy({ mode: "auto", url: "", username: "", password: "", bypassRules: "" });
    expect(state.settings.proxyConfig.mode).toBe("auto");
    expect(state.settings.proxyConfig.url).toBe("");
    expect(state.settings.proxyConfig.userAgent).toBe("Custom/1.0");
  });

  test("explicit empty string clears field", async () => {
    await postProxy({ username: "" });
    expect(state.settings.proxyConfig.username).toBe("");
    expect(state.settings.proxyConfig.password).toBe("secret");
  });

  test("SOCKS URL is rejected without mutating state", async () => {
    const res = await postProxy({ url: "socks5://127.0.0.1:1080" });
    expect(res?.status).toBe(400);
    expect(state.settings.proxyConfig.url).toBe("http://127.0.0.1:7890");
  });
});
