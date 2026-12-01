// Batch 3 R3-2 regression: SSE MCP handshake budget follows outer timeoutMs instead of failing
// on a per-read 1s reject. Previously, >1s server silence (cold start / high latency) failed handshake;
// now a 1s tick wakes up to re-check budget, succeeding as long as endpoint arrives within total budget.
import { describe, expect, test } from "bun:test";

import { readMcpSseUntilEndpoint } from "./mcp";

// Build an SSE response body: stay silent for delayMs, then optionally emit endpoint event; endless=true never emits.
function sseResponse(opts: { delayMs: number; endpoint?: string; endless?: boolean }): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      await new Promise((r) => setTimeout(r, opts.delayMs));
      if (opts.endless) {
        // Emit an unrelated comment frame to prove bytes arrived without endpoint, then hang until canceled.
        controller.enqueue(encoder.encode(": keepalive\n\n"));
        return;
      }
      controller.enqueue(encoder.encode(`event: endpoint\ndata: ${opts.endpoint}\n\n`));
      controller.close();
    },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
}

describe("readMcpSseUntilEndpoint(R3-2)", () => {
  test("handshake succeeds when endpoint event arrives after >1s silence", async () => {
    const res = sseResponse({ delayMs: 1300, endpoint: "/messages?sessionId=abc" });
    const endpoint = await readMcpSseUntilEndpoint(res, 15000);
    expect(endpoint).toBe("/messages?sessionId=abc");
  });

  test("fails only after exceeding total budget without endpoint (error includes budget seconds)", async () => {
    const res = sseResponse({ delayMs: 0, endless: true });
    await expect(readMcpSseUntilEndpoint(res, 800)).rejects.toThrow(/timeout after 1s/);
  });
});
