// Audit 5-1 + 5-6 e2e regression: backup restore must never overwrite existing local attachment
// bytes, and must save a pre-import state.json snapshot.
import { waitForServerReady } from "../test-utils/e2e-server";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const serverEntry = join(import.meta.dir, "..", "server.ts");

describe("backup restore preserves existing attachments (5-1) + pre-import snapshot (5-6)", () => {
  test("importing legacy JSON backup with colliding file id preserves local bytes and writes snapshot", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rkh-import-e2e-"));
    const proc = Bun.spawn(["bun", serverEntry, "--port", "18250", "--no-open"], {
      env: { ...process.env, RIKKAHUB_PC_DATA_DIR: dataDir, RIKKAHUB_ANALYTICS: "0" },
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const port = await waitForServerReady(proc);
      const base = `http://127.0.0.1:${port}`;

      // 1) Upload local attachment -> assigned id=1 at files/1.png
      const uploadForm = new FormData();
      uploadForm.append("files", new File([new TextEncoder().encode("OLD-LOCAL-BYTES")], "photo.png", { type: "image/png" }));
      const uploadRes = await fetch(`${base}/api/files/upload`, { method: "POST", body: uploadForm });
      expect(uploadRes.status).toBe(200);
      const uploaded = (await uploadRes.json()) as { files: Array<{ id: number }> };
      expect(uploaded.files[0]!.id).toBe(1);
      const localFilePath = join(dataDir, "files", "1.png");
      expect(readFileSync(localFilePath, "utf8")).toBe("OLD-LOCAL-BYTES");

      // 2) Import legacy JSON backup from another machine also containing id=1
      const backup = {
        state: {
          settings: { assistantId: "a-import" },
          files: [{ id: 1, path: "C:/elsewhere/1.png", fileName: "other.png", mime: "image/png", size: 15 }],
          nextFileId: 2,
        },
        files: [{ id: 1, originalName: "other.png", data: Buffer.from("NEW-BACKUP-BYTES").toString("base64") }],
      };
      const importForm = new FormData();
      importForm.append("file", new File([JSON.stringify(backup)], "backup.json", { type: "application/json" }));
      const importRes = await fetch(`${base}/api/data/import`, { method: "POST", body: importForm });
      expect(importRes.status).toBe(200);

      // 3) Local files/1.png bytes must remain untouched
      expect(readFileSync(localFilePath, "utf8")).toBe("OLD-LOCAL-BYTES");

      // 4) Backup file content is served via new path from imported ledger
      const contentRes = await fetch(`${base}/api/files/1/content`);
      expect(contentRes.status).toBe(200);
      expect(await contentRes.text()).toBe("NEW-BACKUP-BYTES");

      // 5) 5-6: Pre-import state.json snapshot exists with pre-import settings
      const bakPath = join(dataDir, "state.json.pre-import.bak");
      expect(existsSync(bakPath)).toBe(true);
      const bak = JSON.parse(readFileSync(bakPath, "utf8")) as { settings?: { assistantId?: string } };
      expect(bak.settings?.assistantId).not.toBe("a-import");
    } finally {
      proc.kill();
    }
  }, 40_000);
});
