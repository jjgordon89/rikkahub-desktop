// scripts/embedded-bash-smoke.ts — E2E smoke test for embedded bash fallback (Windows only).
//   bun run scripts/embedded-bash-smoke.ts   (from pc-server/)
//
// Verifies the embedded fallback tier in an isolated temp dataDir:
//   1. Without system bash, getShellConfig throws (and triggers lazy background extraction);
//   2. After extraction + refresh, probing resolves the embedded bash (runtime-bin);
//   3. Embedded bash can actually execute a command.
// Note: if Git Bash is installed on PATH, step 1 resolves system bash instead of throwing.
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) console.log("  ok  " + name);
  else { failures++; console.error("FAIL  " + name + (detail !== undefined ? "  →  " + JSON.stringify(detail) : "")); }
}

if (process.platform !== "win32") {
  console.log("[embedded-bash] Non-Windows platform; embedded bash is Windows-only, skipping.");
  process.exit(0);
}

const testDataDir = mkdtempSync(join(tmpdir(), "rkh-embed-smoke-"));
process.env.RIKKAHUB_PC_DATA_DIR = testDataDir;

const shell = await import("../workspace/tools/shell");

console.log("[embedded-bash] Embedded fallback smoke test, dataDir=" + testDataDir);

// 1st probe: may hit system Git Bash (if installed) or throw (triggering background extraction). Both are valid.
let firstShell: string | null = null;
try {
  firstShell = shell.getShellConfig().shell;
  console.log("  ok  1st probe resolved (system bash): " + firstShell);
} catch {
  console.log("  ok  1st probe threw (no system bash, background extraction triggered)");
}

// Wait for background extraction + refresh, then re-probe -> must resolve a working bash.
await new Promise((r) => setTimeout(r, 600));
shell.resetShellConfigCache();
const cfg = shell.getShellConfig();
check("probe resolves bash after refresh", Boolean(cfg.shell), cfg.shell);

// Should resolve embedded path if no system bash; system path is also valid if installed.
const isEmbedded = cfg.shell.includes("runtime-bin");
console.log(`  ..  resolved ${isEmbedded ? "embedded" : "system"} bash: ${cfg.shell}`);

// Resolved bash must execute a command (echo + awk pipeline covering coreutils + DLL closure).
const run = spawnSync(cfg.shell, [...cfg.args, 'echo smoke_ok; printf "1 2 3" | awk \'{print $2}\''], {
  encoding: "utf-8",
  timeout: 10000,
  windowsHide: true,
});
check("resolved bash runs echo+awk", run.status === 0 && String(run.stdout).includes("smoke_ok") && String(run.stdout).includes("2"), { status: run.status, out: run.stdout, err: run.stderr });

// Guard: if embedded bash was resolved, verify etc/fstab was extracted (MSYS2 uses it to mount /tmp
// to user Temp; otherwise bash prints "could not find /tmp" on every spawn and mktemp fails).
if (isEmbedded) {
  const fstabOk = existsSync(join(testDataDir, "runtime-bin", "bash", "etc", "fstab"));
  check("embedded extraction includes etc/fstab (/tmp mount table)", fstabOk);
}

rmSync(testDataDir, { recursive: true, force: true });
console.log(failures === 0 ? "\nPASS" : `\n${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
