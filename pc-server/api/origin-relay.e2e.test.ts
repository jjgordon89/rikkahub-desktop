// api/origin-relay.e2e.test.ts — Full origin-relay e2e test with real server.ts subprocess (phase 1 lock):
// Pre-seeded record + --ui-shell -> 3 startup markers in order -> old origin serves relay page -> POST data ->
// land with ticket & receive injected payload -> record updated to new origin -> replay rejected -> temp listener closed.
// All ports are OS-assigned, never touching the real default port. Response-body injection assertion runs only
// when static root exists (CI pc-server tests don't prebuild web-ui; landing/recording/one-time logic doesn't need it).
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { RELAY_POST_PATH, RELAY_QUERY_KEY, serializeUiOriginRecord } from "../foundation/origin-relay";
import { readUiOriginRecord } from "./origin-relay";
import { resolveStaticRoot } from "./static";
import { cleanupTempDir } from "../test-utils/e2e-server";

const serverEntry = join(import.meta.dir, "..", "server.ts");

function freePort(): number {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = probe.port;
  probe.stop(true);
  return port;
}

function spawnServer(args: string[], dataDir: string) {
  return Bun.spawn(["bun", serverEntry, ...args, "--no-open"], {
    env: { ...process.env, RIKKAHUB_PC_DATA_DIR: dataDir },
    stdout: "pipe",
    stderr: "pipe",
  });
}

interface StartupMarkers {
  uiOrigin: string;
  uiEntry: string;
  port: number;
  acc: string;
}

/** Collect 3 startup markers (UI_ORIGIN / UI_ENTRY / PORT, order guaranteed by server). */
async function waitStartupMarkers(proc: ReturnType<typeof Bun.spawn>, timeoutMs = 20_000): Promise<StartupMarkers> {
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let acc = "";
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { done, value } = await reader.read();
    if (done) break;
    acc += decoder.decode(value, { stream: true });
    if (/RIKKAHUB_PORT:\d+/.test(acc)) break;
  }
  reader.releaseLock();
  const port = Number(/RIKKAHUB_PORT:(\d+)/.exec(acc)?.[1]);
  const uiOrigin = /RIKKAHUB_UI_ORIGIN:(\S+)/.exec(acc)?.[1] ?? "";
  const uiEntry = /RIKKAHUB_UI_ENTRY:(\S+)/.exec(acc)?.[1] ?? "";
  if (!port || !uiOrigin || !uiEntry) throw new Error(`Incomplete startup markers, output:\n${acc.slice(0, 2000)}`);
  // Order contract: both UI_* lines precede PORT
  expect(acc.indexOf("RIKKAHUB_UI_ORIGIN:")).toBeLessThan(acc.indexOf("RIKKAHUB_PORT:"));
  expect(acc.indexOf("RIKKAHUB_UI_ENTRY:")).toBeLessThan(acc.indexOf("RIKKAHUB_PORT:"));
  return { uiOrigin, uiEntry, port, acc };
}

async function probeClosed(url: string): Promise<"alive" | "closed"> {
  return fetch(url, { headers: { "sec-fetch-dest": "document" } }).then(() => "alive" as const, () => "closed" as const);
}

function presetRecord(dataDir: string, origin: string): void {
  writeFileSync(join(dataDir, "ui-origin.json"), serializeUiOriginRecord(origin, Date.now()), "utf8");
}

describe("UI origin relay (real server)", () => {
  test("main flow: marker order -> relay page -> POST -> ticket landing injection -> record -> one-time -> shutdown", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rkh-relay-e2e-"));
    const Q = freePort();
    const P = freePort();
    presetRecord(dataDir, `http://localhost:${Q}`);
    const proc = spawnServer(["--port", String(P), "--ui-shell"], dataDir);
    try {
      const markers = await waitStartupMarkers(proc);
      expect(markers.uiOrigin).toBe(`http://localhost:${P}`);
      expect(markers.uiEntry).toBe(`http://localhost:${Q}/`);
      expect(markers.acc).toContain("[startup] UI origin relay armed");

      // Relay page on old origin (splash screen with embedded nonce)
      const page = await fetch(`http://localhost:${Q}/`, { headers: { "sec-fetch-dest": "document" } });
      expect(page.status).toBe(200);
      const html = await page.text();
      expect(html).toContain("window.__RIKKAHUB_RELAY__=1");
      const nonce = /,n="([^"]+)"/.exec(html)?.[1];
      expect(nonce).toBeTruthy();

      // POST: valid Origin + nonce -> 204
      const post = await fetch(`http://localhost:${Q}${RELAY_POST_PATH}`, {
        method: "POST",
        headers: { origin: `http://localhost:${Q}`, "content-type": "application/json" },
        body: JSON.stringify({ n: nonce, entries: { "rikkahub.container-tabs.v2": "e2e-tabs-state" } }),
      });
      expect(post.status).toBe(204);

      // Landing with ticket: one-time injection (skip body assertion if web-ui not built in CI)
      const hasStaticRoot = resolveStaticRoot() !== null;
      const landing = await fetch(`http://localhost:${P}/?${RELAY_QUERY_KEY}=${encodeURIComponent(nonce!)}`, {
        headers: { "sec-fetch-dest": "document" },
      });
      expect(landing.status).toBe(200);
      const body = await landing.text();
      if (hasStaticRoot) {
        expect(body).toContain('id="rikkahub-relay"');
        expect(body).toContain("e2e-tabs-state");
      }
      expect(readUiOriginRecord(join(dataDir, "ui-origin.json"))).toBe(`http://localhost:${P}`);

      // Ticket replay: one-time payload, no longer injected
      const replay = await fetch(`http://localhost:${P}/?${RELAY_QUERY_KEY}=${encodeURIComponent(nonce!)}`, {
        headers: { "sec-fetch-dest": "document" },
      });
      expect((await replay.text()).includes("e2e-tabs-state")).toBe(false);

      // Old origin temp listener closes 1s after landing
      await Bun.sleep(1400);
      expect(await probeClosed(`http://localhost:${Q}/`)).toBe("closed");
    } finally {
      proc.kill();
      cleanupTempDir(dataDir);
    }
  }, 40_000);

  test("without --ui-shell -> no temp listener, ENTRY is final origin root", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rkh-relay-e2e-"));
    const Q = freePort();
    const P = freePort();
    presetRecord(dataDir, `http://localhost:${Q}`);
    const proc = spawnServer(["--port", String(P)], dataDir);
    try {
      const markers = await waitStartupMarkers(proc);
      expect(markers.uiOrigin).toBe(`http://localhost:${P}`);
      expect(markers.uiEntry).toBe(`http://localhost:${P}/`);
      expect(await probeClosed(`http://localhost:${Q}/`)).toBe("closed");
    } finally {
      proc.kill();
      cleanupTempDir(dataDir);
    }
  }, 40_000);

  test("old port already occupied -> relay skipped, ENTRY = final origin, server healthy", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rkh-relay-e2e-"));
    const Q = freePort();
    const P = freePort();
    presetRecord(dataDir, `http://localhost:${Q}`);
    const squatter = Bun.listen({ hostname: "127.0.0.1", port: Q, socket: { data() {} } });
    const proc = spawnServer(["--port", String(P), "--ui-shell"], dataDir);
    // "origin relay skipped" logs to console.warn (stderr); collect in background for assertion
    let stderrAcc = "";
    void (async () => {
      const reader = (proc.stderr as ReadableStream<Uint8Array>).getReader();
      const decoder = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        stderrAcc += decoder.decode(value, { stream: true });
      }
    })().catch(() => {
      // proc.kill() truncating the stream is normal teardown.
    });
    try {
      const markers = await waitStartupMarkers(proc);
      expect(markers.uiEntry).toBe(`http://localhost:${P}/`);
      await Bun.sleep(150);
      expect(stderrAcc).toContain("origin relay skipped");
      // Main server works normally
      const status = await fetch(`http://localhost:${P}/api/startup/status`);
      expect(status.status).toBe(200);
      // Record unchanged (did not land): still old value, will retry relay on next startup
      expect(readUiOriginRecord(join(dataDir, "ui-origin.json"))).toBe(`http://localhost:${Q}`);
    } finally {
      proc.kill();
      squatter.stop(true);
      cleanupTempDir(dataDir);
    }
  }, 40_000);
});
