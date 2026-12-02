// workspace/workspace.test.ts — Workspace entity management unit tests (M1-1)
// Covers: managed/folder creation & lifecycle, folder root validation, permission presets,
// trust gate, deletion (dir cleanup + working-set unbinding), and idempotent column migration.
import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse, sep } from "node:path";

// paths.ts captures dataDir at import time — set env var before dynamically importing modules under test.
process.env.RIKKAHUB_PC_DATA_DIR = mkdtempSync(join(tmpdir(), "rkh-workspace-test-"));

const { workspacesDir, dataDir } = await import("../foundation/paths");
const conversations = await import("../conversations");
const { configureWorkingSet } = await import("../conversations/working-set");
const { getConversationMeta } = await import("../conversations/read-queries");
const ws = await import("./index");

const db = conversations.openConversationsDb();
// Working-set injection is module-global and may be overwritten by other tests; re-inject in beforeAll
// so getConversation hits the real DB during this file (see runtime.test.ts).
function installWorkingSet() {
  configureWorkingSet({
    loadConversation: (convId) => {
      const meta = getConversationMeta(db, convId);
      if (!meta) return undefined;
      meta.messages = conversations.loadConversationNodesFromDb(db, convId);
      return meta;
    },
    isGenerating: () => false,
    hasSseClients: () => false,
    hasDirty: () => false,
  });
}
installWorkingSet();
beforeAll(installWorkingSet);

function makeConversation(convId: string, workspaceId: string | null) {
  return {
    id: convId,
    assistantId: "a1",
    systemPrompt: null,
    title: `t-${convId}`,
    messages: [],
    chatSuggestions: [],
    isPinned: false,
    createAt: 1000,
    updateAt: 2000,
    workspaceId,
    workspaceCwd: workspaceId ? "sub" : null,
  };
}

describe("managed workspace", () => {
  test("create: provisions dir, trusted on creation, confirm_each preset, root under files/", () => {
    const workspace = ws.createWorkspace({ type: "managed", name: "  My Workspace  " });
    expect(workspace.name).toBe("My Workspace");
    expect(workspace.type).toBe("managed");
    expect(workspace.permissionPreset).toBe("confirm_each");
    expect(workspace.trustedAt).not.toBeNull();
    expect(workspace.root).toBe(join(workspacesDir, workspace.id, "files"));
    expect(existsSync(workspace.root)).toBe(true);
    expect(existsSync(ws.workspaceTmpDir(workspace.id))).toBe(true);
    expect(ws.workspaceStatus(workspace)).toBe("ready");
  });

  test("empty name falls back to default; visible in list", () => {
    const workspace = ws.createWorkspace({ type: "managed", name: "   " });
    expect(workspace.name).toBe("Default Workspace");
    expect(ws.listWorkspaces().some((w) => w.id === workspace.id)).toBe(true);
  });
});

describe("folder workspace root validation", () => {
  test("rejects OS system directories (exact or nested)", () => {
    if (process.platform === "win32") {
      const winDir = process.env.SystemRoot ?? "C:\\Windows";
      expect(() => ws.validateFolderRoot(winDir)).toThrow("Cannot use an OS system directory as a workspace");
      expect(() => ws.validateFolderRoot(winDir.toLowerCase())).toThrow("Cannot use an OS system directory as a workspace");
      expect(() => ws.validateFolderRoot(join(winDir, "System32"))).toThrow("Cannot use an OS system directory as a workspace");
    } else {
      expect(() => ws.validateFolderRoot("/etc")).toThrow("Cannot use an OS system directory as a workspace");
      expect(() => ws.validateFolderRoot("/usr/lib")).toThrow("Cannot use an OS system directory as a workspace");
    }
  });

  test("rejects relative path, missing path, file, drive root, and dataDir overlap", () => {
    expect(() => ws.createWorkspace({ type: "folder", root: "relative/path" })).toThrow("absolute path");
    expect(() => ws.createWorkspace({ type: "folder", root: join(tmpdir(), "rkh-definitely-missing-xyz") })).toThrow("does not exist");
    const filePath = join(mkdtempSync(join(tmpdir(), "rkh-ws-f-")), "a.txt");
    writeFileSync(filePath, "x");
    expect(() => ws.createWorkspace({ type: "folder", root: filePath })).toThrow("not a directory");
    const diskRoot = parse(tmpdir()).root;
    expect(() => ws.createWorkspace({ type: "folder", root: diskRoot })).toThrow("root");
    expect(() => ws.createWorkspace({ type: "folder", root: dataDir })).toThrow("overlap");
    expect(() => ws.createWorkspace({ type: "folder", root: join(dataDir, "workspaces") })).toThrow("overlap");
    const parentOfData = join(dataDir, "..");
    expect(() => ws.createWorkspace({ type: "folder", root: parentOfData })).toThrow("overlap");
  });

  test("preset memory: last user choice becomes default for new workspaces", async () => {
    const store = await import("../persistence/json-store");
    const prev = store.state;
    // Minimal valid settings with only the keys read/written by this feature; restored in finally.
    store.setState({ settings: { workspaceLastPermissionPreset: null } } as never);
    try {
      const first = ws.createWorkspace({ type: "managed", name: "mem-1" });
      expect(first.permissionPreset).toBe("confirm_each"); // No memory -> default preset
      ws.updateWorkspace(first.id, { permissionPreset: "full_access" });
      const second = ws.createWorkspace({ type: "managed", name: "mem-2" });
      expect(second.permissionPreset).toBe("full_access"); // Inherits last choice
      const dir = mkdtempSync(join(tmpdir(), "rkh-ws-mem-"));
      const folder = ws.createWorkspace({ type: "folder", root: dir });
      expect(folder.permissionPreset).toBe("full_access"); // folder type also inherits
    } finally {
      store.saveState(); // Flush any pending throttle timer
      await store.flushSaveState(); // Wait for in-flight writes before restoring state
      store.setState(prev as never);
    }
  });

  test("valid dir: untrusted, default preset, name from dir; trust gate idempotent", () => {
    const realDir = mkdtempSync(join(tmpdir(), "rkh-ws-real-"));
    const workspace = ws.createWorkspace({ type: "folder", root: realDir });
    expect(workspace.type).toBe("folder");
    expect(workspace.trustedAt).toBeNull();
    // Folder workspaces ask before commands until the user picks another preset.
    expect(workspace.permissionPreset).toBe("confirm_each");
    expect(workspace.name).toBe(realDir.split(sep).filter(Boolean).pop() ?? "");
    expect(workspace.root).toBe(realDir);

    const trusted = ws.trustWorkspace(workspace.id);
    expect(trusted?.trustedAt).not.toBeNull();
    const again = ws.trustWorkspace(workspace.id);
    expect(again?.trustedAt).toBe(trusted?.trustedAt);
  });

  test("missing root dir -> status=missing (record preserved, aligned with Android BROKEN)", () => {
    const goneDir = mkdtempSync(join(tmpdir(), "rkh-ws-gone-"));
    const workspace = ws.createWorkspace({ type: "folder", root: goneDir });
    const { rmSync } = require("node:fs") as typeof import("node:fs");
    rmSync(goneDir, { recursive: true, force: true });
    expect(ws.workspaceStatus(ws.getWorkspace(workspace.id)!)).toBe("missing");
    expect(ws.getWorkspace(workspace.id)).not.toBeNull();
  });
});

describe("update and delete", () => {
  test("update: rename + preset; rejects invalid preset", () => {
    const workspace = ws.createWorkspace({ type: "managed", name: "Before Rename" });
    const updated = ws.updateWorkspace(workspace.id, { name: "After Rename", permissionPreset: "full_access" });
    expect(updated?.name).toBe("After Rename");
    expect(updated?.permissionPreset).toBe("full_access");
    expect(() => ws.updateWorkspace(workspace.id, { permissionPreset: "yolo" })).toThrow("preset");
  });

  // B6-1b: Rebinding folder workspace updates root and resets trust gate; managed root cannot be rebound.
  test("rebind: folder root change resets trust gate; managed rejects root change", () => {
    const dirA = mkdtempSync(join(tmpdir(), "rkh-ws-rebind-a-"));
    const folder = ws.createWorkspace({ type: "folder", root: dirA });
    ws.trustWorkspace(folder.id);
    expect(ws.getWorkspace(folder.id)?.trustedAt).not.toBeNull();

    const dirB = mkdtempSync(join(tmpdir(), "rkh-ws-rebind-b-"));
    const rebound = ws.updateWorkspace(folder.id, { root: dirB });
    expect(rebound?.root).toBe(dirB);
    expect(rebound?.trustedAt).toBeNull(); // Trust gate reset, requires re-confirmation

    // Untrusted workspace remains untrusted after rebind
    const dirC = mkdtempSync(join(tmpdir(), "rkh-ws-rebind-c-"));
    const rebound2 = ws.updateWorkspace(folder.id, { root: dirC });
    expect(rebound2?.root).toBe(dirC);
    expect(rebound2?.trustedAt).toBeNull();

    const managed = ws.createWorkspace({ type: "managed", name: "Not Rebindable" });
    expect(() => ws.updateWorkspace(managed.id, { root: dirA })).toThrow("folder");
  });

  test("delete managed: removes host dir and unbinds conversations (DB + working set)", () => {
    const workspace = ws.createWorkspace({ type: "managed", name: "To Delete" });
    const conv = makeConversation("conv-detach-1", workspace.id);
    conversations.persistConversation(conv);
    // Populate working set to verify active instance is unbound, not just DB row
    const held = conversations.getConversation(conv.id);
    expect(held?.workspaceId).toBe(workspace.id);

    expect(ws.deleteWorkspace(workspace.id)).toBe(true);
    expect(ws.getWorkspace(workspace.id)).toBeNull();
    expect(existsSync(join(workspacesDir, workspace.id))).toBe(false);
    // Active instance unbound
    expect(conversations.getConversation(conv.id)?.workspaceId).toBeNull();
    // DB row unbound
    const row = db.prepare("SELECT workspace_id, workspace_cwd FROM pc_conversation WHERE id = ?").get(conv.id) as { workspace_id: string | null; workspace_cwd: string | null };
    expect(row.workspace_id).toBeNull();
    expect(row.workspace_cwd).toBeNull();
  });

  test("delete folder: leaves user dir intact, removes host dir and record", () => {
    const realDir = mkdtempSync(join(tmpdir(), "rkh-ws-keep-"));
    writeFileSync(join(realDir, "keep.txt"), "data");
    const workspace = ws.createWorkspace({ type: "folder", root: realDir });
    expect(ws.deleteWorkspace(workspace.id)).toBe(true);
    expect(existsSync(join(realDir, "keep.txt"))).toBe(true);
    expect(existsSync(join(workspacesDir, workspace.id))).toBe(false);
  });

  test("delete non-existent workspace returns false", () => {
    expect(ws.deleteWorkspace("no-such-id")).toBe(false);
  });
});

describe("conversation workspace column migration", () => {
  test("workspace_id/workspace_cwd round-trip on conversation rows; legacy rows default to null", () => {
    const workspace = ws.createWorkspace({ type: "managed", name: "Col Migration" });
    const bound = makeConversation("conv-cols-1", workspace.id);
    conversations.persistConversation(bound);
    const metas = conversations.loadConversationMetasFromDb(db);
    const boundMeta = metas.find((m) => m.id === bound.id);
    expect(boundMeta?.workspaceId).toBe(workspace.id);
    expect(boundMeta?.workspaceCwd).toBe("sub");

    const plain = makeConversation("conv-cols-2", null);
    conversations.persistConversation(plain);
    const plainMeta = conversations.loadConversationMetasFromDb(db).find((m) => m.id === plain.id);
    expect(plainMeta?.workspaceId).toBeNull();
    expect(plainMeta?.workspaceCwd).toBeNull();
  });

  test("table creation/migration is idempotent without data loss", () => {
    const before = db.prepare("SELECT COUNT(*) AS n FROM pc_workspace").get() as { n: number };
    conversations.ensureConversationTables(db);
    // Re-trigger lazy init and explicit table creation to verify idempotency
    db.exec("CREATE TABLE IF NOT EXISTS pc_workspace (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL, root TEXT NOT NULL DEFAULT '', permission_preset TEXT NOT NULL, trusted_at INTEGER, create_at INTEGER NOT NULL, update_at INTEGER NOT NULL, last_access_at INTEGER NOT NULL)");
    const after = db.prepare("SELECT COUNT(*) AS n FROM pc_workspace").get() as { n: number };
    expect(after.n).toBe(before.n);
    expect(ws.listWorkspaces().length).toBeGreaterThan(0);
  });
});

describe("workspace <-> folder 1:1 invariant", () => {
  test("creating for same dir returns existing workspace with same id, name, and trust", () => {
    const dir = mkdtempSync(join(tmpdir(), "rkh-ws-dup-"));
    const first = ws.createWorkspace({ type: "folder", root: dir });
    ws.trustWorkspace(first.id);
    const before = ws.listWorkspaces().length;
    const again = ws.createWorkspace({ type: "folder", root: dir });
    expect(again.id).toBe(first.id);
    expect(again.name).toBe(first.name);
    expect(again.trustedAt).not.toBeNull(); // Existing workspace keeps trust state
    expect(ws.listWorkspaces().length).toBe(before);
  });

  test("path normalization: trailing slash and win32 case variants match same workspace", () => {
    const dir = mkdtempSync(join(tmpdir(), "rkh-ws-norm-"));
    const first = ws.createWorkspace({ type: "folder", root: dir });
    const withTrailing = ws.createWorkspace({ type: "folder", root: dir + sep });
    expect(withTrailing.id).toBe(first.id);
    if (process.platform === "win32") {
      const upper = ws.createWorkspace({ type: "folder", root: dir.toUpperCase() });
      expect(upper.id).toBe(first.id);
    }
  });

  test("rebind to dir bound by another workspace fails; own case variant keeps trust", () => {
    const dirA = mkdtempSync(join(tmpdir(), "rkh-ws-rb-a-"));
    const dirB = mkdtempSync(join(tmpdir(), "rkh-ws-rb-b-"));
    const a = ws.createWorkspace({ type: "folder", root: dirA });
    const b = ws.createWorkspace({ type: "folder", root: dirB });
    expect(() => ws.updateWorkspace(b.id, { root: dirA })).toThrow("already bound");
    // Rebinding to a free dir still works and resets trust gate
    const dirC = mkdtempSync(join(tmpdir(), "rkh-ws-rb-c-"));
    ws.trustWorkspace(b.id);
    const rebound = ws.updateWorkspace(b.id, { root: dirC });
    expect(rebound?.root).toBe(dirC);
    expect(rebound?.trustedAt).toBeNull();
    // Case variant of own dir: not a rebind, keeps trust and original path spelling
    ws.trustWorkspace(a.id);
    if (process.platform === "win32") {
      const updated = ws.updateWorkspace(a.id, { root: dirA.toUpperCase() });
      expect(updated?.trustedAt).not.toBeNull();
      expect(updated?.root).toBe(dirA); // Preserves original spelling
    }
    // Managed workspaces are unaffected: root is derived from id and always unique
    const m1 = ws.createWorkspace({ type: "managed", name: "inv-m1" });
    const m2 = ws.createWorkspace({ type: "managed", name: "inv-m2" });
    expect(m1.id).not.toBe(m2.id);
  });
});
