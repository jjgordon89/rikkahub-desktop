// foundation/platform.ts — Runtime platform detection (pure helpers, no business logic or side effects).

import { existsSync } from "node:fs";
import { dataDir } from "./paths";

export function tempDir(): string {
  const t = process.env.TMPDIR ?? process.env.TEMP ?? process.env.TMP;
  if (t) return t;
  return process.platform === "win32" ? dataDir : "/tmp";
}

export function osType(): string {
  if (process.platform === "linux") return "Linux";
  if (process.platform === "darwin") return "macOS";
  return "Windows";
}

// Runtime platform for auto-updates (Windows uses Tauri NSIS, Linux uses in-place binary replacement).
export const RUNTIME_PLATFORM: "win" | "mac" | "linux" =
  process.platform === "darwin" ? "mac" : process.platform === "linux" ? "linux" : "win";

// Container deployment detection (/.dockerenv or explicit env var); containers should update via docker pull.
export const RUNNING_IN_CONTAINER = existsSync("/.dockerenv") || process.env.RIKKAHUB_CONTAINER === "1";
