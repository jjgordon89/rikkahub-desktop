// test-utils/fake-openai-sse.ts — Local fake OpenAI chat/completions SSE server
// Scripted turns: each POST consumes one turn; returns 500 once script is exhausted.

import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeSseToolCall {
  id: string;
  name: string;
  /** Full JSON argument string (emitted in a single frame). */
  arguments: string;
}

export interface FakeSseTurn {
  /** Assistant text content (emitted in a single frame). */
  content?: string;
  /** Tool calls for this turn (sets finish_reason to tool_calls). */
  toolCalls?: FakeSseToolCall[];
  usage?: { prompt_tokens: number; completion_tokens: number };
  /** Hook executed after receiving request and before writing response to simulate concurrent events. */
  beforeRespond?: () => void | Promise<void>;
}

export interface FakeOpenAiSseServer {
  baseUrl: string;
  /** Parsed JSON body of each received request for test assertions. */
  requests: Array<Record<string, unknown>>;
  close(): Promise<void>;
}

export async function startFakeOpenAiSse(turns: FakeSseTurn[]): Promise<FakeOpenAiSseServer> {
  const requests: Array<Record<string, unknown>> = [];
  let cursor = 0;
  const server = http.createServer(async (req, res) => {
    if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
      res.writeHead(404).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk.toString();
    requests.push(JSON.parse(body) as Record<string, unknown>);
    const turn = turns[cursor];
    cursor += 1;
    if (!turn) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "fake sse script exhausted" } }));
      return;
    }
    if (turn.beforeRespond) await turn.beforeRespond();
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const frame = (payload: object) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
    if (turn.content !== undefined) {
      frame({
        id: "chatcmpl-fake",
        object: "chat.completion.chunk",
        created: 0,
        model: "fake-model",
        choices: [{ index: 0, delta: { role: "assistant", content: turn.content }, finish_reason: null }],
      });
    }
    if (turn.toolCalls?.length) {
      frame({
        id: "chatcmpl-fake",
        object: "chat.completion.chunk",
        created: 0,
        model: "fake-model",
        choices: [{
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: turn.toolCalls.map((call, index) => ({
              index,
              id: call.id,
              type: "function",
              function: { name: call.name, arguments: call.arguments },
            })),
          },
          finish_reason: null,
        }],
      });
    }
    frame({
      id: "chatcmpl-fake",
      object: "chat.completion.chunk",
      created: 0,
      model: "fake-model",
      choices: [{ index: 0, delta: {}, finish_reason: turn.toolCalls?.length ? "tool_calls" : "stop" }],
      usage: turn.usage ?? { prompt_tokens: 7, completion_tokens: 5 },
    });
    res.write("data: [DONE]\n\n");
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: async () => {
      server.close();
      await once(server, "close");
    },
  };
}
