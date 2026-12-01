// subprocess-engine/protocol.ts — Subprocess stdout line framing and JSON-RPC parser (T4 skeleton).
// Splits stdio byte streams into NDJSON frames with bounded line buffering (MAX_LINE_BYTES)
// and parses each frame into structured JSON-RPC messages.

/** Max bytes per line; exceeding this triggers a protocol violation. */
export const MAX_LINE_BYTES = 1 << 20; // 1 MiB

/** Frame parser outputs: delivered frame, protocol violation, or stream-end flush. */
export type FrameYield =
  | { type: "line"; text: string }
  | { type: "violation"; reason: string };

/** Incremental line splitter supporting both CRLF and LF. */
export function createLineFramer(onFrame: (frame: FrameYield) => void) {
  const decoder = new TextDecoder();
  let pending = "";
  let pendingBytes = 0;
  let violated = false;

  function feed(chunk: Uint8Array): void {
    if (violated) return;
    pending += decoder.decode(chunk, { stream: true });
    pendingBytes += chunk.byteLength;
    let newlineIndex: number;
    // Split lines; keep trailing partial line in pending until next chunk or flush.
    while ((newlineIndex = pending.indexOf("\n")) >= 0) {
      let line = pending.slice(0, newlineIndex);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      pending = pending.slice(newlineIndex + 1);
      pendingBytes = Buffer.byteLength(pending, "utf8");
      if (line.length > 0) onFrame({ type: "line", text: line });
    }
    if (pendingBytes > MAX_LINE_BYTES) {
      violated = true;
      onFrame({ type: "violation", reason: `Line exceeded ${MAX_LINE_BYTES} bytes (protocol violation)` });
    }
  }

  /** Flush any remaining trailing partial line on stream end. */
  function flush(): void {
    if (violated) return;
    const tail = pending + decoder.decode();
    pending = "";
    pendingBytes = 0;
    if (tail.length > 0) onFrame({ type: "line", text: tail });
  }

  return { feed, flush, get violated() { return violated; } };
}

// ---- JSON-RPC 2.0 over NDJSON ----

/** Parsed JSON-RPC message: request (id+method), response (id only), or notification (method only). */
export type JsonRpcMessage =
  | { kind: "request"; id: string | number; method: string; params?: unknown }
  | { kind: "response"; id: string | number; result?: unknown; error?: JsonRpcErrorObject }
  | { kind: "notification"; method: string; params?: unknown };

export interface JsonRpcErrorObject {
  code?: number;
  message?: string;
  data?: unknown;
}

export type ParseOutcome =
  | { ok: true; message: JsonRpcMessage }
  | { ok: false; raw: string; reason: string };

/** Parse one NDJSON line into a JSON-RPC message; returns ok:false without throwing on non-JSON/malformed lines. */
export function parseJsonRpcLine(line: string): ParseOutcome {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return { ok: false, raw: line, reason: "Non-JSON line" };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, raw: line, reason: "JSON payload is not an object" };
  }
  const record = value as Record<string, unknown>;
  const id = record.id;
  const method = record.method;
  const hasId = typeof id === "string" || typeof id === "number";
  const hasMethod = typeof method === "string" && method.length > 0;
  if (hasMethod && hasId) {
    return { ok: true, message: { kind: "request", id, method, params: record.params } };
  }
  if (hasId && !hasMethod) {
    const error = typeof record.error === "object" && record.error !== null
      ? (record.error as JsonRpcErrorObject)
      : undefined;
    return { ok: true, message: { kind: "response", id, result: record.result, error } };
  }
  if (hasMethod && !hasId) {
    return { ok: true, message: { kind: "notification", method, params: record.params } };
  }
  return { ok: false, raw: line, reason: "Neither request/response nor notification (missing id and method)" };
}
