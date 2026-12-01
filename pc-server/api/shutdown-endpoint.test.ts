// 8-2/1-1 regression test: end-to-end contract for graceful shutdown — POST /api/app/shutdown must
// return 200 after flushing all state, then exit with code 0. The Tauri shell relies on this contract
// so killing after 200 is lossless on Windows.
import { waitForServerReady } from "../test-utils/e2e-server";
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const serverEntry = join(import.meta.dir, "..", "server.ts");

describe("POST /api/app/shutdown (graceful shutdown endpoint)", () => {
  test("returns 200 and process exits cleanly with code 0", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rkh-shutdown-e2e-"));
    const proc = Bun.spawn(["bun", serverEntry, "--port", "18230", "--no-open"], {
      env: { ...process.env, RIKKAHUB_PC_DATA_DIR: dataDir },
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const port = await waitForServerReady(proc);
      const res = await fetch(`http://127.0.0.1:${port}/api/app/shutdown`, { method: "POST" });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { ok: boolean }).ok).toBe(true);

      // 200 contract: flush complete, process exits shortly after (100ms delay in endpoint)
      const exitCode = await Promise.race([
        proc.exited,
        new Promise<number>((_, reject) => setTimeout(() => reject(new Error("Process did not exit within 5s")), 5000)),
      ]);
      expect(exitCode).toBe(0);
    } finally {
      proc.kill();
    }
  }, 30_000);

  // Regression lock for raw HTTP framing: Tauri shell sends a hand-crafted HTTP request over
  // std::net::TcpStream with CRLF line endings (bare LF is rejected by Bun with 505).
  // Sends the exact byte stream of request_sidecar_shutdown to lock the shell <-> Bun contract.
  test("Tauri shell raw CRLF request (byte-level contract): 200 and clean exit", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rkh-shutdown-e2e4-"));
    const proc = Bun.spawn(["bun", serverEntry, "--port", "18260", "--no-open"], {
      env: { ...process.env, RIKKAHUB_PC_DATA_DIR: dataDir },
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const port = await waitForServerReady(proc);
      // Byte-identical to the format! string in web-ui/src-tauri/src/lib.rs request_sidecar_shutdown.
      const rawRequest = `POST /api/app/shutdown HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`;
      const firstLine = await new Promise<string>((resolve, reject) => {
        const socket = connect(port, "127.0.0.1", () => socket.write(rawRequest));
        let data = "";
        socket.on("data", (chunk) => {
          data += chunk.toString();
        });
        socket.on("close", () => resolve(data.split("\r\n")[0] ?? ""));
        socket.on("error", reject);
        setTimeout(() => {
          socket.destroy();
          reject(new Error("No response to shell request within 3s (rejected by parser?)"));
        }, 3000);
      });
      expect(firstLine).toBe("HTTP/1.1 200 OK"); // Matches shell-side starts_with("HTTP/1.1 200") check
      const exitCode = await Promise.race([
        proc.exited,
        new Promise<number>((_, reject) => setTimeout(() => reject(new Error("Process did not exit within 5s")), 5000)),
      ]);
      expect(exitCode).toBe(0);
    } finally {
      proc.kill();
    }
  }, 30_000);

  // Batch 2 R5-1: a local reverse proxy (nginx/caddy) makes remote requests arrive from 127.0.0.1.
  // Any request with proxy forwarding headers is not from the Tauri shell -> must return 403 without exiting.
  test("rejects requests with proxy forwarding headers without shutting down", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rkh-shutdown-e2e3-"));
    const proc = Bun.spawn(["bun", serverEntry, "--port", "18250", "--no-open"], {
      env: { ...process.env, RIKKAHUB_PC_DATA_DIR: dataDir },
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const port = await waitForServerReady(proc);
      const proxyHeaderVariants: Record<string, string>[] = [
        { "X-Forwarded-For": "203.0.113.7" },
        { "X-Real-IP": "203.0.113.7" },
        { Forwarded: "for=203.0.113.7" },
      ];
      for (const headers of proxyHeaderVariants) {
        const res = await fetch(`http://127.0.0.1:${port}/api/app/shutdown`, {
          method: "POST",
          headers,
        });
        expect(res.status).toBe(403);
      }
      // Server is still alive; direct local request without forwarding headers shuts it down
      const alive = await fetch(`http://127.0.0.1:${port}/api/app/shutdown`, { method: "POST" });
      expect(alive.status).toBe(200);
    } finally {
      proc.kill();
    }
  }, 30_000);

  test("GET does not trigger shutdown (POST only)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rkh-shutdown-e2e2-"));
    const proc = Bun.spawn(["bun", serverEntry, "--port", "18240", "--no-open"], {
      env: { ...process.env, RIKKAHUB_PC_DATA_DIR: dataDir },
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const port = await waitForServerReady(proc);
      const res = await fetch(`http://127.0.0.1:${port}/api/app/shutdown`, { method: "GET" });
      expect(res.status).not.toBe(200);
      // Server is still alive
      const alive = await fetch(`http://127.0.0.1:${port}/api/app/shutdown`, { method: "POST" });
      expect(alive.status).toBe(200);
    } finally {
      proc.kill();
    }
  }, 30_000);
});
