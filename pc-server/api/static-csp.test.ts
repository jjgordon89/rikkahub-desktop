// Batch 2 R7-1 regression: static server must emit defense-in-depth CSP on HTML responses. Tauri shell loads this server's
// http page; tauri.conf.json csp does not apply to remote URLs, so response headers are the only effective delivery point.
// Static assets (js/css) do not need and should not carry CSP (CSP applies to HTML; on assets it is dead weight).
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { rootDir } from "../foundation/paths";
import { routeStatic } from "./static";

const built = existsSync(join(rootDir, "web-ui", "build", "client", "index.html"));

describe.skipIf(!built)("routeStatic CSP headers", () => {
  const expectCsp = (res: Response) => {
    const csp = res.headers.get("Content-Security-Policy") ?? "";
    expect(csp).toContain("script-src 'self' 'unsafe-inline' https://esm.sh");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'self'");
    expect(csp).toContain("form-action 'self'");
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).not.toContain("https://evil.example");
  };

  test("root index.html includes CSP", async () => {
    const res = await routeStatic(new URL("http://127.0.0.1/"));
    expect(res.headers.get("Content-Type") ?? "").toContain("text/html");
    expectCsp(res);
  });

  test("SPA fallback (unknown route) includes CSP and is not cached", async () => {
    const res = await routeStatic(new URL("http://127.0.0.1/settings/general"));
    expect(res.headers.get("Content-Type") ?? "").toContain("text/html");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expectCsp(res);
  });

  test("non-HTML static assets do not include CSP", async () => {
    const res = await routeStatic(new URL("http://127.0.0.1/favicon.ico"));
    if (res.headers.get("Content-Type")?.includes("text/html")) return; // Falls back to HTML if asset is missing; outside this test assertion scope
    expect(res.headers.get("Content-Security-Policy")).toBeNull();
  });
});
