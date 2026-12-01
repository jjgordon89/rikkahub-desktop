// subprocess-engine/protocol.test.ts — Contract tests for line framing and JSON-RPC parsing (T4).
//
// Verification strategy (§6 T4): lock down the two pure functions in protocol.ts — createLineFramer
// (incremental line splitting) and parseJsonRpcLine (JSON-RPC classification) — fast and deterministic
// without spawning a real subprocess.

import { describe, expect, test } from "bun:test";

import { createLineFramer, parseJsonRpcLine, MAX_LINE_BYTES, type FrameYield } from "./protocol";

const encoder = new TextEncoder();

function frameLines(frames: FrameYield[]): string[] {
  return frames.filter((f): f is Extract<FrameYield, { type: "line" }> => f.type === "line").map((f) => f.text);
}

describe("createLineFramer line splitting", () => {
  test("complete line in a single chunk", () => {
    const frames: FrameYield[] = [];
    const framer = createLineFramer((f) => frames.push(f));
    framer.feed(encoder.encode('{"a":1}\n{"b":2}\n'));
    framer.flush();
    expect(frameLines(frames)).toEqual(['{"a":1}', '{"b":2}']);
  });

  test("buffers partial lines across chunks until newline arrives", () => {
    const frames: FrameYield[] = [];
    const framer = createLineFramer((f) => frames.push(f));
    framer.feed(encoder.encode('{"he'));
    expect(frames).toHaveLength(0); // Partial line not emitted yet
    framer.feed(encoder.encode('llo"}\nnext'));
    framer.flush();
    expect(frameLines(frames)).toEqual(['{"hello"}', "next"]);
  });

  test("handles both CRLF and LF (Windows subprocesses)", () => {
    const frames: FrameYield[] = [];
    const framer = createLineFramer((f) => frames.push(f));
    framer.feed(encoder.encode("a\r\nb\nc\r\n"));
    framer.flush();
    expect(frameLines(frames)).toEqual(["a", "b", "c"]);
  });

  test("drops empty lines and emits trailing partial line on flush", () => {
    const frames: FrameYield[] = [];
    const framer = createLineFramer((f) => frames.push(f));
    framer.feed(encoder.encode("\n\nlast-no-newline"));
    framer.flush();
    expect(frameLines(frames)).toEqual(["last-no-newline"]);
  });

  test("flags protocol violation when line exceeds guard limit and ignores subsequent frames", () => {
    const frames: FrameYield[] = [];
    const framer = createLineFramer((f) => frames.push(f));
    framer.feed(encoder.encode("x".repeat(MAX_LINE_BYTES + 1)));
    const violations = frames.filter((f) => f.type === "violation");
    expect(violations).toHaveLength(1);
    expect(framer.violated).toBe(true);
    frames.length = 0;
    framer.feed(encoder.encode("more\n"));
    expect(frames).toHaveLength(0); // Halted after violation
  });
});

describe("parseJsonRpcLine JSON-RPC classification", () => {
  test("request: has id and method", () => {
    const outcome = parseJsonRpcLine('{"jsonrpc":"2.0","id":1,"method":"approve","params":{"x":1}}');
    expect(outcome).toEqual({ ok: true, message: { kind: "request", id: 1, method: "approve", params: { x: 1 } } });
  });

  test("response: has id without method (result)", () => {
    const outcome = parseJsonRpcLine('{"jsonrpc":"2.0","id":"abc","result":{"ok":true}}');
    expect(outcome).toEqual({ ok: true, message: { kind: "response", id: "abc", result: { ok: true }, error: undefined } });
  });

  test("response: has id without method (error)", () => {
    const outcome = parseJsonRpcLine('{"jsonrpc":"2.0","id":2,"error":{"code":-1,"message":"boom"}}');
    expect(outcome.ok && outcome.message.kind === "response" && outcome.message.error?.message).toBe("boom");
  });

  test("notification: has method without id", () => {
    const outcome = parseJsonRpcLine('{"jsonrpc":"2.0","method":"delta","params":{"text":"hi"}}');
    expect(outcome).toEqual({ ok: true, message: { kind: "notification", method: "delta", params: { text: "hi" } } });
  });

  test("non-JSON line (subprocess log) -> ok:false without throwing", () => {
    const outcome = parseJsonRpcLine("[info] starting up...");
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.reason).toContain("Non-JSON");
  });

  test("neither id nor method -> ok:false", () => {
    const outcome = parseJsonRpcLine('{"foo":1}');
    expect(outcome.ok).toBe(false);
  });
});
