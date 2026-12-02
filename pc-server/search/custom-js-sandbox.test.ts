import { describe, expect, test } from "bun:test";
import { runSandboxedScript } from "./custom-js-sandbox";

describe("custom JS sandbox", () => {
  test("runs a script and returns its value", async () => {
    const value = await runSandboxedScript(
      "async function search(query) { return { query, n: 2 }; }",
      "search",
      ["hello"],
      async () => {
        throw new Error("fetch should not be called");
      },
    );
    expect(value).toEqual({ query: "hello", n: 2 });
  });

  test("routes fetch through the parent and hides host globals", async () => {
    const calls: string[] = [];
    const value = await runSandboxedScript(
      `async function search() {
        const res = await fetch("https://example.com/search");
        return {
          body: await res.text(),
          bun: typeof Bun,
          process: typeof process,
          globalBun: typeof globalThis.Bun,
          functionBlocked: (() => {
            try { Function("return 1")(); return false; } catch { return true; }
          })(),
        };
      }`,
      "search",
      [],
      async (url) => {
        calls.push(url);
        return { status: 200, ok: true, statusText: "OK", url, body: "ok" };
      },
    );
    expect(calls).toEqual(["https://example.com/search"]);
    expect(value).toEqual({
      body: "ok",
      bun: "undefined",
      process: "undefined",
      globalBun: "undefined",
      functionBlocked: true,
    });
  });
});
