// workspace/security.test.ts — M4-1 security audit: real attack vectors across boundary, domain ops, and HTTP routes.
// Unit tests already cover ../, sibling drive dirs, NUL, quotas, and dangerous commands.
// This file adds two end-to-end attack vectors:
//   1) Real symlink/junction escape — realpath must catch links inside workspace pointing outside;
//   2) File panel HTTP route path traversal — %2e%2e variants decoded by URLSearchParams must be
//      rejected (400), and reveal must be blocked before spawning a child process.
import { beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.RIKKAHUB_PC_DATA_DIR = mkdtempSync(join(tmpdir(), "rkh-sec-test-"));

const conversations = await import("../conversations");
const ws = await import("./index");
const files = await import("./files");
const { assertInsideWorkspace, WorkspaceBoundaryError } = await import("./boundary");
const { handleWorkspaceRoutes } = await import("../api/handlers/workspaces");

conversations.openConversationsDb();

let workspace: Awaited<ReturnType<typeof ws.createWorkspace>>;
let outsideDir: string;

beforeAll(() => {
  workspace = ws.createWorkspace({ type: "managed", name: "sec" });
  outsideDir = mkdtempSync(join(tmpdir(), "rkh-sec-outside-"));
  writeFileSync(join(outsideDir, "secret.txt"), "TOPSECRET");
  mkdirSync(join(outsideDir, "sub"), { recursive: true });
  writeFileSync(join(workspace.root, "inside.txt"), "hello");
});

// -- Attack 1: symlink/junction escape --------------------------------
describe("symlink escape (realpath catches targets outside workspace)", () => {
  test("file symlink pointing outside workspace -> read/preview/delete all rejected", async () => {
    const linkPath = join(workspace.root, "link.txt");
    let created = true;
    // Windows file symlinks require Developer Mode or admin privileges; skip if unavailable (always runs on Linux).
    try {
      symlinkSync(join(outsideDir, "secret.txt"), linkPath, "file");
    } catch {
      created = false;
    }
    if (!created) return;

    expect(() => assertInsideWorkspace(linkPath, workspace.root)).toThrow(WorkspaceBoundaryError);
    await expect(files.previewWorkspaceFile(workspace, "link.txt")).rejects.toThrow();
    expect(() => files.deleteWorkspaceEntry(workspace, "link.txt")).toThrow();
  });

  test("directory junction pointing outside workspace -> list/write rejected", () => {
    const junctionPath = join(workspace.root, "linkdir");
    let created = true;
    // Junctions on Windows need no admin; on POSIX the type arg is ignored and creates a normal dir symlink.
    try {
      symlinkSync(outsideDir, junctionPath, "junction");
    } catch {
      created = false;
    }
    if (!created) return;

    expect(() => files.listWorkspaceDir(workspace, "linkdir")).toThrow(WorkspaceBoundaryError);
    // Traversal write: linkdir/evil.txt resolves outside via realpath -> rejected
    expect(() => assertInsideWorkspace(join(workspace.root, "linkdir", "evil.txt"), workspace.root)).toThrow(
      WorkspaceBoundaryError,
    );
  });
});

// -- Attack 2: file panel HTTP route path traversal -------------------
describe("file panel HTTP route path traversal", () => {
  function call(method: string, sub: string, opts: { query?: string; body?: unknown } = {}): Promise<Response | null> {
    const base = `http://127.0.0.1/api/workspaces/${workspace.id}/${sub}`;
    const url = new URL(opts.query ? `${base}?${opts.query}` : base);
    const path = `workspaces/${workspace.id}/${sub}`;
    const init: RequestInit = { method };
    if (opts.body !== undefined) {
      init.body = JSON.stringify(opts.body);
      init.headers = { "content-type": "application/json" };
    }
    return handleWorkspaceRoutes(new Request(url, init), url, path);
  }

  test("valid path succeeds (positive control): lists inside.txt and previews text", async () => {
    const list = await call("GET", "files");
    expect(list?.status).toBe(200);
    const listed = (await list!.json()) as { entries: Array<{ name: string }> };
    expect(listed.entries.some((e) => e.name === "inside.txt")).toBe(true);

    const preview = await call("GET", "files/content", { query: "path=inside.txt" });
    expect(preview?.status).toBe(200);
    const body = (await preview!.json()) as { preview: { kind: string; text?: string } };
    expect(body.preview.kind).toBe("text");
    expect(body.preview.text).toBe("hello");
  });

  test("raw ../ traversal on list -> 400", async () => {
    const res = await call("GET", "files", { query: "path=../../../../../../etc" });
    expect(res?.status).toBe(400);
  });

  test("URL-encoded %2e%2e traversal on preview -> 400 (decoded by URLSearchParams, blocked by boundary)", async () => {
    const res = await call("GET", "files/content", { query: "path=%2e%2e%2f%2e%2e%2f%2e%2e%2fetc%2fpasswd" });
    expect(res?.status).toBe(400);
  });

  test("DELETE targeting parent directory (..) -> 400 without deleting outside", async () => {
    const res = await call("DELETE", "files", { query: "path=.." });
    expect(res?.status).toBe(400);
  });

  test("reveal out-of-bounds path -> 400, blocked before spawn", async () => {
    const res = await call("POST", "files/reveal", { body: { path: "../../secret.txt" } });
    expect(res?.status).toBe(400);
  });

  test("rename with path separator / out-of-bounds new name -> 400", async () => {
    const res = await call("POST", "files/rename", { body: { path: "inside.txt", newName: "../escaped.txt" } });
    expect(res?.status).toBe(400);
  });
});
