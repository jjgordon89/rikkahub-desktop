// scripts/build-bash-bundle.ts — Bundler for embedded bash runtime (Windows only).
// Extracts bash + minimal coreutils subset + full DLL closure from a local Git for Windows (MSYS2)
// installation into pc-server/assets/bash-bundle.tar.gz (embedded via with { type: "file" }),
// and writes bash-bundle.version.json (checked into git for extraction version checks).
//
// Usage:
//   bun run scripts/build-bash-bundle.ts [--src <Git install root>] [--force]
//   --src   Git for Windows install root (containing usr/bin). Auto-detected from PATH/common paths by default.
//   --force Rebuild even if the archive exists with a matching version stamp.
//
// Design note: uses ldd recursively to collect all msys-*.dll dependencies automatically
// (manual lists easily miss implicit deps like msys-gcc_s-seh-1.dll). Keeps flat usr/bin/ layout.

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, copyFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

// -- Tool list (common subset for agent commands; excludes large tools like git/ssh/vim/perl/gpg) --
// sh.exe is a copy of bash (enters POSIX mode when invoked as sh), included for `sh -c`.
const TOOLS = [
  "bash.exe", "sh.exe",
  // Files and text
  "ls.exe", "cat.exe", "cp.exe", "mv.exe", "rm.exe", "rmdir.exe", "mkdir.exe", "pwd.exe",
  "echo.exe", "printf.exe", "grep.exe", "sed.exe", "gawk.exe", "awk.exe", "find.exe", "xargs.exe",
  "head.exe", "tail.exe", "wc.exe", "sort.exe", "uniq.exe", "cut.exe", "tr.exe", "tee.exe",
  "diff.exe", "comm.exe", "paste.exe", "join.exe", "du.exe", "df.exe",
  // Paths and system
  "test.exe", "dirname.exe", "basename.exe", "realpath.exe", "readlink.exe", "cygpath.exe",
  "touch.exe", "chmod.exe", "uname.exe", "which.exe", "sleep.exe", "date.exe", "env.exe",
  "true.exe", "false.exe", "mktemp.exe", "install.exe", "unlink.exe",
  "id.exe", "whoami.exe", "hostname.exe", "nproc.exe",
  // Compression (commonly used by agents)
  "gzip.exe", "gunzip", "zcat", "tar.exe",
];

const ROOT = resolve(import.meta.dir, "..");
const ASSETS_DIR = join(ROOT, "assets");
const STAGING_DIR = join(ASSETS_DIR, "bash");           // gitignored staging directory
const OUT_BUNDLE = join(ASSETS_DIR, "bash-bundle.tar.gz"); // gitignored artifact
const OUT_VERSION = join(ASSETS_DIR, "bash-bundle.version.json"); // version stamp checked into git

interface Args { src: string | null; force: boolean }
function parseArgs(): Args {
  const args = process.argv.slice(2);
  let src: string | null = null;
  let force = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--src") src = args[++i] ?? null;
    else if (args[i] === "--force") force = true;
  }
  return { src, force };
}

/** Derive Git install root from git.exe on PATH (<install>\\{cmd,bin,mingw64\\bin}\\git.exe -> walk up). */
function deriveGitRootFromPath(): string | null {
  const found = spawnSync("where", ["git.exe"], { encoding: "utf-8", timeout: 5000, windowsHide: true });
  if (found.status !== 0 || !found.stdout) return null;
  for (const line of found.stdout.trim().split(/\r?\n/)) {
    const p = line.trim();
    if (!p) continue;
    // <root>\\cmd\\git.exe or <root>\\mingw64\\bin\\git.exe -> walk up to root containing usr/bin
    let dir = dirname(p);
    for (let hops = 0; hops < 3; hops++) {
      if (existsSync(join(dir, "usr", "bin", "bash.exe"))) return dir;
      dir = dirname(dir);
    }
  }
  return null;
}

function resolveGitRoot(src: string | null): string {
  const candidates = [
    src,
    process.env.ProgramFiles ? join(process.env.ProgramFiles, "Git") : null,
    process.env["ProgramFiles(x86)"] ? join(process.env["ProgramFiles(x86)"], "Git") : null,
    deriveGitRootFromPath(),
  ].filter((c): c is string => Boolean(c));
  for (const c of candidates) {
    if (existsSync(join(c, "usr", "bin", "bash.exe"))) return c;
  }
  throw new Error(
    "Git for Windows install root not found (must contain usr/bin/bash.exe). Specify with --src, e.g. --src \"D:\\SoftWare\\Git\"",
  );
}

/** Recursively compute the full msys DLL closure for a set of executables via ldd. */
function collectDllClosure(gitRoot: string, exes: string[]): Set<string> {
  const usrBin = join(gitRoot, "usr", "bin");
  const dlls = new Set<string>();
  const ldd = join(usrBin, "ldd.exe");
  if (!existsSync(ldd)) throw new Error(`ldd.exe not found in ${usrBin}; cannot compute DLL closure`);
  for (const exe of exes) {
    const exePath = join(usrBin, exe);
    if (!existsSync(exePath)) continue; // Script (no .exe), skip
    const res = spawnSync(ldd, [exePath], { encoding: "utf-8", timeout: 10000 });
    const out = String(res.stdout ?? "");
    for (const m of out.matchAll(/msys-[a-z0-9._-]*\.dll/gi)) dlls.add(m[0]);
  }
  return dlls;
}

function sha256File(path: string): string {
  const { createHash } = require("node:crypto");
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

async function main() {
  if (process.platform !== "win32") {
    console.log("[bash-bundle] Non-Windows platform; embedded bash is Windows-only, skipping.");
    return;
  }
  const { src, force } = parseArgs();
  const gitRoot = resolveGitRoot(src);
  console.log(`[bash-bundle] source: ${gitRoot}`);

  // Idempotent: skip if version stamp matches source msys2 and bundle exists (unless --force).
  const stampPath = join(gitRoot, "usr", "bin", "msys-2.0.dll");
  const msysMtime = statSync(stampPath).mtimeMs;
  if (!force && existsSync(OUT_BUNDLE) && existsSync(OUT_VERSION)) {
    const prev = JSON.parse(readFileSync(OUT_VERSION, "utf-8"));
    if (prev.msys2MtimeMs === msysMtime) {
      console.log(`[bash-bundle] version stamp matches (msys2 mtime ${msysMtime}), up to date; skipping. Use --force to rebuild.`);
      return;
    }
  }

  // 1. Compute DLL closure
  const dlls = [...collectDllClosure(gitRoot, TOOLS)].sort();
  console.log(`[bash-bundle] ${TOOLS.length} tools, ${dlls.length} DLLs in closure: ${dlls.join(", ")}`);

  // 2. Populate staging: flat usr/bin/ (exe + dll + scripts), LICENSE/NOTICE + etc/fstab at root
  rmSync(STAGING_DIR, { recursive: true, force: true });
  const stageBin = join(STAGING_DIR, "usr", "bin");
  mkdirSync(stageBin, { recursive: true });
  const usrBin = join(gitRoot, "usr", "bin");
  let copied = 0;
  for (const tool of TOOLS) {
    const from = join(usrBin, tool);
    if (!existsSync(from)) { console.warn(`  [warn] source missing ${tool}, skipping`); continue; }
    copyFileSync(from, join(stageBin, tool));
    copied++;
  }
  for (const dll of dlls) {
    copyFileSync(join(usrBin, dll), join(stageBin, dll));
    copied++;
  }
  // Compliance: Git for Windows / MSYS2 is GPL-2.0; include license notices when embedding.
  copyFileSync(join(gitRoot, "LICENSE.txt"), join(STAGING_DIR, "LICENSE.txt"));
  // MSYS2 startup checks require /tmp to be a valid directory resolved via <root>/etc/fstab.
  // Write the usertemp entry matching system Git so /tmp maps to the user Temp dir and mktemp/tar work.
  const stageEtc = join(STAGING_DIR, "etc");
  mkdirSync(stageEtc, { recursive: true });
  writeFileSync(
    join(stageEtc, "fstab"),
    [
      "# Minimal mount table for the embedded bash runtime (mirrors Git for Windows).",
      "none / cygdrive binary,posix=0,noacl,user 0 0",
      "none /tmp usertemp binary,posix=0,noacl 0 0",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(STAGING_DIR, "NOTICE.txt"),
    [
      "Embedded minimal bash runtime for RikkaHub PC (Windows).",
      "Subset of Git for Windows / MSYS2 (bash + coreutils + runtime DLLs).",
      "Source & license: https://gitforwindows.org/  (GPL-2.0; see LICENSE.txt).",
      "This bundle ships only the shell interpreter and core utilities the AI agent",
      "needs to execute commands; it is not a full Git distribution.",
      "",
    ].join("\n"),
  );
  console.log(`[bash-bundle] staging ready: ${copied} files + LICENSE/NOTICE`);

  // 3. Pack as tar.gz (for Bun.Archive). Use Windows native bsdtar (C:\Windows\System32\tar.exe)
  //    rather than MSYS2 tar, which misparses "D:\..." drive colons as remote host:path.
  const listing = readdirSync(stageBin).sort();
  const systemTar = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
  const tarRes = spawnSync(
    systemTar, ["-czf", OUT_BUNDLE, "-C", STAGING_DIR, "LICENSE.txt", "NOTICE.txt", "etc", "usr"],
    { encoding: "utf-8", windowsHide: true },
  );
  if (tarRes.status !== 0) throw new Error(`tar packing failed: ${tarRes.stderr}`);
  const sizeMb = (statSync(OUT_BUNDLE).size / 1024 / 1024).toFixed(1);
  console.log(`[bash-bundle] bundle ${OUT_BUNDLE} (${sizeMb} MB, ${listing.length} entries in usr/bin)`);

  // 4. Version stamp (checked into git): used at runtime to decide whether to reuse or overwrite extracted files.
  const manifest = {
    bundleVersion: `msys2-${msysMtime}`,           // Use msys-2.0.dll mtime as version fingerprint
    msys2MtimeMs: msysMtime,
    fileCount: copied,
    sha256: sha256File(OUT_BUNDLE),
    tools: TOOLS,
    dlls,
    builtAt: new Date().toISOString(),
  };
  writeFileSync(OUT_VERSION, JSON.stringify(manifest, null, 2) + "\n");
  console.log(`[bash-bundle] version stamp ${OUT_VERSION} (bundleVersion=${manifest.bundleVersion})`);
  console.log(`[bash-bundle] done. Next: bun run compile (embeds tar.gz into exe automatically).`);
}

main().catch((err) => {
  console.error("[bash-bundle] failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
