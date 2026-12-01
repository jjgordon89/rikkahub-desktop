// Batch 1 R4-1/R4-2 e2e regressions: backup restore must rebuild migration markers
// and roll back atomically on failure.
import { waitForServerReady } from "../test-utils/e2e-server";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";

const serverEntry = join(import.meta.dir, "..", "server.ts");

async function importJsonBackup(base: string, backup: unknown): Promise<Response> {
  const form = new FormData();
  form.append("file", new File([JSON.stringify(backup)], "backup.json", { type: "application/json" }));
  return fetch(`${base}/api/data/import`, { method: "POST", body: form });
}

/** Poll until async saveState flush satisfies assertion or times out. */
async function poll<T>(fn: () => T | null, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const v = fn();
      if (v !== null) return v;
    } catch { /* file not ready yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("poll timeout");
}

describe("backup restore migration markers (R4-1) & atomic rollback (R4-2)", () => {
  test("restoring settings-only backup populates all required appliedMigrations markers", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rkh-markers-e2e-"));
    const proc = Bun.spawn(["bun", serverEntry, "--port", "18251", "--no-open"], {
      env: { ...process.env, RIKKAHUB_PC_DATA_DIR: dataDir, RIKKAHUB_ANALYTICS: "0" },
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const port = await waitForServerReady(proc);
      const base = `http://127.0.0.1:${port}`;

      const res = await importJsonBackup(base, { state: { settings: { assistantId: "markers-check" } } });
      expect(res.status).toBe(200);

      // Regression assertion: all restore markers must be present.
      const markers = await poll(() => {
        const parsed = JSON.parse(readFileSync(join(dataDir, "state.json"), "utf8")) as { settings?: { assistantId?: string }; appliedMigrations?: string[] };
        if (parsed.settings?.assistantId !== "markers-check") return null; // not flushed yet
        return Array.isArray(parsed.appliedMigrations) ? parsed.appliedMigrations : null;
      });
      expect(markers).toContain("conversations-sqlite-1.2.6");
      expect(markers).toContain("memory-file-split-1.3.2");
      expect(markers).toContain("file-dedup-2.0");
      expect(markers).toContain("provider-reorder-1.1.1");
    } finally {
      proc.kill();
    }
  }, 40_000);

  test("mid-restore failure rolls back settings and conversations atomically", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rkh-rollback-e2e-"));
    const proc = Bun.spawn(["bun", serverEntry, "--port", "18252", "--no-open"], {
      env: { ...process.env, RIKKAHUB_PC_DATA_DIR: dataDir, RIKKAHUB_ANALYTICS: "0" },
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const port = await waitForServerReady(proc);
      const base = `http://127.0.0.1:${port}`;

      // 1) Restore a valid backup to establish baseline
      const okRes = await importJsonBackup(base, {
        state: {
          settings: { assistantId: "before-rollback" },
          conversations: [{ id: "conv-keep", assistantId: "a", title: "Keep Me", messages: [], createAt: 1, updateAt: 1 }],
        },
      });
      expect(okRes.status).toBe(200);

      // 2) Restore a poisoned backup (object id triggers SQLite bind error)
      const poisonRes = await importJsonBackup(base, {
        state: {
          settings: { assistantId: "poison" },
          conversations: [{ id: { evil: true }, title: "Poison Chat", messages: [] }],
        },
      });
      expect(poisonRes.status).toBeGreaterThanOrEqual(400);

      // 3) Settings must remain at pre-import baseline
      const settings = (await (await fetch(`${base}/api/settings`)).json()) as { assistantId?: string };
      expect(settings.assistantId).toBe("before-rollback");

      // 4) Flushed state.json must not retain poison settings or staged conversations
      await poll(() => {
        const parsed = JSON.parse(readFileSync(join(dataDir, "state.json"), "utf8")) as { settings?: { assistantId?: string }; conversations?: unknown };
        if (parsed.settings?.assistantId !== "before-rollback") return null;
        if (parsed.conversations !== undefined) return null; // staged field must be cleared
        return true;
      });

      // 5) Live DB untouched by poisoned backup
      proc.kill();
      await proc.exited;
      const db = new Database(join(dataDir, "rikka_hub.db"), { readonly: true });
      try {
        const keep = db.query("SELECT COUNT(*) AS n FROM pc_conversation WHERE id = 'conv-keep'").get() as { n: number };
        expect(keep.n).toBe(1);
        const poisoned = db.query("SELECT COUNT(*) AS n FROM pc_conversation WHERE title = 'Poison Chat'").get() as { n: number };
        expect(poisoned.n).toBe(0);
      } finally {
        db.close();
      }
    } finally {
      proc.kill();
    }
  }, 40_000);
});
