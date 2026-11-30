// SharedWorker: shares a single /api/events SSE connection across all tabs/windows.
// Stops the connection once the last page disconnects so the browser can reclaim the worker.
//
// Self-contained (zero imports): no window/localStorage; auth token arrives in `hello`,
// and 401 is reported back to pages to open the auth gate.
//
// Protocol:
//   page -> worker: {type:"hello", token}  sent on connect
//                   {type:"ping"}          15s heartbeat
//                   {type:"bye"}           explicit unregister on pagehide
//   worker -> page: {type:"event", event, data}           event frame (including snapshot replay)
//                   {type:"auth_required", message, code} 401 auth prompt
//
// Snapshot replay: caches the latest frame per snapshot event and replays it to newly connected pages.
const REPLAY_EVENTS = new Set(["settings", "memory", "app_errors_snapshot", "invalidate", "mcp_health"]);
/** Stale-page threshold for pruning crashed tabs. Must exceed Chromium's intensive background
 *  throttling interval (1/min for hidden tabs) so live tabs aren't prematurely pruned.
 *  120s = two throttled heartbeat intervals + margin. */
const PORT_STALE_MS = 120_000;
/** SSE liveness watchdog. Server sends `: heartbeat` every 15s; 45s (3x) with no bytes
 *  aborts half-open TCP connections and triggers backoff reconnect (matching services/api.ts). */
const SSE_IDLE_TIMEOUT_MS = 45_000;

const ports = new Map<MessagePort, { lastSeen: number }>();
const lastSnapshot = new Map<string, unknown>();

let token: string | null = null;
let abort: AbortController | null = null;
let running = false;

function post(port: MessagePort, message: unknown): void {
  try {
    port.postMessage(message);
  } catch {
    ports.delete(port);
  }
}

function broadcast(message: unknown): void {
  for (const port of ports.keys()) post(port, message);
}

function replaySnapshots(port: MessagePort): void {
  for (const [event, data] of lastSnapshot) post(port, { type: "event", event, data });
}

function stop(): void {
  running = false;
  abort?.abort();
  abort = null;
}

/** 401 halt flag: prevents ping/messages from restarting the SSE loop in a 401 spin while
 *  the page awaits password unlock. Cleared only on `hello` (not by stop()). */
let authHalted = false;

function sweepPorts(): void {
  const now = Date.now();
  for (const [port, state] of ports) {
    if (now - state.lastSeen > PORT_STALE_MS) ports.delete(port);
  }
  if (ports.size === 0) stop();
}
setInterval(sweepPorts, PORT_STALE_MS);

/** Single SSE connection loop (matching services/api.ts line parsing; exponential backoff 1s->30s). */
async function run(): Promise<void> {
  if (running) return;
  running = true;
  abort = new AbortController();
  const signal = abort.signal;
  let attempt = 0;

  while (running && !signal.aborted) {
    // Per-attempt AbortController: bridged from global stop and aborted by the idle watchdog.
    const connAbort = new AbortController();
    const onStop = () => connAbort.abort();
    signal.addEventListener("abort", onStop, { once: true });
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const armIdleWatchdog = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => connAbort.abort(), SSE_IDLE_TIMEOUT_MS);
    };
    try {
      const headers: Record<string, string> = { Accept: "text/event-stream" };
      if (token) headers.Authorization = `Bearer ${token}`;
      const response = await fetch("/api/events", { headers, signal: connAbort.signal });
      if (response.status === 401) {
        // Halt until page unlocks and reloads with a new token via hello
        broadcast({ type: "auth_required", message: "Unauthorized", code: 401 });
        authHalted = true;
        stop();
        return;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const reader = response.body?.getReader();
      if (!reader) throw new Error("Response body is not readable");

      const decoder = new TextDecoder();
      let buffer = "";
      let currentEvent = "message";
      let currentData = "";
      armIdleWatchdog(); // arm watchdog on connect
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        armIdleWatchdog(); // reset on any received bytes (including heartbeat)
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const rawLine of lines) {
          const line = rawLine.replace(/\r$/, "");
          if (line.startsWith("event:")) {
            currentEvent = line.slice(6).trim();
          } else if (line.startsWith("data:")) {
            const dataValue = line.slice(5);
            currentData += (currentData ? "\n" : "") + (dataValue.startsWith(" ") ? dataValue.slice(1) : dataValue);
          } else if (line === "") {
            if (currentData) {
              try {
                const parsed = JSON.parse(currentData) as unknown;
                attempt = 0;
                if (REPLAY_EVENTS.has(currentEvent)) lastSnapshot.set(currentEvent, parsed);
                broadcast({ type: "event", event: currentEvent, data: parsed });
              } catch {
                // ignore malformed frame, matching sse()
              }
            }
            currentEvent = "message";
            currentData = "";
          }
        }
      }
      // Server closed stream cleanly (e.g. restart) -> backoff reconnect
    } catch {
      // Network error / abort / watchdog -> backoff reconnect
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      signal.removeEventListener("abort", onStop);
    }
    if (!running || signal.aborted) return;
    const delay = Math.min(1000 * 2 ** attempt, 30_000);
    attempt += 1;
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}

(self as unknown as { onconnect: (event: MessageEvent) => void }).onconnect = (event) => {
  const port = (event as MessageEvent & { ports: readonly MessagePort[] }).ports[0];
  if (!port) return;
  ports.set(port, { lastSeen: Date.now() });

  port.onmessage = (message: MessageEvent) => {
    const data = message.data as { type?: string; token?: string | null } | null;
    // Re-admit unregistered ports (e.g. bfcache restore or pruned tab), replay snapshots,
    // and restart the SSE connection if it was stopped (unless authHalted).
    if (!ports.has(port)) {
      ports.set(port, { lastSeen: Date.now() });
      replaySnapshots(port);
      if (!authHalted) void run();
    } else {
      ports.get(port)!.lastSeen = Date.now();
    }

    if (data?.type === "hello") {
      token = data.token ?? null;
      authHalted = false;
      replaySnapshots(port);
      void run();
      return;
    }
    if (data?.type === "bye") {
      ports.delete(port);
      if (ports.size === 0) stop();
    }
    // ping: lastSeen already refreshed above
  };
};
