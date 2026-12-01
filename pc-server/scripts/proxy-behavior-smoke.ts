// scripts/proxy-behavior-smoke.ts — Re-verify Bun fetch proxy behavior (run after Bun upgrades).
//   bun run scripts/proxy-behavior-smoke.ts   (from pc-server/)
//
// Three assertions covering net.ts interceptor foundations using local controllable targets
// (no external network or system proxy needed):
//
//   A. Whether env snapshot lock still holds (see net.ts:274):
//      Bun fetch snapshots *_PROXY env on the first network request. Send one request, then
//      point HTTPS_PROXY at a dead local port; subsequent direct requests should still reach origin.
//
//   B. Whether per-request interceptor routing respects mode:
//      Same process/fetch, toggling getProxyConfig(): direct bypasses proxy, manual routes through proxy.
//
//   C. Whether classifyProxyError regex still matches ECONNREFUSED from a dead local port.
import { installProxyFetchInterceptor, classifyProxyError } from "../foundation/net";
import type { ProxyConfig } from "../foundation/types";

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) console.log("  ok  " + name);
  else { failures++; console.error("FAIL  " + name + (detail !== undefined ? "  →  " + JSON.stringify(detail) : "")); }
}

// ── Local targets ───────────────────────────────────────────────────────────
// origin: returns 204. proxy: records requests and returns 200. deadProxy: binds then closes for ECONNREFUSED.
const seenByProxy: string[] = [];
const proxy = Bun.serve({
  port: 0,
  fetch(req) { seenByProxy.push(req.url); return new Response("via-proxy", { status: 200 }); },
});
const origin = Bun.serve({ port: 0, fetch: () => new Response(null, { status: 204 }) });
const deadHolder = Bun.serve({ port: 0, fetch: () => new Response("x") });
const deadPort = deadHolder.port;
deadHolder.stop(true);

const originUrl = `http://127.0.0.1:${origin.port}/target`;
const proxyUrl = `http://127.0.0.1:${proxy.port}`;
const deadUrl = `http://127.0.0.1:${deadPort}/`;

async function statusOf(url: string): Promise<number | "ERR"> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    return res.status;
  } catch {
    return "ERR";
  }
}

console.log(`[proxy-behavior] Bun ${Bun.version}  origin=:${origin.port} proxy=:${proxy.port} dead=:${deadPort}`);

// Default direct config: install interceptor without injecting a proxy.
const directCfg: ProxyConfig = { mode: "direct" } as ProxyConfig;
let cfg = directCfg;
installProxyFetchInterceptor(() => cfg);

// ── A. env snapshot lock ────────────────────────────────────────────────────
// Trigger initial request (snapshots env), then point env at dead proxy and check direct request.
await statusOf(originUrl);
process.env.HTTPS_PROXY = deadUrl;

seenByProxy.length = 0;
const afterStatus = await statusOf(originUrl);
const wentToDead = afterStatus === "ERR";
const reachedOrigin = afterStatus === 204;
check("A1 env snapshot lock holds: direct request still reaches origin after runtime env change", reachedOrigin && !wentToDead, { afterStatus });
check("A2 dead proxy is unreachable (control)", (await statusOf(deadUrl)) === "ERR");
console.log(`  ..  env snapshot lock: after setting HTTPS_PROXY=${deadUrl}, direct request ${reachedOrigin ? "still reached origin (lock holds)" : wentToDead ? "hit dead proxy (lock lifted!)" : "went elsewhere"}`);

// Clean up env so subsequent checks are unaffected.
delete process.env.HTTPS_PROXY;

// ── B. Per-request interceptor routing ──────────────────────────────────────
// net.ts hardcodes localhost/127.0.0.1/::1 as always direct, so use .invalid (RFC 2606)
// as the manual target: if routed via proxy it returns 200; if bypassed DNS fails.
const manualTarget = "http://proxy-probe.invalid/target";
seenByProxy.length = 0;
cfg = { mode: "manual", url: proxyUrl, bypassRules: "" } as ProxyConfig;
const manualStatus = await statusOf(manualTarget);
check("B1 manual mode: request routed via proxy (received .invalid and returned 200)", seenByProxy.length === 1 && manualStatus === 200, { manualStatus, seenByProxy: seenByProxy.length });

seenByProxy.length = 0;
cfg = directCfg;
const directStatus = await statusOf(originUrl);
check("B2 direct mode: request bypasses proxy and reaches origin", seenByProxy.length === 0 && directStatus === 204, { directStatus, seenByProxy: seenByProxy.length });

// ── C. Error classification regex ───────────────────────────────────────────
cfg = { mode: "manual", url: proxyUrl, bypassRules: "" } as ProxyConfig; // Friendly hint is only produced when proxy is configured
let classified: string | null = null;
let errShape: Record<string, unknown> = {};
try {
  await fetch(deadUrl);
} catch (err) {
  errShape = {
    ctor: err instanceof Error ? err.constructor.name : typeof err,
    code: (err as { code?: unknown }).code,
    msg: err instanceof Error ? err.message : String(err),
  };
  classified = classifyProxyError(err, cfg);
}
check("C1 fetching dead port throws expected code/message shape", typeof errShape.msg === "string" && errShape.msg.length > 0, errShape);
check("C2 classifyProxyError matches and returns friendly hint", typeof classified === "string" && classified.includes("代理连接失败"), { classified });
console.log(`  ..  error shape: ${JSON.stringify(errShape)}`);

// ── D. Global timeout:0 injection (disables Bun 300s idle socket timeout) ───
// Interceptor injects timeout:0 on globalThis.fetch so the app watchdog is the single timer.
cfg = directCfg;
// D1: normal request succeeds with timeout:0 injected.
const injectedStatus = await statusOf(originUrl);
check("D1 normal request reaches origin with timeout:0 injected", injectedStatus === 204, { injectedStatus });
// D2: explicit timeout:false from caller is preserved without error.
let explicitOk = false;
try {
  const r = await fetch(originUrl, { timeout: false } as RequestInit);
  explicitOk = r.status === 204;
} catch (err) {
  explicitOk = false;
}
check("D2 explicit timeout:false is respected", explicitOk);

proxy.stop(true);
origin.stop(true);
console.log(failures === 0 ? "\nPASS" : `\n${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
