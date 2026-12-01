// subprocess-engine/process.ts — Subprocess engine spawn lifecycle management (T4 skeleton).
//
// Responsibility: centralize spawning and lifecycle management for engine subprocesses. Each engine (dsh/codex/
// claude-code) only supplies cmd/args/cwd; startup attribution, stderr tailing, exit classification, and tree-kill cancellation
// are all handled here instead of duplicated per adapter.
//
// Key decisions:
//  - Use node:child_process.spawn over Bun.spawn: requires detached process groups + cross-platform tree kill
//    (killProcessTree reuses workspace/tools/shell.ts — Windows taskkill /T,
//    POSIX negative-pid group kill), which Bun.spawn does not currently support.
//  - Continuously tail stderr into a bounded buffer (last few KB) for crash attribution; ignore stdout —
//    stdout is the protocol frame channel handled by protocol.ts line framer, decoupled from lifecycle.
//  - Cancel = kill process tree (user abort/timeout), not SIGINT waiting for graceful exit — engine may be stuck in a tool
//    where graceful exit is unreliable. Cancellation uses AbortSignal, matching pi engine runner's signal contract.

import { spawn } from "node:child_process";
import { killProcessTree } from "../workspace/tools/shell";
import { classifyExit, classifySpawnError, describeExit, type SubprocessExitInfo } from "./errors";

/** Max stderr tail buffer size in bytes. Keeps only the tail to prevent memory growth. */
const STDERR_TAIL_BYTES = 8 << 10; // 8 KiB

export interface SpawnSubprocessOptions {
  /** Executable command (e.g. "dsh" / "codex"). Classified as spawn_not_found on ENOENT. */
  cmd: string;
  args?: string[];
  /** Working directory (engine resolves relative paths/config here). */
  cwd?: string;
  /** Additional environment variables (merged with process.env). */
  env?: Record<string, string>;
  /** Cancellation signal: abort kills the process tree. */
  signal?: AbortSignal;
  /** Engine display name (used in error attribution messages). */
  displayName?: string;
  /** stdout chunk callback: line framing is wired by caller via protocol.createLineFramer. */
  onStdoutChunk?: (chunk: Uint8Array) => void;
  /** Optional stderr callback (forwarded live in addition to tail buffer, for debug logs). */
  onStderrChunk?: (chunk: Uint8Array) => void;
}

export interface SubprocessHandle {
  /** Process PID (undefined if spawn failed). */
  readonly pid: number | undefined;
  /** Write a line to stdin (appends \n). Silently drops (returns false) if subprocess is dead or not started. */
  writeLine(line: string): boolean;
  /** Kill process tree (idempotent). Marks cancelled=true and waits for exited to settle. */
  kill(): void;
  /** Process exit promise: resolves once with classified exit info (including stderr tail). */
  readonly exited: Promise<SubprocessExitInfo>;
}

function tailBuffer(): { push(chunk: Uint8Array): void; text(): string } {
  const parts: Buffer[] = [];
  let total = 0;
  return {
    push(chunk: Uint8Array) {
      const buf = Buffer.from(chunk);
      parts.push(buf);
      total += buf.byteLength;
      // Trim from front to stay within limit (keep tail).
      while (total > STDERR_TAIL_BYTES && parts.length > 0) {
        const head = parts[0]!;
        if (total - head.byteLength >= STDERR_TAIL_BYTES) {
          parts.shift();
          total -= head.byteLength;
        } else {
          const overflow = total - STDERR_TAIL_BYTES;
          parts[0] = head.subarray(overflow);
          total -= overflow;
          break;
        }
      }
    },
    text() {
      return Buffer.concat(parts).toString("utf8").trim();
    },
  };
}

/** Spawn a subprocess and return its handle. Sync/async spawn errors (ENOENT/EPERM) do not throw — they settle
 *  via exited as classified info so callers use a single attribute->report->display path without split try/catch. */
export function spawnSubprocess(options: SpawnSubprocessOptions): SubprocessHandle {
  const { cmd, args = [], cwd, env, signal } = options;
  const stderrTail = tailBuffer();
  let cancelled = false;
  let killed = false;
  let settled = false;

  let resolveExited!: (info: SubprocessExitInfo) => void;
  const exited = new Promise<SubprocessExitInfo>((resolve) => {
    resolveExited = resolve;
  });
  const settle = (info: SubprocessExitInfo) => {
    if (settled) return;
    settled = true;
    resolveExited(info);
  };

  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(cmd, args, {
      cwd,
      env: env ? { ...process.env, ...env } : process.env,
      // detached: puts child in its own process group on POSIX for group kill (killProcessTree negative pid);
      // harmless on Windows (taskkill /T kills by tree), kept for consistency.
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (err) {
    // Synchronous spawn throw (rare; usually arrives via async error event). Classify and settle immediately.
    settle({ kind: classifySpawnError(err), exitCode: null, signal: null, stderrTail: "", cancelled: false });
    return {
      pid: undefined,
      writeLine: () => false,
      kill: () => undefined,
      exited,
    };
  }

  const killInternal = () => {
    if (killed || settled) return;
    killed = true;
    if (child.pid !== undefined) killProcessTree(child.pid);
  };

  const onAbort = () => {
    cancelled = true;
    killInternal();
  };

  // Async spawn error (ENOENT/EPERM). close will not fire, so settle directly.
  child.once("error", (err) => {
    settle({ kind: classifySpawnError(err), exitCode: null, signal: null, stderrTail: stderrTail.text(), cancelled });
  });

  child.stdout?.on("data", (chunk: Buffer) => options.onStdoutChunk?.(chunk));
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrTail.push(chunk);
    options.onStderrChunk?.(chunk);
  });

  child.once("close", (exitCode, signalName) => {
    settle(
      classifyExit({
        exitCode,
        signal: (signalName as NodeJS.Signals | null) ?? null,
        cancelled,
        stderrTail: stderrTail.text(),
      }),
    );
  });

  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    // Remove abort listener after exit to avoid leaking handles on long-lived signals.
    void exited.finally(() => signal.removeEventListener("abort", onAbort));
  }

  return {
    pid: child.pid,
    writeLine(line: string): boolean {
      if (settled || killed || !child.stdin || child.stdin.destroyed) return false;
      try {
        child.stdin.write(line.endsWith("\n") ? line : `${line}\n`);
        return true;
      } catch {
        // stdin broken (child just died) — silently drop, not an error.
        return false;
      }
    },
    kill: () => {
      cancelled = true;
      killInternal();
    },
    exited,
  };
}

/** Convenience wrapper: run process to completion and format exit into a user-facing attribution message.
 *  Only for short one-shot tasks; long-lived streaming engines should use spawnSubprocess directly
 *  and wire protocol/bridge in onStdoutChunk. */
export async function runSubprocessToExit(options: SpawnSubprocessOptions): Promise<{
  info: SubprocessExitInfo;
  message: string;
}> {
  const handle = spawnSubprocess(options);
  const info = await handle.exited;
  return { info, message: describeExit(info, options.displayName ?? options.cmd, options.cmd) };
}
