// workspace/index.ts — Workspace entity management (foundation for agent mode)
// Rule: handles only workspace CRUD, directory lifecycle, and boundary root resolution;
// tool execution, path checks, and approvals live in tools (M1-3/M1-4).
// Stored in rikka_hub.db (§5.2) in PC-only tables, never included in cross-platform export (§9.1).

import { existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import type { Database } from "bun:sqlite";
import { dataDir, workspacesDir } from "../foundation/paths";
import { systemDenyDirs } from "./boundary";
import { FULL_ACCESS_SECURITY_WARNING } from "./approval";
import type { PcWorkspaceRow, Workspace, WorkspacePermissionPreset, WorkspaceStatus, WorkspaceType } from "../foundation/types";
import { id as newId } from "../foundation/utils";
import { getConversation, getConversationsDb, persistConversation } from "../conversations";
import { scheduleThrottledSaveState, state } from "../persistence/json-store";
import { reportError } from "../observability/app-errors";

const WORKSPACE_NAME_MAX = 80;

// ----- Schema (idempotent, lazy init) -----
//
// Created here instead of conversations/index.ts to keep one-way dependency (workspace -> conversations).
// Lazy init also survives live DB rebuilds (new Database instance is absent from the WeakSet).

function ensureWorkspaceSandboxColumns(handle: Database): void {
  try {
    const cols = handle.prepare("PRAGMA table_info(pc_workspace)").all() as { name: string }[];
    const names = new Set(cols.map((c) => c.name));
    if (!names.has("sandbox_backend")) {
      handle.exec("ALTER TABLE pc_workspace ADD COLUMN sandbox_backend TEXT NOT NULL DEFAULT 'local'");
    }
    if (!names.has("sandbox_image")) {
      handle.exec("ALTER TABLE pc_workspace ADD COLUMN sandbox_image TEXT DEFAULT ''");
    }
  } catch (err) {
    console.warn("[workspace-db] error ensuring sandbox columns:", err);
  }
}

const ensuredDbs = new WeakSet<Database>();

function db(): Database {
  const handle = getConversationsDb();
  if (!handle) throw new Error("conversations db not open");
  if (!ensuredDbs.has(handle)) {
    handle.exec(`
      CREATE TABLE IF NOT EXISTS pc_workspace (
        id                TEXT PRIMARY KEY NOT NULL,
        name              TEXT NOT NULL,
        type              TEXT NOT NULL,
        root              TEXT NOT NULL DEFAULT '',
        permission_preset TEXT NOT NULL,
        trusted_at        INTEGER,
        create_at         INTEGER NOT NULL,
        update_at         INTEGER NOT NULL,
        last_access_at    INTEGER NOT NULL
      );
    `);
    ensureWorkspaceSandboxColumns(handle);
    ensuredDbs.add(handle);
  }
  return handle;
}

// ----- Directory layout -----
//
// Every workspace has a host dir at workspacesDir/<id>/: tmp/ stores spilled shell output
// and PC-side scratch (even for folder workspaces, keeping user dirs clean). Managed workspaces
// also have files/ as the model-visible boundary root.

function hostDir(workspaceId: string): string {
  return join(workspacesDir, workspaceId);
}

export function workspaceTmpDir(workspaceId: string): string {
  return join(hostDir(workspaceId), "tmp");
}

function managedRoot(workspaceId: string): string {
  return join(hostDir(workspaceId), "files");
}

// ----- Row mapping -----
//
// Managed workspaces store empty root in DB and compute it from current dataDir on load,
// so relocating dataDir (RIKKAHUB_PC_DATA_DIR / portable install) self-heals without stale paths.

function normalizeType(raw: string): WorkspaceType {
  return raw === "folder" ? "folder" : "managed";
}

function normalizePreset(raw: string): WorkspacePermissionPreset {
  if (raw === "confirm_each" || raw === "full_access") return raw;
  return "balanced";
}

function rowToWorkspace(row: PcWorkspaceRow): Workspace {
  const type = normalizeType(row.type);
  return {
    id: row.id,
    name: row.name,
    type,
    root: type === "managed" ? managedRoot(row.id) : row.root,
    permissionPreset: normalizePreset(row.permission_preset),
    trustedAt: row.trusted_at ?? null,
    createAt: row.create_at,
    updateAt: row.update_at,
    lastAccessAt: row.last_access_at,
    sandboxBackend: (row.sandbox_backend as import("../foundation/types").SandboxBackend) || "local",
    sandboxImage: row.sandbox_image || null,
  };
}

/** Runtime health (computed, not persisted): missing root = missing (aligned with Android BROKEN). */
export function workspaceStatus(workspace: Workspace): WorkspaceStatus {
  try {
    return statSync(workspace.root).isDirectory() ? "ready" : "missing";
  } catch {
    return "missing";
  }
}

// ----- CRUD -----

export function listWorkspaces(): Workspace[] {
  const rows = db().prepare(
    "SELECT * FROM pc_workspace ORDER BY last_access_at DESC, create_at DESC, id DESC",
  ).all() as PcWorkspaceRow[];
  return rows.map(rowToWorkspace);
}

export function getWorkspace(workspaceId: string): Workspace | null {
  const row = db().prepare("SELECT * FROM pc_workspace WHERE id = ?").get(workspaceId) as PcWorkspaceRow | null;
  return row ? rowToWorkspace(row) : null;
}

function sanitizeName(raw: unknown, fallback: string): string {
  const name = String(raw ?? "").trim().slice(0, WORKSPACE_NAME_MAX);
  return name || fallback;
}

/** Path identity key: lowercased on case-insensitive Windows; resolve() normalizes separators
 *  and trailing slashes. Does not chase symlinks/junctions (boundary.ts handles escape checks). */
function comparablePath(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

/** Query half of the 1:1 workspace <-> folder invariant: returns the folder workspace bound to
 *  this directory (or null). Prevents duplicate parallel workspaces for the same folder.
 *  Managed roots live inside dataDir and are mutually exclusive with folder roots. */
export function findWorkspaceByRoot(root: string): Workspace | null {
  const target = comparablePath(root);
  for (const workspace of listWorkspaces()) {
    if (workspace.type === "folder" && comparablePath(workspace.root) === target) return workspace;
  }
  return null;
}

/** Validate a folder workspace root. Returns normalized absolute path or throws a UI-facing error. */
export function validateFolderRoot(rawRoot: unknown): string {
  const raw = String(rawRoot ?? "").trim();
  if (!raw || !isAbsolute(raw)) throw new Error("Must provide an absolute path");
  const root = resolve(raw);
  let stat;
  try {
    stat = statSync(root);
  } catch {
    throw new Error("Directory does not exist or is not accessible");
  }
  if (!stat.isDirectory()) throw new Error("Path is not a directory");
  // Filesystem root (C:\ or /) as boundary is equivalent to no boundary
  if (root === resolve(root, "..")) throw new Error("Cannot use filesystem root as a workspace");
  // Mutually exclusive with app dataDir so the model cannot modify app state
  const rootPrefixed = root + sep;
  const dataPrefixed = resolve(dataDir) + sep;
  if (rootPrefixed.startsWith(dataPrefixed) || dataPrefixed.startsWith(rootPrefixed)) {
    throw new Error("Workspace cannot overlap with the application data directory");
  }
  // Reject OS system directories (equal to or inside a system dir; C:\ is already blocked above).
  // Lowercased before comparison on case-insensitive Windows.
  for (const sysDir of systemDenyDirs()) {
    if (comparablePath(root) === comparablePath(sysDir) || comparablePath(rootPrefixed).startsWith(comparablePath(sysDir + sep))) {
      throw new Error("Cannot use an OS system directory as a workspace");
    }
  }
  return root;
}

/** Default name for a new managed workspace: "Default Workspace" first, then lowest unused "Workspace N" (G6). */
function nextManagedWorkspaceName(): string {
  const names = new Set(
    (db().prepare("SELECT name FROM pc_workspace").all() as { name: string }[]).map((row) => row.name),
  );
  if (!names.has("Default Workspace")) return "Default Workspace";
  for (let n = 2; ; n += 1) {
    const candidate = `Workspace ${n}`;
    if (!names.has(candidate)) return candidate;
  }
}

export function createWorkspace(input: { type: WorkspaceType; name?: unknown; root?: unknown; sandboxBackend?: import("../foundation/types").SandboxBackend; sandboxImage?: string }): Workspace {
  const now = Date.now();
  const workspaceId = newId();
  let root = "";
  let trustedAt: number | null = now; // managed workspaces are trusted on creation (§3.3)
  if (input.type === "folder") {
    root = validateFolderRoot(input.root);
    // 1:1 workspace <-> folder invariant: creating on an already-bound directory opens the
    // existing workspace (open-or-create) instead of creating a parallel one.
    const bound = findWorkspaceByRoot(root);
    if (bound) {
      touchWorkspaceAccess(bound.id);
      return getWorkspace(bound.id) ?? bound;
    }
    trustedAt = null; // folder workspaces require explicit trust confirmation
  }
  // Default permission preset: balanced, remembering the user's last explicit choice
  // (falls back to balanced if state is not yet loaded in unit tests).
  const preset: WorkspacePermissionPreset = normalizePreset(String(state?.settings?.workspaceLastPermissionPreset ?? ""));
  const fallbackName = input.type === "folder" ? root.split(sep).filter(Boolean).pop() ?? "Workspace" : nextManagedWorkspaceName();
  const name = sanitizeName(input.name, fallbackName);

  mkdirSync(workspaceTmpDir(workspaceId), { recursive: true });
  if (input.type === "managed") mkdirSync(managedRoot(workspaceId), { recursive: true });

  db().prepare(
    "INSERT INTO pc_workspace (id, name, type, root, permission_preset, trusted_at, create_at, update_at, last_access_at, sandbox_backend, sandbox_image) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(workspaceId, name, input.type, input.type === "folder" ? root : "", preset, trustedAt, now, now, now, input.sandboxBackend || "local", input.sandboxImage || "");
  const created = getWorkspace(workspaceId);
  if (!created) throw new Error("workspace insert failed");
  return created;
}

/** B6-1b: rebind support. patch.root applies only to folder workspaces (managed roots are
 * derived from dataDir). Rebinding to a new directory resets trusted_at so the user must
 * re-confirm trust for the new boundary. */
export function updateWorkspace(workspaceId: string, patch: { name?: unknown; permissionPreset?: unknown; root?: unknown; sandboxBackend?: unknown; sandboxImage?: unknown }): Workspace | null {
  const existing = getWorkspace(workspaceId);
  if (!existing) return null;
  const name = patch.name !== undefined ? sanitizeName(patch.name, existing.name) : existing.name;
  let preset = existing.permissionPreset;
  if (patch.permissionPreset !== undefined) {
    const raw = String(patch.permissionPreset);
    if (raw !== "confirm_each" && raw !== "balanced" && raw !== "full_access") {
      throw new Error("Invalid permission preset");
    }
    preset = raw;
    if (preset !== existing.permissionPreset) {
      if (preset === "full_access") {
        console.warn(`[security] workspace ${workspaceId}: ${FULL_ACCESS_SECURITY_WARNING}`);
      }
      if (state?.settings) {
        // Remember user's last choice as default preset for new workspaces (PC-only, throttled save).
        state.settings.workspaceLastPermissionPreset = preset;
        scheduleThrottledSaveState();
      }
    }
  }
  let root = existing.type === "folder" ? existing.root : "";
  let trustedAt = existing.trustedAt;
  if (patch.root !== undefined) {
    if (existing.type !== "folder") throw new Error("Only folder workspaces can rebind directory");
    const newRoot = validateFolderRoot(patch.root);
    // Case-only differences count as the same directory (comparablePath): do not reset trust.
    if (comparablePath(newRoot) !== comparablePath(existing.root)) {
      // Other half of 1:1 invariant: reject if target directory is already bound to another workspace.
      const bound = findWorkspaceByRoot(newRoot);
      if (bound && bound.id !== workspaceId) throw new Error(`Folder is already bound to workspace "${bound.name}"`);
      root = newRoot;
      trustedAt = null; // rebound to new directory -> reset trust gate
    }
  }
  db().prepare("UPDATE pc_workspace SET name = ?, permission_preset = ?, root = ?, trusted_at = ?, update_at = ? WHERE id = ?")
    .run(name, preset, root, trustedAt, Date.now(), workspaceId);
  return getWorkspace(workspaceId);
}

/** Confirm trust gate (§3.3, folder workspaces). Managed workspaces are trusted on creation; idempotent. */
export function trustWorkspace(workspaceId: string): Workspace | null {
  const existing = getWorkspace(workspaceId);
  if (!existing) return null;
  if (existing.trustedAt === null) {
    const now = Date.now();
    db().prepare("UPDATE pc_workspace SET trusted_at = ?, update_at = ? WHERE id = ?").run(now, now, workspaceId);
  }
  return getWorkspace(workspaceId);
}

export function touchWorkspaceAccess(workspaceId: string): void {
  db().prepare("UPDATE pc_workspace SET last_access_at = ? WHERE id = ?").run(Date.now(), workspaceId);
}

/**
 * Delete workspace: managed deletes host dir (including files/); folder deletes only tmp/,
 * never touching the user's real directory (§5.2). Bound conversations are unbound to chat mode.
 *
 * Unbinding goes through the working-set instance (getConversation -> mutate -> persistConversation)
 * so in-memory instances don't overwrite the DB on later flush.
 *
 * B5-1 atomicity: unbind one by one and abort immediately on failure without deleting the workspace
 * record, reporting how many were unbound so retrying is idempotent.
 */
export function deleteWorkspace(workspaceId: string): boolean {
  const existing = getWorkspace(workspaceId);
  if (!existing) return false;

  const boundIds = (db().prepare("SELECT id FROM pc_conversation WHERE workspace_id = ?").all(workspaceId) as { id: string }[])
    .map((row) => row.id);
  let unbound = 0;
  for (const convId of boundIds) {
    const conversation = getConversation(convId);
    if (!conversation) {
      // Conversation was concurrently deleted between SELECT and unbind: skip and count as handled.
      unbound += 1;
      continue;
    }
    conversation.workspaceId = null;
    conversation.workspaceCwd = null;
    conversation.updateAt = Date.now();
    try {
      persistConversation(conversation);
    } catch (err) {
      reportError(
        "workspace",
        "warn",
        `Failed to delete workspace: error unbinding conversation ${convId} (${unbound}/${boundIds.length} unbound, workspace not deleted, safe to retry)`,
        err,
        "workspace_delete_unbind_failed",
        { workspaceId, failedConversationId: convId, unbound, total: boundIds.length },
      );
      return false;
    }
    unbound += 1;
  }

  db().prepare("DELETE FROM pc_workspace WHERE id = ?").run(workspaceId);

  // Best-effort directory cleanup: report errors without rolling back (record is already deleted,
  // and UUID won't collide).
  const dir = hostDir(workspaceId);
  // Defensive assertion: deleted dir must be under managed host root, never a folder workspace's user dir
  if (resolve(dir).startsWith(resolve(workspacesDir) + sep) && existsSync(dir)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      reportError("workspace", "warn", `Failed to clean up workspace directory (record deleted, leftover dir can be removed manually): ${dir}`, err, "workspace_dir_cleanup_failed");
    }
  }
  return true;
}
