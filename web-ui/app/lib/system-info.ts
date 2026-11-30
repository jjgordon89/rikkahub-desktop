// OS info helper: uses Tauri OS plugin in desktop shell, falls back to navigator in browser dev mode.

export interface SystemInfo {
  /** One-line display summary, e.g. "Windows 11 Home 26200 · x86_64". */
  summary: string;
}

export function isTauriEnvironment(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function platformLabel(platform: string): string {
  switch (platform) {
    case "windows":
      return "Windows";
    case "macos":
      return "macOS";
    case "linux":
      return "Linux";
    case "ios":
      return "iOS";
    case "android":
      return "Android";
    default:
      return platform;
  }
}

// Browser dev fallback via navigator.userAgentData / userAgent (approximate).
function fallbackInfo(): SystemInfo {
  if (typeof navigator === "undefined") return { summary: "Web" };
  const ua = navigator.userAgent;
  let label = "Web";
  if (/Windows NT 10/.test(ua)) label = "Windows";
  else if (/Mac OS X/.test(ua)) label = "macOS";
  else if (/Linux/.test(ua)) label = "Linux";
  const arch = /WOW64|Win64|x64/.test(ua) ? "x86_64" : "";
  return { summary: arch ? `${label} · ${arch}` : label };
}

let cached: SystemInfo | null = null;

/** Whether running on Windows (gates Windows-only settings such as shell path). */
export function isWindowsPlatform(): boolean {
  return (cached ?? fallbackInfo()).summary.startsWith("Windows");
}

export async function getSystemInfo(): Promise<SystemInfo> {
  if (cached) return cached;
  if (!isTauriEnvironment()) {
    cached = fallbackInfo();
    return cached;
  }
  try {
    const os = await import("@tauri-apps/plugin-os");
    const platform = await os.platform();
    const version = typeof os.version === "function" ? os.version() : "";
    const arch = typeof os.arch === "function" ? os.arch() : "";
    const label = platformLabel(platform);
    const parts = [label, version, arch].filter((part) => Boolean(part));
    cached = { summary: parts.join(" ") };
    return cached;
  } catch (err) {
    console.warn("[system-info] Tauri OS plugin failed, falling back", err);
    cached = fallbackInfo();
    return cached;
  }
}
