import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  CUSTOM_JS_DISABLED_MESSAGE,
  evaluateCustomJsFunction,
  isCustomJsExecutionEnabled,
  requireCustomJsExecutionEnabled,
  scrubCustomJsWorkerEnv,
} from "./custom-js";
import { setState, state } from "../persistence/json-store";
import type { State } from "../foundation/types";
import { SsrfBlockedError } from "./ssrf";

const priorState = state;
beforeAll(() => {
  setState({ settings: { enableCustomJsExecution: false } } as unknown as State);
});
afterAll(() => {
  setState(priorState);
});

describe("custom_js opt-in gate", () => {
  test("disabled by default / when flag is false", () => {
    state.settings.enableCustomJsExecution = false;
    expect(isCustomJsExecutionEnabled()).toBe(false);
    expect(() => requireCustomJsExecutionEnabled()).toThrow(CUSTOM_JS_DISABLED_MESSAGE);
  });

  test("enabled when settings flag is true", () => {
    state.settings.enableCustomJsExecution = true;
    expect(isCustomJsExecutionEnabled()).toBe(true);
    expect(() => requireCustomJsExecutionEnabled()).not.toThrow();
    state.settings.enableCustomJsExecution = false;
  });
});

describe("scrubCustomJsWorkerEnv", () => {
  test("strips secret-like keys and sets worker flag", () => {
    const env = scrubCustomJsWorkerEnv({
      PATH: "/usr/bin",
      RIKKAHUB_PASSWORD: "secret",
      OPENAI_API_KEY: "sk-test",
      HOME: "/tmp",
      RIKKAHUB_EXTRACT_WORKER: "1",
    });
    expect(env.PATH).toBe("/usr/bin");
    expect(env.HOME).toBe("/tmp");
    expect(env.RIKKAHUB_CUSTOM_JS_WORKER).toBe("1");
    expect(env.RIKKAHUB_PASSWORD).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.RIKKAHUB_EXTRACT_WORKER).toBeUndefined();
  });
});

describe("evaluateCustomJsFunction", () => {
  test("runs a pure script with injected args", async () => {
    const result = await evaluateCustomJsFunction(
      `async function search(query, maxResults) { return { items: [{ title: query, url: "https://example.com", text: String(maxResults) }] }; }`,
      "search",
      ["hello", 3],
    );
    expect(result.items[0].title).toBe("hello");
    expect(result.items[0].text).toBe("3");
  });

  test("SSRF-gates fetch helper against private targets", async () => {
    await expect(
      evaluateCustomJsFunction(
        `async function search() { await fetch("http://127.0.0.1/"); return { items: [] }; }`,
        "search",
        [],
      ),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
  });
});
