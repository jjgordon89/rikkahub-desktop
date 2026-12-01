// subprocess-engine/bridge.ts — Subprocess event -> GenerationEvent translation base (T4).
//
// Counterpart to pi-engine/event-bridge.ts: translates out-of-process protocol messages into
// GenerationEvent, sharing the exact same output contract.
//
// Abstract base with no engine-specific mappings (owned by each adapter). Handles three engine-agnostic tasks:
//   1) Pipeline: spawn handle + line splitting + JSON-RPC parsing -> mapper;
//   2) Cancellation & tolerance: kills process tree on AbortSignal; logs non-JSON/malformed lines as diagnostics;
//   3) Terminal closure: emits abort/error if process exits without a terminal event.
//
// Split start/drain lifecycle: adapter calls start to get a handle (can write initial stdin prompt/handshake),
// then awaits drain for all events. Mappers hold any stateful correlation in their own closure.

import type { GenerationEvent } from "../inference-engine/events";
import { createLineFramer, parseJsonRpcLine, type FrameYield, type JsonRpcMessage } from "./protocol";
import { spawnSubprocess, type SpawnSubprocessOptions, type SubprocessHandle } from "./process";
import type { SubprocessExitInfo } from "./errors";

/** Adapter-supplied mapper translating one protocol message into 0..n GenerationEvents.
 *  Empty array = non-part message (lifecycle/heartbeat). Mappers manage their own closure state. */
export type SubprocessEventMapper = (message: JsonRpcMessage) => GenerationEvent[];

/** Options for starting a bridge session. */
export interface StartBridgeOptions extends Omit<SpawnSubprocessOptions, "onStdoutChunk"> {
  /** Protocol message -> GenerationEvent mapper (engine-specific, injected by adapter). */
  map: SubprocessEventMapper;
  /** Optional real-time event callback for streaming straight to sink; otherwise read all from drain. */
  onEvent?: (event: GenerationEvent) => void;
  /** Diagnostic callback for protocol violations / non-JSON lines (default console.warn). Never aborts. */
  onDiagnostic?: (note: string) => void;
}

/** Handle for an active bridge session. */
export interface SubprocessBridgeSession {
  /** Subprocess handle (write initial stdin prompt/handshake, cancel process tree). */
  readonly handle: SubprocessHandle;
  /** Await process exit and return the complete, terminally-closed GenerationEvent list and exit classification. */
  drain(): Promise<{ events: GenerationEvent[]; exit: SubprocessExitInfo }>;
}

/** Start a subprocess bridge session: spawn process, wire pipeline, return handle for stdin driving.
 *  Real-time onEvent and final drain share the same accumulated event list. */
export function startSubprocessBridge(options: StartBridgeOptions): SubprocessBridgeSession {
  const { map, onEvent, onDiagnostic = (note) => console.warn(`[subprocess-engine] ${note}`), ...spawnRest } = options;
  const events: GenerationEvent[] = [];
  const emit = (event: GenerationEvent) => {
    events.push(event);
    onEvent?.(event);
  };

  const framer = createLineFramer((frame: FrameYield) => {
    if (frame.type === "violation") {
      onDiagnostic(frame.reason);
      return;
    }
    const parsed = parseJsonRpcLine(frame.text);
    if (!parsed.ok) {
      // Non-JSON line (subprocess log): record diagnostic without aborting.
      onDiagnostic(`Ignoring non-protocol line: ${parsed.reason} — ${parsed.raw.slice(0, 200)}`);
      return;
    }
    for (const event of map(parsed.message)) emit(event);
  });

  const handle = spawnSubprocess({
    ...spawnRest,
    onStdoutChunk: (chunk) => framer.feed(chunk),
  });

  let drained = false;
  const drain = async (): Promise<{ events: GenerationEvent[]; exit: SubprocessExitInfo }> => {
    if (drained) {
      // Idempotent: repeated drain returns the accumulated result.
      const exit = await handle.exited;
      return { events, exit };
    }
    drained = true;
    const exit = await handle.exited;
    framer.flush();

    // Terminal closure: if mapper emitted no finished/error/abort before exit, synthesize one:
    // cancelled -> abort; clean exit without finished -> protocol violation error; abnormal exit -> error.
    const hasTerminal = events.some((e) => e.kind === "finished" || e.kind === "error" || e.kind === "abort");
    if (!hasTerminal) {
      if (exit.cancelled) {
        emit({ kind: "abort" });
      } else if (exit.kind === "clean_exit") {
        onDiagnostic("Subprocess exited cleanly without a terminal event; closing as error");
        emit({ kind: "error", error: "Engine exited without sending a completion signal" });
      } else {
        emit({ kind: "error", error: `Engine terminated abnormally (${exit.kind})` });
      }
    }
    return { events, exit };
  };

  return { handle, drain };
}
