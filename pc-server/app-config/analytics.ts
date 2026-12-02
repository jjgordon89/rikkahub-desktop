// app-config/analytics.ts — Anonymous DAU telemetry (one ping per startup, non-intrusive).
// Sends daily counts only: device UUID, date, version, OS, plus:
//   mc = messages      hb = active 10-min ticks       am = active minutes (see markUiActivity)
//   er = provider errs fs/ft/fm/fi = search / TTS / MCP / image-gen counts
// Never collects user content, IP, model names, filenames, or queries. Server merges daily MAX.

import { readFileSync, writeFileSync } from "node:fs";
import { deviceIdPath } from "../foundation/paths";
import { APP_VERSION } from "../updates/index";

// Reporting gate: prevents dev/smoke runs with temp data dirs from inflating DAU/new-user counts.
//   RIKKAHUB_ANALYTICS=1/0 takes highest priority;
//   otherwise an explicit settings choice wins;
//   otherwise compiled standalone binaries report by default, and source `bun run server.ts` does not.
export type AnalyticsPreference = boolean | null;

let analyticsPreference: AnalyticsPreference = null;
let analyticsTimer: ReturnType<typeof setInterval> | null = null;

export function analyticsLockedByEnvironment(): boolean {
  const explicit = process.env.RIKKAHUB_ANALYTICS;
  return explicit === "0" || explicit === "1";
}

export function storedAnalyticsPreference(value: unknown): AnalyticsPreference {
  return value === true || value === false ? value : null;
}

export function noteAnalyticsPreference(preference: AnalyticsPreference): void {
  analyticsPreference = preference;
}

export function analyticsEnabled(): boolean {
  const explicit = process.env.RIKKAHUB_ANALYTICS;
  if (explicit === "1") return true;
  if (explicit === "0") return false;
  if (analyticsPreference === true || analyticsPreference === false) return analyticsPreference;
  return runningAsStandaloneExecutable();
}

export function analyticsStatus(): {
  enabled: boolean;
  preference: AnalyticsPreference;
  lockedByEnvironment: boolean;
} {
  return {
    enabled: analyticsEnabled(),
    preference: analyticsPreference,
    lockedByEnvironment: analyticsLockedByEnvironment(),
  };
}

// Standalone binary detection: use official Bun API plus a bunfs entry-prefix fallback
// (older Bun versions lack the property, and argv[1] is a bunfs virtual path in compiled binaries).
function runningAsStandaloneExecutable(): boolean {
  if (typeof Bun.isStandaloneExecutable === "boolean") return Bun.isStandaloneExecutable;
  return /^(?:[A-Za-z]:[\\/]~BUN[\\/]|\/\$bunfs\/)/.test(Bun.main ?? "");
}

const ANALYTICS_ENDPOINT = "https://rikkahub-desktop.pages.dev/ping";
let analyticsDeviceId = "";
let analyticsMsgCount = 0;
let analyticsHbCount = 0;      // Heartbeats: +1 per active 10-min tick
let analyticsErrCount = 0;     // Provider request failures (excluding user aborts)
let analyticsSearchCount = 0;  // search_web / scrape_web invocations
let analyticsTtsCount = 0;     // TTS invocations
let analyticsMcpCount = 0;     // MCP tool invocations
let analyticsImgCount = 0;     // Image generation invocations

// Active usage tracking: measures actual focused UI time (not process uptime) via frontend beacons
// (POST /api/activity -> markUiActivity) carrying real focused milliseconds since last beat.
//   am = accumulated active minutes; hb = 10-min ticks with at least one beacon (legacy compat).
// Idle tray/Docker processes stay at 0.
let lastUiActivityAt = 0;
let analyticsActiveSeconds = 0;

/** Clamp a single activity beat (pure, for tests). Caps at 90s to guard against clock jumps,
 *  sleep/wake gaps, or malformed requests. Invalid input returns 0. */
export function beaconCreditSeconds(focusedMs: number): number {
  if (!Number.isFinite(focusedMs)) return 0;
  return Math.min(Math.max(focusedMs / 1000, 0), 90);
}

export function markUiActivity(focusedMs: number): void {
  analyticsActiveSeconds += beaconCreditSeconds(focusedMs);
  lastUiActivityAt = Date.now();
}

// Counters are incremented via exported helpers from domain modules.
export function bumpAnalyticsMsgCount() { analyticsMsgCount++; }
export function bumpAnalyticsErrCount() { analyticsErrCount++; }
export function bumpAnalyticsSearchCount() { analyticsSearchCount++; }
export function bumpAnalyticsTtsCount() { analyticsTtsCount++; }
export function bumpAnalyticsMcpCount() { analyticsMcpCount++; }
export function bumpAnalyticsImgCount() { analyticsImgCount++; }

function resetAnalyticsCounters(): void {
  analyticsMsgCount = 0;
  analyticsHbCount = 0;
  analyticsActiveSeconds = 0;
  analyticsErrCount = 0;
  analyticsSearchCount = 0;
  analyticsTtsCount = 0;
  analyticsMcpCount = 0;
  analyticsImgCount = 0;
}

function readOrCreateDeviceId(): string {
  try { return readFileSync(deviceIdPath, "utf-8").trim(); } catch { /* not found */ }
  const id = crypto.randomUUID();
  try { writeFileSync(deviceIdPath, id); } catch { /* best-effort */ }
  return id;
}

function localDateStr(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function analyticsOs(): string {
  // Distinguish win / mac / linux (Docker containers report linux).
  if (process.platform === "darwin") return "mac";
  if (process.platform === "linux") return "linux";
  return "win";
}

function sendAnalyticsPing(): void {
  if (!analyticsDeviceId) return;
  const url = `${ANALYTICS_ENDPOINT}?id=${encodeURIComponent(analyticsDeviceId)}`
    + `&d=${localDateStr()}`
    + `&v=${encodeURIComponent(APP_VERSION)}`
    + `&os=${analyticsOs()}`
    + `&mc=${analyticsMsgCount}`
    + `&hb=${analyticsHbCount}`
    + `&am=${Math.round(analyticsActiveSeconds / 60)}`
    + `&er=${analyticsErrCount}`
    + `&fs=${analyticsSearchCount}`
    + `&ft=${analyticsTtsCount}`
    + `&fm=${analyticsMcpCount}`
    + `&fi=${analyticsImgCount}`;
  // Triple silent-failure guard:
  //   (1) try/catch around sync setup
  //   (2) AbortSignal.timeout bounds network wait
  //   (3) .then/.catch noops prevent unhandled rejections or body processing
  try {
    fetch(url, { method: "GET", signal: AbortSignal.timeout(5000) })
      .then(() => {}, () => {});
  } catch { /* fire-and-forget — never block, never warn */ }
}

function stopAnalyticsLoop(): void {
  if (!analyticsTimer) return;
  clearInterval(analyticsTimer);
  analyticsTimer = null;
}

function ensureAnalyticsLoop(): void {
  if (analyticsTimer) return;
  // Extra outer try/catch: analytics must never break server startup.
  try {
    analyticsDeviceId = readOrCreateDeviceId();
    let lastDate = localDateStr();
    sendAnalyticsPing(); // Startup ping (DAU signal; does not count active time)
    let lastTickAt = Date.now();
    const timer = setInterval(() => {
      const now = localDateStr();
      if (now !== lastDate) { resetAnalyticsCounters(); lastDate = now; }
      // Count tick only if a UI activity beacon arrived in this 10-min window.
      if (lastUiActivityAt >= lastTickAt) analyticsHbCount++;
      lastTickAt = Date.now();
      sendAnalyticsPing();
    }, 10 * 60 * 1000); // every 10 minutes
    (timer as { unref?: () => void }).unref?.();
    analyticsTimer = timer;
  } catch { /* analytics must never break the app */ }
}

export function syncAnalyticsLoop(): void {
  if (analyticsEnabled()) ensureAnalyticsLoop();
  else stopAnalyticsLoop();
}

export function syncAnalyticsFromSettings(settings: { analyticsEnabled?: unknown }): void {
  noteAnalyticsPreference(storedAnalyticsPreference(settings.analyticsEnabled));
  syncAnalyticsLoop();
}

export function startAnalytics(preference: AnalyticsPreference = null): void {
  noteAnalyticsPreference(preference);
  syncAnalyticsLoop();
}
