// Usage duration activity beacon (Topic 6; upgraded to frontend-authoritative metering).
//
// Measures actual active usage (window visible and focused — excludes tray, background tabs, headless).
// Tracks the current focused span start, harvests elapsed ms every 1 minute while focused, and flushes
// the tail on blur/hide. Backend only clamps and sums instead of estimating from beacon intervals.
//
// Fire-and-forget: silent on failure, no retries or alerts.
// Overhead is just Date.now() bookkeeping on 3 window events + 1 tiny POST/min while focused.
//
// With multiple windows, at most one is focused at a time so spans don't overlap.
// Hard exit drops at most the final partial minute; minimizing to tray triggers visibilitychange and flushes.
import api from "./api";

const BEACON_INTERVAL_MS = 60 * 1000;

let started = false;
let timer: number | null = null;
let activeSince: number | null = null;

function isWindowActive(): boolean {
  return document.visibilityState === "visible" && document.hasFocus();
}

/** Harvest elapsed ms since focus span start and advance start to now. Returns 0 if unfocused. */
function harvestFocusedMs(): number {
  if (activeSince === null) return 0;
  const now = Date.now();
  const ms = Math.max(0, now - activeSince);
  activeSince = now;
  return ms;
}

function flushBeacon(): void {
  const ms = Math.round(harvestFocusedMs());
  if (ms <= 0) return;
  void api.post("activity", { ms }).catch(() => {});
}

/** Periodic tick. Self-heals if an OS focus event was missed by dropping the span and stopping the timer. */
function onBeaconTick(): void {
  if (!isWindowActive()) {
    if (timer !== null) {
      window.clearInterval(timer);
      timer = null;
    }
    activeSince = null;
    return;
  }
  flushBeacon();
}

function syncBeaconLoop(): void {
  if (isWindowActive()) {
    if (timer !== null) return;
    activeSince = Date.now();
    timer = window.setInterval(onBeaconTick, BEACON_INTERVAL_MS);
  } else if (timer !== null) {
    window.clearInterval(timer);
    timer = null;
    flushBeacon(); // Flush tail span on blur (activeSince still points inside span)
    activeSince = null;
  }
}

/** Start the activity beacon (idempotent). Runs for the lifetime of the page. */
export function startUsageActivityBeacon(): void {
  if (started || typeof document === "undefined") return;
  started = true;
  window.addEventListener("focus", syncBeaconLoop);
  window.addEventListener("blur", syncBeaconLoop);
  document.addEventListener("visibilitychange", syncBeaconLoop);
  syncBeaconLoop();
}
