// End-to-end unit tests for Google streaming tool loop (mocking fetch with Gemini SSE).
import { afterAll, describe, expect, mock, test } from "bun:test";

// Spread real module to override only target exports.
import * as actualLogs from "../api/logs";
import * as actualSse from "../api/sse";

mock.module("../api/logs", () => ({ ...actualLogs, addLog: () => {} }));
mock.module("../api/sse", () => ({ ...actualSse, touchStream: () => {} }));

const { streamGoogleChatWithTools } = await import("./providers");

const assistant = { id: "a1", mcpServers: [] } as never;
const providerItem = { id: "p1", name: "Gemini Test" } as never;

function sse(chunks: unknown[]): string {
  return chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("");
}

const toolRoundStream = sse([
  {
    candidates: [{ content: { parts: [
      { text: "First line" },
      { functionCall: { name: "do_it", args: { a: 1 } }, thoughtSignature: "tsig" },
    ] } }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
  },
]);

const finalRoundStream = sse([
  { candidates: [{ content: { parts: [{ text: "Done" }] } }], usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 3 } },
]);

const realFetch = globalThis.fetch;
afterAll(() => {
  globalThis.fetch = realFetch;
});

describe("streamGoogleChatWithTools", () => {
  test("functionCall round -> modelParts replay (with thoughtSignature) + functionResponse -> final text", async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const streams = [toolRoundStream, finalRoundStream];
    globalThis.fetch = (async (url: unknown, init: RequestInit) => {
      requests.push({ url: String(url), body: JSON.parse(String(init.body)) });
      return new Response(streams.shift() ?? "", { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;

    const executed: Array<{ name: string; args: string }> = [];
    const hooks = {
      conversation: { id: "c1", title: "t" },
      node: { id: "n1" },
      message: { id: "m1", role: "ASSISTANT", parts: [] as unknown[], annotations: [], createdAt: 0, finishedAt: null },
      sink: () => {},
      executeTool: async (call: { function: { name: string; arguments: string } }) => {
        executed.push({ name: call.function.name, args: call.function.arguments });
        return { output: [{ type: "text", text: "tool output" }] };
      },
    } as never;

    const out = await streamGoogleChatWithTools(
      "https://gen.test/v1beta/",
      { "x-goog-api-key": "api-key" },
      "gemini-test",
      { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
      providerItem,
      assistant,
      undefined,
      hooks,
    );

    // joinTextWithNewline: round 1 "First line" + \n + "Done"
    expect(out).toBe("First line\nDone");
    expect(executed).toEqual([{ name: "do_it", args: '{"a":1}' }]);
    // Auth uses x-goog-api-key header instead of ?key= query param
    expect(requests[0]!.url).toContain(":streamGenerateContent?alt=sse");
    expect(requests[0]!.url).not.toContain("key=api-key");

    const secondContents = requests[1]!.body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    expect(secondContents).toHaveLength(3);
    const modelReplay = secondContents[1]!;
    expect(modelReplay.role).toBe("model");
    expect(modelReplay.parts).toEqual([
      { text: "First line" },
      { functionCall: { name: "do_it", args: { a: 1 } }, thoughtSignature: "tsig" },
    ]);
    const responseTurn = secondContents[2]!;
    expect(responseTurn.role).toBe("user");
    const fr = responseTurn.parts[0]!.functionResponse as { name: string; response: { result: unknown } };
    expect(fr.name).toBe("do_it");
    expect(String(fr.response.result)).toContain("tool output");
  });

  test("single round without tools returns text directly", async () => {
    globalThis.fetch = (async () => new Response(finalRoundStream, { status: 200, headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch;
    const hooks = {
      conversation: { id: "c1", title: "t" },
      node: { id: "n1" },
      message: { id: "m1", role: "ASSISTANT", parts: [] as unknown[], annotations: [], createdAt: 0, finishedAt: null },
      sink: () => {},
      executeTool: async () => ({ output: [] }),
    } as never;
    const out = await streamGoogleChatWithTools("https://gen.test/v1beta/", {}, "m", { contents: [] }, providerItem, assistant, undefined, hooks);
    expect(out).toBe("Done");
  });

  // promptFeedback.blockReason must surface as UpstreamStreamError rather than being swallowed.
  test("promptFeedback.blockReason surfaces as rejection", async () => {
    const blockedStream = sse([{ promptFeedback: { blockReason: "SAFETY" } }]);
    globalThis.fetch = (async () => new Response(blockedStream, { status: 200, headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch;
    const hooks = {
      conversation: { id: "c1", title: "t" },
      node: { id: "n1" },
      message: { id: "m1", role: "ASSISTANT", parts: [] as unknown[], annotations: [], createdAt: 0, finishedAt: null },
      sink: () => {},
      executeTool: async () => ({ output: [] }),
    } as never;
    await expect(
      streamGoogleChatWithTools("https://gen.test/v1beta/", {}, "m", { contents: [] }, providerItem, assistant, undefined, hooks),
    ).rejects.toThrow("Gemini blocked: SAFETY");
  });
});

// Non-streaming mode uses generateContent endpoint returning a single JSON response.
describe("streamGoogleChatWithTools non-streaming mode", () => {
  const nsAssistant = { id: "a1", mcpServers: [], streamOutput: false } as never;
  const toolRoundJson = JSON.stringify({
    candidates: [{ content: { parts: [
      { text: "First line" },
      { functionCall: { name: "do_it", args: { a: 1 } }, thoughtSignature: "tsig" },
    ] } }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
  });
  const finalRoundJson = JSON.stringify({
    candidates: [{ content: { parts: [{ text: "Done" }] } }],
    usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 3 },
  });

  test("both rounds call generateContent with same functionCall replay", async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const payloads = [toolRoundJson, finalRoundJson];
    globalThis.fetch = (async (url: unknown, init: RequestInit) => {
      requests.push({ url: String(url), body: JSON.parse(String(init.body)) });
      return new Response(payloads.shift() ?? "{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;

    const executed: Array<{ name: string; args: string }> = [];
    const hooks = {
      conversation: { id: "c1", title: "t" },
      node: { id: "n1" },
      message: { id: "m1", role: "ASSISTANT", parts: [] as unknown[], annotations: [], createdAt: 0, finishedAt: null },
      sink: () => {},
      executeTool: async (call: { function: { name: string; arguments: string } }) => {
        executed.push({ name: call.function.name, args: call.function.arguments });
        return { output: [{ type: "text", text: "tool output" }] };
      },
    } as never;

    const out = await streamGoogleChatWithTools(
      "https://gen.test/v1beta/",
      { "x-goog-api-key": "api-key" },
      "gemini-test",
      { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
      providerItem,
      nsAssistant,
      undefined,
      hooks,
    );

    expect(out).toBe("First line\nDone");
    expect(executed).toEqual([{ name: "do_it", args: JSON.stringify({ a: 1 }) }]);
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request.url).toContain(":generateContent");
      expect(request.url).not.toContain("key=api-key");
      expect(request.url).not.toContain("streamGenerateContent");
    }
    const secondContents = requests[1]!.body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    expect(secondContents[1]!.parts).toEqual([
      { text: "First line" },
      { functionCall: { name: "do_it", args: { a: 1 } }, thoughtSignature: "tsig" },
    ]);
  });
});
