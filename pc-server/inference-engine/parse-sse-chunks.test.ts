// parseSseChunks unit tests (Batch 6 R3-7): SSE spec allows a single event's data to span multiple lines; joining yields
// the full payload. Regression: multi-line JSON was previously split line-by-line unconditionally, causing callers to swallow parse failures
// and silently drop content; single-line payloads and non-standard upstreams packing multiple single-line JSON events in one block remain unchanged.
import { describe, expect, test } from "bun:test";

import { parseSseChunks } from "./providers";

describe("parseSseChunks", () => {
  test("single-line data: parsed per block unchanged", () => {
    const text = 'data: {"a":1}\n\ndata: {"b":2}\n\n';
    expect(parseSseChunks(text)).toEqual(['{"a":1}', '{"b":2}']);
  });

  test("passes [DONE] through unchanged", () => {
    const text = 'data: {"a":1}\n\ndata: [DONE]\n\n';
    expect(parseSseChunks(text)).toEqual(['{"a":1}', "[DONE]"]);
  });

  test("multi-line data (pretty JSON): joined and returned whole for JSON.parse", () => {
    const pretty = '{\n  "choices": [\n    {"delta": {"content": "hi"}}\n  ]\n}';
    const text = pretty.split("\n").map((line) => `data: ${line}`).join("\n") + "\n\n";
    const chunks = parseSseChunks(text);
    expect(chunks).toHaveLength(1);
    expect(JSON.parse(chunks[0]!)).toEqual({ choices: [{ delta: { content: "hi" } }] });
  });

  test("multiple single-line JSON events in one block (non-standard upstream): falls back to line splitting", () => {
    const text = 'data: {"a":1}\ndata: {"b":2}\n\n';
    expect(parseSseChunks(text)).toEqual(['{"a":1}', '{"b":2}']);
  });

  test("CRLF event delimiter (\\r\\n\\r\\n, allowed by HTTP spec): parsed per event", () => {
    // Beta feedback regression (Kimi streaming stall): old /\n\n+/ failed to split CRLF streams,
    // buffering everything until stream end before fallback parsing (appearing as stall -> big dump).
    const text = 'data: {"a":1}\r\n\r\ndata: {"b":2}\r\n\r\ndata: [DONE]\r\n\r\n';
    expect(parseSseChunks(text)).toEqual(['{"a":1}', '{"b":2}', "[DONE]"]);
  });
});

describe("readOpenAiStream read loop framing (CRLF regression)", () => {
  test("CRLF upstream yields each event immediately without buffering to EOF", async () => {
    // Gate mechanism: first event must be parsed and delivered before stream ends to release the second chunk.
    // If regressed to buffering until EOF, gate never opens -> test times out with a clear signal.
    const { readOpenAiStream } = await import("./providers");
    const arrived: string[] = [];
    let releaseSecond!: () => void;
    const gate = new Promise<void>((resolve) => { releaseSecond = resolve; });
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"first chunk"}}]}\r\n\r\n'));
        await gate;
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"second chunk"}}]}\r\n\r\ndata: [DONE]\r\n\r\n'));
        controller.close();
      },
    });
    await readOpenAiStream(new Response(stream), (delta: { content?: string }) => {
      if (typeof delta?.content === "string" && delta.content) {
        arrived.push(delta.content);
        releaseSecond();
      }
    });
    expect(arrived).toEqual(["first chunk", "second chunk"]);
  }, 10_000);

  test("CRLF delimiter and empty data line filtering", () => {
    const text = 'data: {"a":1}\r\ndata:\r\n\r\n\r\n';
    expect(parseSseChunks(text)).toEqual(['{"a":1}']);
  });
});
