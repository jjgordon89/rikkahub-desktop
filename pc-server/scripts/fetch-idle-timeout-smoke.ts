// scripts/fetch-idle-timeout-smoke.ts — Smoke script to test Bun fetch idle timeout vs timeout:0.
// Starts a local HTTP server (idleTimeout: 0) that delays response headers by delayMs,
// and runs bare fetch vs timeout:0 in parallel.
// Usage:
//   bun run scripts/fetch-idle-timeout-smoke.ts                 # 1s quick check
//   IDLE_PROBE_DELAY_MS=305000 bun run scripts/fetch-idle-timeout-smoke.ts   # 300s real check
export {}; // module marker for top-level await

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) console.log("  ok  " + name);
  else { failures++; console.error("FAIL  " + name + (detail !== undefined ? "  →  " + JSON.stringify(detail) : "")); }
}

const delayMs = Number(process.env.IDLE_PROBE_DELAY_MS ?? "1000");

const server = Bun.serve({
  port: 0,
  idleTimeout: 0, // disable server-side idle timeout
  async fetch() {
    await new Promise((r) => setTimeout(r, delayMs));
    return new Response("ok-after-delay", { status: 200 });
  },
});
const url = `http://127.0.0.1:${server.port}/slow`;

interface ProbeResult { label: string; ok: boolean; dt: number; err?: { name?: string; code?: string; message?: string } }
async function probe(label: string, init?: RequestInit & { timeout?: number | false }): Promise<ProbeResult> {
  const t0 = Date.now();
  try {
    const res = await fetch(url, init as RequestInit);
    const body = await res.text();
    const dt = Date.now() - t0;
    const ok = res.status === 200 && body === "ok-after-delay";
    return { label, ok, dt };
  } catch (err) {
    const dt = Date.now() - t0;
    const e = err as { name?: string; message?: string; code?: string };
    return { label, ok: false, dt, err: e };
  }
}

console.log(`[fetch-idle-timeout] Bun ${Bun.version}  delay=${delayMs}ms url=${url}`);
console.log(`Running control (bare fetch) + timeout:0 in parallel, waiting ${delayMs}ms...`);

// Run both probes in parallel against the same delayed server.
const [control, disabled] = await Promise.all([
  probe("control (bare fetch, no signal/timeout)"),
  probe("timeout:0", { timeout: 0 }),
]);

for (const r of [control, disabled]) {
  if (r.ok) check(`${r.label}: received response (${r.dt}ms)`, true);
  else {
    failures++;
    console.error(`  ✗ ${r.label}: killed (${r.dt}ms) name=${r.err?.name} code=${r.err?.code} msg=${r.err?.message}`);
  }
}

server.stop(true);

console.log("");
if (delayMs >= 300_000) {
  const killedAt = control.ok ? null : control.dt;
  console.log("=== Verdict (client socket idle timeout) ===");
  if (control.ok && disabled.ok) {
    console.log(`Both bare fetch and timeout:0 survived ${delayMs}ms -> default idle timeout > ${delayMs}ms or absent.`);
  } else if (!control.ok && disabled.ok) {
    console.log(`Bare fetch killed at ${killedAt}ms while timeout:0 survived ${delayMs}ms -> use timeout:0 on main fetch.`);
  } else if (!control.ok && !disabled.ok) {
    console.log(`Both killed (control ${control.dt}ms / timeout:0 ${disabled.dt}ms) -> timeout:0 did not disable it.`);
  } else {
    console.log(`Bare fetch survived but timeout:0 was killed — unexpected, needs manual review.`);
  }
} else {
  console.log("Tip: this was a short-delay check.");
  console.log("     For 300s check: IDLE_PROBE_DELAY_MS=305000 bun run scripts/fetch-idle-timeout-smoke.ts");
}

process.exit(failures === 0 ? 0 : 1);
