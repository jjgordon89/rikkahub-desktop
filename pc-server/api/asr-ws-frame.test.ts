// Batch 2 R5-6 regression: ASR WebSocket must silently drop non-JSON text frames — previously bare
// JSON.parse let malformed frames throw into the uncaughtException safety net (one error-center entry per frame).
// Assertion: after garbage frames, connection stays open and server still responds to API calls.
import { waitForServerReady } from "../test-utils/e2e-server";
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const serverEntry = join(import.meta.dir, "..", "server.ts");

describe("ASR WebSocket malformed frame protection", () => {
  test("silently drops non-JSON text frames while keeping connection and server alive", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rkh-ws-frame-"));
    const proc = Bun.spawn(["bun", serverEntry, "--port", "18260", "--no-open"], {
      env: { ...process.env, RIKKAHUB_PC_DATA_DIR: dataDir },
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const port = await waitForServerReady(proc);
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/asr/realtime`);
      await new Promise<void>((resolvePromise, reject) => {
        ws.onopen = () => resolvePromise();
        ws.onerror = () => reject(new Error("WebSocket connection failed"));
      });

      let closed = false;
      ws.onclose = () => {
        closed = true;
      };
      ws.send("{not-json!!!");
      ws.send("\u0000\uFFFD garbage");
      await new Promise((r) => setTimeout(r, 300));

      expect(closed).toBe(false);
      const res = await fetch(`http://127.0.0.1:${port}/api/settings`);
      expect(res.status).toBe(200);
      ws.close();
    } finally {
      proc.kill();
    }
  }, 30_000);
});
