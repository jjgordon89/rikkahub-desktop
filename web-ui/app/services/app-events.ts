// Unified application event channel (/api/events) to stay within HTTP/1.1's 6-connection limit.
// Shared across tabs/windows via SharedWorker (falling back to in-page direct SSE if unavailable).
//
// Rule: register all new server push events here; do not open additional persistent SSE endpoints.
//
// Snapshot replay: caches the latest frame per snapshot event and replays it to late subscribers.
// Incremental events (e.g. app_error) are not replayed.
import { getWebAuthToken, notifyWebAuthRequired, sse } from "./api";
import type {
  AppErrorPushEventDto,
  AppErrorSnapshotEventDto,
  ConversationListInvalidateEventDto,
  McpHealthSnapshotDto,
  MemorySnapshot,
  Settings,
} from "~/types";

export interface AppEventMap {
  settings: Settings;
  memory: MemorySnapshot;
  app_errors_snapshot: AppErrorSnapshotEventDto;
  app_error: AppErrorPushEventDto;
  invalidate: ConversationListInvalidateEventDto;
  mcp_health: McpHealthSnapshotDto;
  provider_auth: ProviderAuthEventDto;
}

/** Subscription provider login progress event (credentials are never sent; only phase/code/URL). */
export interface ProviderAuthEventDto {
  providerId: string;
  flow: string;
  phase: "select_method" | "waiting_input" | "waiting_browser" | "waiting_device_code" | "exchanging" | "success" | "error" | "cancelled";
  methods?: ReadonlyArray<{ id: string; labelKey: string }>;
  authUrl?: string;
  deviceCode?: { userCode: string; verificationUri: string; expiresInSeconds?: number; autoOpenUrl?: string };
  message?: string;
  /** Input placeholder when phase is waiting_input (e.g. Copilot enterprise domain). */
  placeholder?: string;
}

type AppEventName = keyof AppEventMap;

const REPLAY_EVENTS: ReadonlySet<AppEventName> = new Set([
  "settings",
  "memory",
  "app_errors_snapshot",
  "invalidate",
  "mcp_health",
]);

/** Page heartbeat interval (synced with worker's PORT_STALE_MS = 120s). */
const WORKER_PING_INTERVAL_MS = 15_000;

const listeners = new Map<AppEventName, Set<(data: never) => void>>();
const lastSnapshot = new Map<AppEventName, unknown>();
let started = false;

function dispatch(event: string, data: unknown): void {
  const name = event as AppEventName;
  if (REPLAY_EVENTS.has(name)) lastSnapshot.set(name, data);
  const set = listeners.get(name);
  if (!set) return;
  for (const listener of set) {
    // Fault isolation: prevent a single listener's error from bubbling into the SSE loop and triggering reconnects.
    try {
      (listener as (d: unknown) => void)(data);
    } catch (error) {
      console.error(`App event listener error (${name}):`, error);
    }
  }
}

interface WorkerToPageMessage {
  type: "event" | "auth_required";
  event?: string;
  data?: unknown;
  message?: string;
  code?: number;
}

/** Connect via SharedWorker. Returns false if unsupported/failed so caller falls back to direct SSE. */
function startViaSharedWorker(): boolean {
  if (typeof SharedWorker === "undefined") return false;
  try {
    const worker = new SharedWorker(new URL("../workers/app-events-worker.ts", import.meta.url), {
      type: "module",
      name: "rikkahub-app-events",
    });
    const port = worker.port;
    // Fallback to direct SSE if worker.onerror fires before any message arrives (e.g. unsupported module worker);
    // do not fall back after messages have arrived to avoid duplicate event delivery.
    let receivedAnyMessage = false;
    let fellBackToDirect = false;
    worker.onerror = (errorEvent) => {
      if (receivedAnyMessage || fellBackToDirect) return;
      fellBackToDirect = true;
      console.error('SharedWorker failed before first message, falling back to direct SSE:', errorEvent);
      startDirect();
    };
    port.onmessage = (message: MessageEvent) => {
      receivedAnyMessage = true;
      if (fellBackToDirect) return; // already fell back to direct; drop late worker messages
      const payload = message.data as WorkerToPageMessage;
      if (payload.type === "event" && payload.event) {
        dispatch(payload.event, payload.data);
        return;
      }
      if (payload.type === "auth_required") {
        // Trigger existing password gate (page reloads after unlock with new token)
        notifyWebAuthRequired({ message: payload.message ?? "Unauthorized", code: payload.code ?? 401 });
      }
    };
    port.postMessage({ type: "hello", token: getWebAuthToken() });
    // Heartbeat runs for the page's lifetime; also re-admits the port after bfcache restore.
    window.setInterval(() => port.postMessage({ type: "ping" }), WORKER_PING_INTERVAL_MS);
    // Explicitly unregister on pagehide so the worker prunes this port immediately.
    window.addEventListener("pagehide", () => {
      try {
        port.postMessage({ type: "bye" });
      } catch {
        // best-effort during page teardown
      }
    });
    return true;
  } catch (error) {
    console.error("SharedWorker unavailable, falling back to direct SSE:", error);
    return false;
  }
}

/** In-page direct SSE fallback (behaviorally equivalent to the SharedWorker path). */
function startDirect(): void {
  void sse<unknown>("events", {
    onMessage: ({ event, data }) => dispatch(event, data),
    onError: (error) => {
      console.error("App events SSE error:", error);
    },
  });
}

/** Establish the event channel (idempotent). */
export function startAppEvents(): void {
  if (started) return;
  started = true;
  if (!startViaSharedWorker()) startDirect();
}

/** Subscribe to an event and ensure the channel is open. Returns an unsubscribe function. */
export function onAppEvent<K extends AppEventName>(
  event: K,
  listener: (data: AppEventMap[K]) => void,
): () => void {
  let set = listeners.get(event);
  if (!set) {
    set = new Set();
    listeners.set(event, set);
  }
  set.add(listener as (data: never) => void);
  if (REPLAY_EVENTS.has(event) && lastSnapshot.has(event)) {
    listener(lastSnapshot.get(event) as AppEventMap[K]);
  }
  startAppEvents();
  return () => {
    set.delete(listener as (data: never) => void);
  };
}
