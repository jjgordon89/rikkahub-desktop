// test-utils/e2e-server.ts — Shared helper for subprocess e2e tests: wait for server readiness.
// After R1-1, the port marker is printed before readiness (port binds first, bootstrap state load/migration
// runs asynchronously while /api returns 503). The real frontend polls /api/startup/status; e2e tests must
// also wait for ready before sending requests. Previously 5 e2e files duplicated a port-only waitForPortLine,
// hitting the "port open != ready" race exposed by R1-7 system proxy warmup;
// unified here (wait for port + poll readiness gate).

import { rmSync } from "node:fs";

export async function waitForServerReady(proc: ReturnType<typeof Bun.spawn>, timeoutMs = 20_000): Promise<number> {
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let acc = "";
  const deadline = Date.now() + timeoutMs;
  let port = 0;
  while (Date.now() < deadline) {
    const { done, value } = await reader.read();
    if (done) break;
    acc += decoder.decode(value, { stream: true });
    const m = acc.match(/RIKKAHUB_PORT:(\d+)/);
    if (m) {
      port = Number(m[1]);
      break;
    }
  }
  reader.releaseLock();
  if (!port) throw new Error(`Server did not print port marker, output:\n${acc.slice(0, 2000)}`);
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/startup/status`);
      const status = (await res.json()) as { ready?: boolean; failed?: boolean; error?: string };
      if (status.failed) throw new Error(`Server bootstrap failed: ${String(status.error ?? "")}`);
      if (status.ready) return port;
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("Server bootstrap failed")) throw err;
      // fetch may be refused right after port bind; keep polling
    }
    await Bun.sleep(25);
  }
  throw new Error("Server timed out waiting for readiness (startup/status.ready never became true)");
}

/** On Windows, a freshly killed subprocess may hold handles on the data dir for a few hundred ms, causing rmSync EBUSY —
 *  retry briefly; if it still fails, leave it for OS temp cleanup (all assertions have already finished). */
export function cleanupTempDir(dir: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      if (attempt >= 5) return;
      Bun.sleepSync(150);
    }
  }
}
