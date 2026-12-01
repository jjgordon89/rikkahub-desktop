// Adapted from pi (https://github.com/badlogic/pi-mono), MIT © Mario Zechner
// Derived from packages/coding-agent/src/utils/shell.ts (v0.83.0) for the bash tool.
// Windows locates Git Bash / PATH bash only (never falls back to PowerShell).
// Probing improvements: derive bash.exe from git.exe on PATH, verify candidates with a real
// `echo` check (deprioritizing the System32 WSL stub), and cache the verified result.

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { reportError } from "../../observability/app-errors";

export interface ShellConfig {
  shell: string;
  args: string[];
  commandTransport?: "argv" | "stdin";
}

/**
 * Find bash executable on PATH (cross-platform)
 */
function isLegacyWslBashPath(path: string): boolean {
  const normalized = path.replace(/\//g, "\\").toLowerCase();
  return /^[a-z]:\\windows\\(?:system32|sysnative)\\bash\.exe$/.test(normalized);
}

export function getBashShellConfig(shell: string): ShellConfig {
  return isLegacyWslBashPath(shell) ? { shell, args: ["-s"], commandTransport: "stdin" } : { shell, args: ["-c"] };
}

/** Locate executables via `where`/`which`, returning all existing matches. */
function findExecutablesOnPath(executable: string): string[] {
  const isWindows = process.platform === "win32";
  try {
    const result = spawnSync(isWindows ? "where" : "which", [executable], {
      encoding: "utf-8",
      timeout: 5000,
      windowsHide: true,
    });
    if (result.status !== 0 || !result.stdout) return [];
    return result.stdout
      .trim()
      .split(/\r?\n/)
      .map((line) => line.trim())
      // Windows `where` may return non-existent paths; Unix `which` output is trusted.
      .filter((line) => line && (!isWindows || existsSync(line)));
  } catch {
    return [];
  }
}

/** Verify a candidate shell can execute `echo` (filters out broken WSL stubs). Exported for embedded-bash. */
export function shellRunsBash(config: ShellConfig): boolean {
  const marker = "__rikkahub_shell_ok__";
  try {
    const result =
      config.commandTransport === "stdin"
        ? spawnSync(config.shell, config.args, {
            input: `echo ${marker}\n`,
            encoding: "utf-8",
            timeout: 10_000,
            windowsHide: true,
          })
        : spawnSync(config.shell, [...config.args, `echo ${marker}`], {
            encoding: "utf-8",
            timeout: 10_000,
            windowsHide: true,
          });
    return result.status === 0 && String(result.stdout ?? "").includes(marker);
  } catch {
    return false;
  }
}

/** Derive sibling bash.exe from git.exe on PATH (covers non-standard Git install paths). */
function deriveBashFromGit(): string[] {
  const candidates: string[] = [];
  for (const gitPath of findExecutablesOnPath("git.exe")) {
    // Typical layouts: <install>\cmd\git.exe, <install>\bin\git.exe, or <install>\mingw64\bin\git.exe
    const installRoots = new Set<string>();
    let dir = dirname(gitPath);
    for (let hops = 0; hops < 2; hops++) {
      installRoots.add(dir);
      dir = dirname(dir);
    }
    for (const root of installRoots) {
      candidates.push(join(root, "bin", "bash.exe"), join(root, "usr", "bin", "bash.exe"));
    }
  }
  return candidates.filter((path) => existsSync(path));
}

/** Windows candidate list ordered by reliability (WSL stub last), deduplicated before verification. */
function windowsBashCandidates(): string[] {
  const candidates: string[] = [];
  const programFiles = process.env.ProgramFiles;
  if (programFiles) candidates.push(`${programFiles}\\Git\\bin\\bash.exe`);
  const programFilesX86 = process.env["ProgramFiles(x86)"];
  if (programFilesX86) candidates.push(`${programFilesX86}\\Git\\bin\\bash.exe`);
  candidates.push(...deriveBashFromGit());
  candidates.push(...findExecutablesOnPath("bash.exe"));

  const seen = new Set<string>();
  const normal: string[] = [];
  const legacyWsl: string[] = [];
  for (const candidate of candidates) {
    const key = candidate.toLowerCase();
    if (seen.has(key) || !existsSync(candidate)) continue;
    seen.add(key);
    (isLegacyWslBashPath(candidate) ? legacyWsl : normal).push(candidate);
  }
  return [...normal, ...legacyWsl];
}

/** Module-level cache for verified default shell config (customShellPath bypasses cache). */
let verifiedConfigCache: ShellConfig | null = null;

export function resetShellConfigCache(): void {
  verifiedConfigCache = null;
}

/**
 * Resolve shell configuration based on platform and an optional explicit shell path.
 * Resolution order:
 * 1. User-specified shellPath
 * 2. On Windows: Git Bash in known locations, git.exe-derived, then bash on PATH —
 *    each candidate must pass a real `echo` run (verified result is cached)
 * 3. On Unix: /bin/bash, then bash on PATH, then fallback to sh
 */
export function getShellConfig(customShellPath?: string): ShellConfig {
  // 1. Check user-specified shell path
  if (customShellPath) {
    if (existsSync(customShellPath)) {
      return getBashShellConfig(customShellPath);
    }
    throw new Error(`Custom shell path not found: ${customShellPath}`);
  }

  if (process.platform === "win32") {
    if (verifiedConfigCache) return verifiedConfigCache;

    const candidates = windowsBashCandidates();
    for (const candidate of candidates) {
      const config = getBashShellConfig(candidate);
      if (shellRunsBash(config)) {
        verifiedConfigCache = config;
        return config;
      }
    }

    // Embedded bash fallback (lazy import avoids circular dependency with embedded-bash.ts).
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { embeddedBashAvailableSync, ensureEmbeddedBash } = require("./embedded-bash") as typeof import("./embedded-bash");

    // Sync fast path: already extracted and verified embedded bash.
    const embedded = embeddedBashAvailableSync();
    if (embedded) {
      const config = getBashShellConfig(embedded);
      if (shellRunsBash(config)) {
        verifiedConfigCache = config;
        return config;
      }
    }

    // Trigger lazy background extraction without blocking; clears cache when ready.
    void ensureEmbeddedBash()
      .then(() => resetShellConfigCache())
      .catch(() => { /* failure already reported */ });

    const searched = candidates.length
      ? `Found but not runnable (e.g. WSL launcher without an installed distribution):\n${candidates.map((p) => `  ${p}`).join("\n")}`
      : "No bash.exe candidates were found on this machine.";
    throw new Error(
      `No working bash shell found. A built-in terminal is being prepared in the background — re-check in a moment. Otherwise:\n` +
        `  1. Install Git for Windows: https://git-scm.com/download/win\n` +
        `  2. Add your bash to PATH (Cygwin, MSYS2, etc.)\n` +
        `  3. Set a custom bash path in Settings\n\n` +
        searched,
    );
  }

  // Unix: try /bin/bash, then bash on PATH, then fallback to sh
  if (existsSync("/bin/bash")) {
    return getBashShellConfig("/bin/bash");
  }

  const bashOnPath = findExecutablesOnPath("bash")[0];
  if (bashOnPath) {
    return getBashShellConfig(bashOnPath);
  }

  return { shell: "sh", args: ["-c"] };
}

export function getShellEnv(): NodeJS.ProcessEnv {
  return { ...process.env };
}

/**
 * Detached child processes must be tracked so they can be killed on parent
 * shutdown signals (SIGHUP/SIGTERM).
 */
const trackedDetachedChildPids = new Set<number>();

export function trackDetachedChildPid(pid: number): void {
  trackedDetachedChildPids.add(pid);
}

export function untrackDetachedChildPid(pid: number): void {
  trackedDetachedChildPids.delete(pid);
}

export function killTrackedDetachedChildren(): void {
  for (const pid of trackedDetachedChildPids) {
    killProcessTree(pid);
  }
  trackedDetachedChildPids.clear();
}

/** Synchronous liveness check via kill(pid, 0): true if alive or EPERM, false on ESRCH. */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // ESRCH = dead; EPERM/other = treat as alive.
    return (err as NodeJS.ErrnoException)?.code === "ESRCH" ? false : true;
  }
}

/**
 * Kill a process and all its children (cross-platform)
 */
export function killProcessTree(pid: number): void {
  if (process.platform === "win32") {
    // Use taskkill on Windows to kill process tree.
    // A4-2: attach error/exit listeners to taskkill and fall back to direct kill if still alive.
    let killer: ReturnType<typeof spawn>;
    try {
      killer = spawn("taskkill", ["/F", "/T", "/PID", String(pid)], {
        stdio: "ignore",
        detached: true,
        windowsHide: true,
      });
    } catch (err) {
      // Synchronous spawn error: fall back to killing the main process directly.
      reportError("workspace", "warn", `taskkill failed to start; falling back to direct kill: ${pid}`, err, "process_tree_kill_failed", { pid });
      killSingleProcess(pid);
      return;
    }
    // Async spawn error: fall back to direct kill and report.
    killer.once("error", (err) => {
      reportError("workspace", "warn", `taskkill process error; falling back to direct kill: ${pid}`, err, "process_tree_kill_failed", { pid });
      killSingleProcess(pid);
    });
    killer.once("exit", (code) => {
      // Exit 0 or 128/256 (not found) means success; otherwise if still alive, fall back to direct kill.
      const gone = code === 0 || code === 128 || code === 256;
      if (gone || !processAlive(pid)) return;
      reportError("workspace", "warn", `taskkill failed to terminate process tree (exit=${code}); falling back to direct kill: ${pid}`, undefined, "process_tree_kill_failed", { pid, exitCode: code ?? -1 });
      killSingleProcess(pid);
    });
  } else {
    // Use SIGKILL on Unix/Linux/Mac
    try {
      process.kill(-pid, "SIGKILL");
    } catch (err) {
      // Process-group kill failed; fall back to killing the child process directly.
      if ((err as NodeJS.ErrnoException)?.code !== "ESRCH") {
        reportError("workspace", "warn", `Process group kill failed; falling back to single-process kill: ${pid}`, err, "process_group_kill_failed", { pid });
      }
      killSingleProcess(pid);
    }
  }
}

/** Single-process fallback kill (cross-platform). Ignores ESRCH; reports real errors. */
function killSingleProcess(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ESRCH") {
      reportError("workspace", "warn", `Failed to terminate process: ${pid}`, err, "process_kill_failed", { pid });
    }
  }
}
