// foundation/port-binding.ts — Port binding: candidate fallback + atomic loopback group (issue #62)
//
// UI connects to UI_HOST (localhost), which resolves to [::1, 127.0.0.1]. On Windows, binding
// only 127.0.0.1 lets another process bind ::/::1 on the same port and hijack localhost traffic.
// Invariant: bind 127.0.0.1 and ::1 together as an all-or-nothing group for loopback.
// Because Bun reports all listen errors as EADDRINUSE, probe ::1 on port 0 first to detect
// whether IPv6 loopback is available on this host.

import { LOOPBACK_GROUP, isLoopbackHostname } from "./loopback";

// Re-export loopback hostname helpers from loopback.ts to preserve existing import paths.
export { isLoopbackHostname };

/** UI dial hostname (kept in sync with UI_HOST in web-ui/src-tauri/src/lib.rs via contract test). */
export const UI_HOST = "localhost";

export function uiOrigin(port: number): string {
  return `http://${UI_HOST}:${port}`;
}

/** Fixed container port (image contract: EXPOSE 8080, docker -p 8080:8080, ENV PORT=8080). */
export const CONTAINER_PORT = 8080;

/** Desktop default port (issue #62: avoids hot port 8080).
 *  Verified 2026-09-25: IANA unassigned (17455-17474), >10080 (Chromium restricted max),
 *  <32768 (Linux ephemeral range start), and clear of common dev/tool default ports (3000/5173/7890/8080/8188/8888/
 *    11434/17500/18080/27015-27050…);
 *  - Not in Windows netsh excludedportrange and not used by any known software. */
export const DESKTOP_DEFAULT_PORT = 17475;

/** Single source for default port: container contract port vs desktop default. */
export function defaultPreferredPort(inContainer: boolean): number {
  return inContainer ? CONTAINER_PORT : DESKTOP_DEFAULT_PORT;
}

/** Probe whether this host can bind IPv6 loopback (::1). */
export function probeIpv6Loopback(): boolean {
  try {
    Bun.listen({ hostname: "::1", port: 0, socket: { data() {} } }).stop(true);
    return true;
  } catch {
    // Probe failure means no IPv6 loopback on this host; fall back to IPv4-only safely.
    return false;
  }
}

/** Resolve bind address group: loopback -> [127.0.0.1, ::1] (or [127.0.0.1] without IPv6);
 *  non-loopback addresses (0.0.0.0 / :: / LAN IP) are kept as a single address. */
export function resolveListenHostnames(bindHostname: string, probeIpv6: () => boolean = probeIpv6Loopback): string[] {
  if (!isLoopbackHostname(bindHostname)) return [bindHostname];
  return probeIpv6() ? [...LOOPBACK_GROUP] : [LOOPBACK_GROUP[0]];
}

/** Port-unusable errors eligible for fallback (EADDRINUSE, EACCES, EPERM — e.g. Windows Hyper-V/WSL
 *  excluded ranges or Linux privileged ports). Checks both error code and message. */
export function isPortUnusableError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code ?? "";
  const message = err instanceof Error ? err.message : String(err);
  return /EADDRINUSE|EACCES|EPERM|address already in use|in use|permission denied|access permissions|10013/i.test(`${code} ${message}`);
}

export interface BindAttempt {
  /** 0 = OS-assigned ephemeral port */
  port: number;
  hostnames: readonly string[];
}

/** Retries for OS-assigned ephemeral port binding across the address group. */
const OS_ASSIGNED_PAIRING_RETRIES = 3;

/** Build candidate bind attempts: preferredPort + walk range, plus optional OS-assigned fallback
 *  (retrying the full group first, then falling back to primary address only). */
export function planBindAttempts(opts: {
  preferredPort: number;
  walk: number;
  osAssignedFallback: boolean;
  hostnames: readonly string[];
}): BindAttempt[] {
  const { preferredPort, walk, osAssignedFallback, hostnames } = opts;
  const attempts: BindAttempt[] = [];
  for (let offset = 0; offset < walk && preferredPort + offset <= 65535; offset += 1) {
    attempts.push({ port: preferredPort + offset, hostnames });
  }
  if (osAssignedFallback) {
    if (hostnames.length > 1) {
      for (let retry = 0; retry < OS_ASSIGNED_PAIRING_RETRIES; retry += 1) attempts.push({ port: 0, hostnames });
      attempts.push({ port: 0, hostnames: hostnames.slice(0, 1) });
    } else {
      attempts.push({ port: 0, hostnames });
    }
  }
  return attempts;
}

export interface StoppableListener {
  readonly port: number | undefined;
  stop(closeActiveConnections?: boolean): unknown;
}

export interface BindFailure {
  attempt: BindAttempt;
  /** Address that failed to bind */
  hostname: string;
  /** Specific port that failed (0 if primary address failed during OS-assigned bind) */
  port: number;
  error: unknown;
}

export type BindResult<L> =
  | { ok: true; listeners: L[]; port: number; attempt: BindAttempt }
  | { ok: false; kind: "fatal" | "exhausted"; failure: BindFailure };

/** Stop a group of listeners (used for partial-bind rollback and shutdown). */
export function stopListeners(listeners: readonly StoppableListener[]): void {
  for (const listener of listeners) {
    try {
      void Promise.resolve(listener.stop(true)).catch(() => {
        // In-flight connection drain failed; socket is already released.
      });
    } catch {
      // Duplicate stop; best-effort cleanup.
    }
  }
}

/** Try candidates in order and return the first fully bound listener group (all-or-nothing per
 *  attempt; rolls back partial binds on failure). Falls back on port-unusable errors; fails fast otherwise. */
export function bindFirstUsable<L extends StoppableListener>(
  attempts: readonly BindAttempt[],
  listen: (hostname: string, port: number) => L,
  onUnusable?: (failure: BindFailure, next: BindAttempt | undefined) => void,
): BindResult<L> {
  if (attempts.length === 0) throw new Error("bindFirstUsable: empty candidate list");
  for (let index = 0; ; index += 1) {
    const attempt = attempts[index]!;
    const listeners: L[] = [];
    let port = attempt.port;
    let failure: BindFailure | null = null;
    for (const hostname of attempt.hostnames) {
      try {
        const listener = listen(hostname, port);
        listeners.push(listener);
        if (port === 0) {
          if (!listener.port) throw new Error(`Listening on ${hostname} succeeded but returned no OS-assigned port`);
          port = listener.port;
        }
      } catch (error) {
        failure = { attempt, hostname, port, error };
        break;
      }
    }
    if (!failure) return { ok: true, listeners, port, attempt };
    stopListeners(listeners);
    if (!isPortUnusableError(failure.error)) return { ok: false, kind: "fatal", failure };
    const next = attempts[index + 1];
    onUnusable?.(failure, next);
    if (!next) return { ok: false, kind: "exhausted", failure };
  }
}
