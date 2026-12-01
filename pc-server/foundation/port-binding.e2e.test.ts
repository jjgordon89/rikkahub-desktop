// Issue #62 product regression lock: atomic loopback binding in a real server.ts subprocess.
// Binding only 127.0.0.1 lets a third-party ::1 listener hijack localhost traffic unnoticed;
// both endpoints must be served by us, ::1 conflict must advance the whole group and release 127.0.0.1.
import { waitForServerReady } from "../test-utils/e2e-server";
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { probeIpv6Loopback } from "./port-binding";

const serverEntry = join(import.meta.dir, "..", "server.ts");

function freePort(): number {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = probe.port;
  probe.stop(true);
  return port;
}

function spawnServer(args: string[]) {
  return Bun.spawn(["bun", serverEntry, ...args, "--no-open"], {
    env: { ...process.env, RIKKAHUB_PC_DATA_DIR: mkdtempSync(join(tmpdir(), "rkh-port-binding-e2e-")) },
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function statusCode(url: string): Promise<number> {
  try {
    return (await fetch(url)).status;
  } catch {
    return 0;
  }
}

describe.skipIf(!probeIpv6Loopback())("atomic loopback binding (real server)", () => {
  for (const hostArgs of [[], ["--host", "localhost"]]) {
    test(`${hostArgs.join(" ") || "default"}: both 127.0.0.1 and [::1] are served by us`, async () => {
      const proc = spawnServer(["--port", String(freePort()), ...hostArgs]);
      try {
        const port = await waitForServerReady(proc);
        expect(await statusCode(`http://127.0.0.1:${port}/api/startup/status`)).toBe(200);
        expect(await statusCode(`http://[::1]:${port}/api/startup/status`)).toBe(200);
      } finally {
        proc.kill();
      }
    }, 30_000);
  }

  test("#62: ::1:P occupied -> advances past P, both endpoints work on new port, 127.0.0.1:P released", async () => {
    const preferred = freePort();
    const squatter = Bun.listen({ hostname: "::1", port: preferred, socket: { data() {} } });
    const proc = spawnServer(["--port", String(preferred)]);
    try {
      const port = await waitForServerReady(proc);
      expect(port).not.toBe(preferred);
      expect(await statusCode(`http://127.0.0.1:${port}/api/startup/status`)).toBe(200);
      expect(await statusCode(`http://[::1]:${port}/api/startup/status`)).toBe(200);
      // Throws EADDRINUSE if rollback failed to release 127.0.0.1:P
      Bun.listen({ hostname: "127.0.0.1", port: preferred, socket: { data() {} } }).stop(true);
    } finally {
      proc.kill();
      squatter.stop(true);
    }
  }, 30_000);
});
