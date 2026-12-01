// subprocess-engine/process-bridge.test.ts — End-to-end contract tests for subprocess lifecycle and event bridge (T4).
//
// Drives the skeleton with a real subprocess (bun -e script), locking core T4 acceptance:
// real stdout stream -> line stream -> JSON-RPC -> GenerationEvent. Covers frame mapping,
// crash attribution, cancel tree-kill, and terminal settlement (bridge emits error/abort if engine omits finished).
//
// Interaction: start gets session, writes stdin to drive fake engine, then awaits drain for all events —
// matching the real adapter flow (handshake/prompt first, then stream).

import { describe, expect, test } from "bun:test";

import type { GenerationEvent } from "../inference-engine/events";
import { spawnSubprocess, startSubprocessBridge, type JsonRpcMessage } from "./index";

/** Current bun executable (cross-platform: process.execPath resolves to bun/bun.exe). */
const BUN = process.execPath;

/** Minimal "fake engine": reads one JSON line as prompt from stdin, emits NDJSON frames to stdout.
 *  mode controls behavior: stream (normal) / no-terminal (omits finished) / crash / hang. */
function fakeEngineScript(mode: string): string {
  const common = `
    const readline = require("node:readline");
    const rl = readline.createInterface({ input: process.stdin });
    const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
  `;
  if (mode === "stream") {
    return `${common}
      rl.on("line", (line) => {
        const prompt = JSON.parse(line);
        send({ method: "delta", params: { text: "part:" + prompt.text } });
        send({ method: "delta", params: { text: "|full" } });
        send({ method: "finished", params: { content: "part:" + prompt.text + "|full" } });
        process.exit(0);
      });
    `;
  }
  if (mode === "no-terminal") {
    return `${common}
      rl.on("line", () => { send({ method: "delta", params: { text: "partial" } }); process.exit(0); });
    `;
  }
  if (mode === "crash") {
    return `${common}
      rl.on("line", () => { console.error("engine internal crash"); process.exit(3); });
    `;
  }
  // hang: receives prompt, stays silent until killed -> tests cancel tree-kill.
  return `${common}
    rl.on("line", () => { /* intentionally silent, hang */ });
    setInterval(() => {}, 1000);
  `;
}

/** Minimal mapper: delta -> text_delta, finished -> finished. */
function fakeMapper(message: JsonRpcMessage): GenerationEvent[] {
  if (message.kind !== "notification") return [];
  const params = (message.params ?? {}) as { text?: string; content?: string };
  if (message.method === "delta" && params.text) return [{ kind: "text_delta", text: params.text }];
  if (message.method === "finished") return [{ kind: "finished", content: params.content ?? "", stopReason: "stop" }];
  return [];
}

function texts(events: GenerationEvent[]): string {
  return events.filter((e): e is Extract<GenerationEvent, { kind: "text_delta" }> => e.kind === "text_delta")
    .map((e) => e.text)
    .join("");
}

describe("spawnSubprocess lifecycle", () => {
  test("nonexistent command -> spawn_not_found without throwing", async () => {
    const handle = spawnSubprocess({ cmd: "definitely-not-a-real-binary-xyz-123" });
    const info = await handle.exited;
    expect(info.kind).toBe("spawn_not_found");
  });

  test("crash exit -> crashed + exit code + stderr tail", async () => {
    const handle = spawnSubprocess({ cmd: BUN, args: ["-e", fakeEngineScript("crash")] });
    handle.writeLine(JSON.stringify({ text: "trigger" }));
    const info = await handle.exited;
    expect(info.kind).toBe("crashed");
    expect(info.exitCode).toBe(3);
    expect(info.stderrTail).toContain("engine internal crash");
  }, 20_000);

  test("cancel (kill process tree) -> cancelled, not crashed", async () => {
    const controller = new AbortController();
    const handle = spawnSubprocess({ cmd: BUN, args: ["-e", fakeEngineScript("hang")], signal: controller.signal });
    handle.writeLine(JSON.stringify({ text: "hang me" }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    controller.abort();
    const info = await handle.exited;
    expect(info.kind).toBe("cancelled");
    expect(info.cancelled).toBe(true);
  }, 20_000);
});

describe("startSubprocessBridge event bridge", () => {
  test("protocol frames -> GenerationEvent: ordered deltas + finished, clean exit", async () => {
    const session = startSubprocessBridge({ cmd: BUN, args: ["-e", fakeEngineScript("stream")], map: fakeMapper });
    session.handle.writeLine(JSON.stringify({ text: "hello" }));
    const { events, exit } = await session.drain();
    expect(exit.kind).toBe("clean_exit");
    expect(texts(events)).toBe("part:hello|full");
    expect(events.some((e) => e.kind === "finished")).toBe(true);
    // Clean exit with finished already emitted -> bridge does not append error/abort.
    expect(events.some((e) => e.kind === "error" || e.kind === "abort")).toBe(false);
  }, 20_000);

  test("clean exit without finished -> bridge emits error to close stream", async () => {
    const session = startSubprocessBridge({ cmd: BUN, args: ["-e", fakeEngineScript("no-terminal")], map: fakeMapper });
    session.handle.writeLine(JSON.stringify({ text: "halfway" }));
    const { events, exit } = await session.drain();
    expect(exit.kind).toBe("clean_exit");
    expect(texts(events)).toBe("partial");
    expect(events.some((e) => e.kind === "error")).toBe(true);
  }, 20_000);

  test("crash without terminal -> bridge emits error; cancel -> bridge emits abort", async () => {
    const crash = startSubprocessBridge({ cmd: BUN, args: ["-e", fakeEngineScript("crash")], map: fakeMapper });
    crash.handle.writeLine(JSON.stringify({ text: "boom" }));
    const crashResult = await crash.drain();
    expect(crashResult.exit.kind).toBe("crashed");
    expect(crashResult.events.some((e) => e.kind === "error")).toBe(true);

    const controller = new AbortController();
    const hung = startSubprocessBridge({ cmd: BUN, args: ["-e", fakeEngineScript("hang")], map: fakeMapper, signal: controller.signal });
    hung.handle.writeLine(JSON.stringify({ text: "hang" }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    controller.abort();
    const hungResult = await hung.drain();
    expect(hungResult.exit.kind).toBe("cancelled");
    expect(hungResult.events.some((e) => e.kind === "abort")).toBe(true);
  }, 20_000);

  test("onEvent live delivery matches drain accumulated sequence", async () => {
    const live: GenerationEvent[] = [];
    const session = startSubprocessBridge({
      cmd: BUN,
      args: ["-e", fakeEngineScript("stream")],
      map: fakeMapper,
      onEvent: (e) => live.push(e),
    });
    session.handle.writeLine(JSON.stringify({ text: "live" }));
    const { events } = await session.drain();
    expect(live).toEqual(events);
    expect(texts(live)).toBe("part:live|full");
  }, 20_000);

  test("non-protocol lines (subprocess logs) go to diagnostics without polluting event stream", async () => {
    const diagnostics: string[] = [];
    const script = `
      process.stdout.write("[info] engine startup log\\n");
      process.stdout.write(JSON.stringify({ method: "finished", params: { content: "done" } }) + "\\n");
      process.exit(0);
    `;
    const session = startSubprocessBridge({
      cmd: BUN,
      args: ["-e", script],
      map: fakeMapper,
      onDiagnostic: (note) => diagnostics.push(note),
    });
    const { events } = await session.drain();
    expect(diagnostics.some((d) => d.includes("non-protocol") || d.includes("Non-JSON"))).toBe(true);
    expect(events.some((e) => e.kind === "finished")).toBe(true);
  }, 20_000);
});
