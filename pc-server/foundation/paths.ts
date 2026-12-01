// foundation/paths.ts — Path constants.
// Discipline: exports path strings only, no business logic or side effects.

import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";

// Repo root (parent of web-ui/, fonts/, icons/, pc-data/). This file lives in pc-server/foundation/,
// so go up two levels. import.meta.dir is location-sensitive — update this if moving the file.
export const sourceRootDir = resolve(import.meta.dir, "..", "..");
export const executableDir = dirname(process.execPath);
export const rootDir = existsSync(join(executableDir, "web-ui")) ? executableDir : sourceRootDir;
export const dataDir = resolve(process.env.RIKKAHUB_PC_DATA_DIR ?? join(rootDir, "pc-data"));

export const filesDir = join(dataDir, "files");
export const skillsDir = join(dataDir, "skills");
// Workspace host directory (agent mode). Managed workspaces live under workspaces/<id>/{files/, tmp/}:
// files/ is the model-visible boundary root, tmp/ holds spilled shell output; folder workspaces point
// root to the user's real directory while still keeping tmp/ here.
export const workspacesDir = join(dataDir, "workspaces");
// User-uploaded custom fonts under pc-data/ (gitignored, preserved across app updates).
export const customFontsDir = join(dataDir, "fonts");
// pi engine agentDir (ephemeral guest dir). auth.json/models.json are never written — models and keys
// are injected in-memory via ModelRuntime from state.json. Legacy sessions/ subdir is retired (P7) and
// swept on startup; context is rebuilt deterministically each turn via pi-engine/context-encoder.
export const piAgentDir = join(dataDir, "pi-agent");
// Global workspace instructions (engine-agnostic user-level instructions; pi injects via
// agentsFilesOverride, future engines import agents/ directly).
export const globalAgentsPath = join(dataDir, "AGENTS.md");
export const statePath = join(dataDir, "state.json");
// Origin-relay landing record (read/written by api/origin-relay.ts): machine-local browser storage
// pointer; must never be included in backups.
export const uiOriginRecordPath = join(dataDir, "ui-origin.json");
// Live conversation DB (SQLite, WAL). Moved out of state.json in 1.2.6 for incremental upserts
// during streaming. Separate file/schema from Android-compatible export DBs: pc_conversation and
// pc_message_node are a PC superset (including system_prompt).
export const conversationsDbPath = join(dataDir, "rikka_hub.db");
export const skipVersionPath = join(dataDir, "skip-version.txt");
// Cache directory for downloaded update packages under persistent dataDir (not OS tempDir so
// cleanup/reboots don't force re-downloads). Shared by probeCachedInstaller / update/download / update/apply.
export const updatesCacheDir = join(dataDir, "updates");

export const memoryDir = join(dataDir, "memory");
export const globalMemoryPath = join(memoryDir, "global_memory.json");
export const assistantMemoryPath = join(memoryDir, "assistant_memory.json");
export const pendingMemoryPath = join(memoryDir, "pending_memory.json");

export const deviceIdPath = join(dataDir, "device-id.txt");

// Startup/crash forensic trace (boot-trace.ts): leaves nothing in logs/ on clean runs;
// only retains a trace when the previous boot crashed.
//   pending: milestone marker deleted once Bun.serve listens; surviving to next boot = crash.
//   server.log: previous pending trace archived by capturePreviousBootTrace for inspection.
export const logsDir = join(dataDir, "logs");
export const bootPendingPath = join(logsDir, "server.boot.pending.log");
export const bootLogPath = join(logsDir, "server.log");

// Extracted embedded bash runtime dir (Windows only). Fixed path under dataDir (AV-friendly,
// cleaned on uninstall), re-extracted only when version stamp changes. Keeps flat MSYS2 usr/bin/ layout.
export const runtimeBinDir = join(dataDir, "runtime-bin");
export const embeddedBashDir = join(runtimeBinDir, "bash");
export const embeddedBashExe = join(embeddedBashDir, "usr", "bin", "bash.exe");
export const embeddedBashStampPath = join(embeddedBashDir, ".rikkahub-stamp.json");

export const MODELS_DEV_CACHE_PATH = join(dataDir, "models-dev-cache.json");
