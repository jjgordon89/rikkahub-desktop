// foundation/port-binding.test.ts — Issue #62 loopback group-binding tests and shell (lib.rs) contract.
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  CONTAINER_PORT,
  DESKTOP_DEFAULT_PORT,
  UI_HOST,
  bindFirstUsable,
  defaultPreferredPort,
  isLoopbackHostname,
  isPortUnusableError,
  planBindAttempts,
  probeIpv6Loopback,
  resolveListenHostnames,
  stopListeners,
  uiOrigin,
  type BindAttempt,
  type BindFailure,
  type StoppableListener,
} from "./port-binding";

const GROUP = ["127.0.0.1", "::1"] as const;

describe("default port constants", () => {
  test("container=8080, desktop default is in safe port range", () => {
    expect(CONTAINER_PORT).toBe(8080);
    expect(defaultPreferredPort(true)).toBe(CONTAINER_PORT);
    expect(defaultPreferredPort(false)).toBe(DESKTOP_DEFAULT_PORT);
    // Machine-checkable range bounds (see constant comments for IANA checks)
    expect(DESKTOP_DEFAULT_PORT).toBeGreaterThan(10080); // max Chromium kRestrictedPorts
    expect(DESKTOP_DEFAULT_PORT).toBeLessThan(32768); // Linux ephemeral port lower bound
  });
});

describe("isLoopbackHostname", () => {
  test("three loopback forms (brackets and case)", () => {
    for (const host of ["localhost", "LocalHost", "127.0.0.1", "::1", "[::1]", " localhost "]) {
      expect(isLoopbackHostname(host)).toBe(true);
    }
  });
  test("wildcard, LAN, and loopback-like names are excluded", () => {
    for (const host of ["0.0.0.0", "::", "192.168.1.5", "127.0.0.2", "localhost.example.com", "tauri.localhost", ""]) {
      expect(isLoopbackHostname(host)).toBe(false);
    }
  });
});

describe("resolveListenHostnames", () => {
  test("loopback intent: IPv6 available -> full group; otherwise IPv4 only", () => {
    for (const host of ["127.0.0.1", "localhost", "::1"]) {
      expect(resolveListenHostnames(host, () => true)).toEqual([...GROUP]);
      expect(resolveListenHostnames(host, () => false)).toEqual(["127.0.0.1"]);
    }
  });
  test("non-loopback uses single address without IPv6 probe", () => {
    let probed = 0;
    const probe = () => {
      probed += 1;
      return true;
    };
    for (const host of ["0.0.0.0", "::", "192.168.1.5"]) {
      expect(resolveListenHostnames(host, probe)).toEqual([host]);
    }
    expect(probed).toBe(0);
  });
});

describe("planBindAttempts", () => {
  test("desktop: walk groups -> 3 OS-assigned group retries -> primary-only fallback", () => {
    const attempts = planBindAttempts({ preferredPort: 8080, walk: 20, osAssignedFallback: true, hostnames: GROUP });
    expect(attempts.slice(0, 20).map((a) => a.port)).toEqual(Array.from({ length: 20 }, (_, i) => 8080 + i));
    expect(attempts.slice(0, 23).every((a) => a.hostnames === GROUP)).toBe(true);
    expect(attempts.slice(20).map((a) => a.port)).toEqual([0, 0, 0, 0]);
    expect(attempts.at(-1)!.hostnames).toEqual(["127.0.0.1"]);
  });
  test("single-address group: OS-assigned port tries once", () => {
    const attempts = planBindAttempts({ preferredPort: 8080, walk: 2, osAssignedFallback: true, hostnames: ["127.0.0.1"] });
    expect(attempts).toEqual([
      { port: 8080, hostnames: ["127.0.0.1"] },
      { port: 8081, hostnames: ["127.0.0.1"] },
      { port: 0, hostnames: ["127.0.0.1"] },
    ]);
  });
  test("container: single port, no fallback", () => {
    expect(planBindAttempts({ preferredPort: 8080, walk: 1, osAssignedFallback: false, hostnames: ["0.0.0.0"] }))
      .toEqual([{ port: 8080, hostnames: ["0.0.0.0"] }]);
  });
  test("port walk clamps at 65535", () => {
    const attempts = planBindAttempts({ preferredPort: 65533, walk: 20, osAssignedFallback: false, hostnames: GROUP });
    expect(attempts.map((a) => a.port)).toEqual([65533, 65534, 65535]);
  });
});

describe("isPortUnusableError", () => {
  test("real Bun port conflict error shape", () => {
    const holder = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    let caught: unknown;
    try {
      Bun.serve({ hostname: "127.0.0.1", port: holder.port, fetch: () => new Response("") }).stop(true);
    } catch (err) {
      caught = err;
    } finally {
      holder.stop(true);
    }
    expect(caught).toBeDefined();
    expect(isPortUnusableError(caught)).toBe(true);
  });
  test("EACCES / Windows 10013 / message patterns", () => {
    expect(isPortUnusableError(Object.assign(new Error("listen failed"), { code: "EACCES" }))).toBe(true);
    expect(isPortUnusableError(new Error("An attempt was made to access a socket in a way forbidden by its access permissions (10013)"))).toBe(true);
    expect(isPortUnusableError(new Error("address already in use"))).toBe(true);
  });
  test("config errors do not walk", () => {
    expect(isPortUnusableError(new Error("Invalid TLS certificate"))).toBe(false);
    expect(isPortUnusableError(Object.assign(new Error("bad option"), { code: "ERR_INVALID_ARG_TYPE" }))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// bindFirstUsable orchestration with fake listeners
// ---------------------------------------------------------------------------

const inUse = () => Object.assign(new Error("Failed to start server. Is port X in use?"), { code: "EADDRINUSE" });

interface FakeListener extends StoppableListener {
  hostname: string;
  stopped: boolean;
}

function fakeNetwork(opts: { busy?: Array<[string, number]>; fatalAt?: [string, number]; osPorts?: number[] }) {
  const busy = new Set((opts.busy ?? []).map(([h, p]) => `${h}|${p}`));
  const osPorts = [...(opts.osPorts ?? [])];
  const calls: Array<[string, number]> = [];
  const created: FakeListener[] = [];
  const listen = (hostname: string, port: number): FakeListener => {
    calls.push([hostname, port]);
    if (opts.fatalAt && opts.fatalAt[0] === hostname && opts.fatalAt[1] === port) throw new Error("Invalid TLS certificate");
    const concrete = port === 0 ? osPorts.shift() ?? 0 : port;
    if (busy.has(`${hostname}|${concrete}`)) throw inUse();
    const listener: FakeListener = {
      hostname,
      port: concrete,
      stopped: false,
      stop() {
        listener.stopped = true;
      },
    };
    created.push(listener);
    return listener;
  };
  return { listen, calls, created };
}

describe("bindFirstUsable", () => {
  test("binds preferred port for full group", () => {
    const net = fakeNetwork({});
    const result = bindFirstUsable(planBindAttempts({ preferredPort: 8080, walk: 20, osAssignedFallback: true, hostnames: GROUP }), net.listen);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.port).toBe(8080);
    expect(result.listeners.map((l) => l.hostname)).toEqual([...GROUP]);
    expect(net.created.every((l) => !l.stopped)).toBe(true);
  });

  test("#62: ::1 busy -> rollback 127.0.0.1 and walk full group", () => {
    const net = fakeNetwork({ busy: [["::1", 8080]] });
    const unusable: Array<[BindFailure, BindAttempt | undefined]> = [];
    const result = bindFirstUsable(
      planBindAttempts({ preferredPort: 8080, walk: 20, osAssignedFallback: true, hostnames: GROUP }),
      net.listen,
      (failure, next) => unusable.push([failure, next]),
    );
    expect(result.ok && result.port).toBe(8081);
    const rolledBack = net.created.find((l) => l.hostname === "127.0.0.1" && l.port === 8080)!;
    expect(rolledBack.stopped).toBe(true);
    expect(unusable).toHaveLength(1);
    expect(unusable[0]![0]).toMatchObject({ hostname: "::1", port: 8080 });
    expect(unusable[0]![1]?.port).toBe(8081);
  });

  test("127.0.0.1 busy -> skip remaining group addresses and walk", () => {
    const net = fakeNetwork({ busy: [["127.0.0.1", 8080]] });
    const result = bindFirstUsable(planBindAttempts({ preferredPort: 8080, walk: 20, osAssignedFallback: true, hostnames: GROUP }), net.listen);
    expect(result.ok && result.port).toBe(8081);
    expect(net.calls.filter(([, p]) => p === 8080)).toEqual([["127.0.0.1", 8080]]);
  });

  test("OS-assigned port: passes primary port to group peers and retries on pair failure", () => {
    const net = fakeNetwork({ busy: [["127.0.0.1", 9000], ["::1", 50001]], osPorts: [50001, 50002] });
    const result = bindFirstUsable(planBindAttempts({ preferredPort: 9000, walk: 1, osAssignedFallback: true, hostnames: GROUP }), net.listen);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.port).toBe(50002);
    expect(result.listeners.map((l) => l.port)).toEqual([50002, 50002]);
    expect(net.calls).toEqual([["127.0.0.1", 9000], ["127.0.0.1", 0], ["::1", 50001], ["127.0.0.1", 0], ["::1", 50002]]);
    expect(net.created.find((l) => l.port === 50001)!.stopped).toBe(true);
  });

  test("OS-assigned group always fails pairing -> falls back to primary only", () => {
    const net = fakeNetwork({ busy: [["127.0.0.1", 9000], ["::1", 1], ["::1", 2], ["::1", 3]], osPorts: [1, 2, 3, 4] });
    const result = bindFirstUsable(planBindAttempts({ preferredPort: 9000, walk: 1, osAssignedFallback: true, hostnames: GROUP }), net.listen);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.port).toBe(4);
    expect(result.attempt.hostnames).toEqual(["127.0.0.1"]);
    expect(result.listeners).toHaveLength(1);
  });

  test("non-port error -> fatal, rolls back without walking", () => {
    const net = fakeNetwork({ fatalAt: ["::1", 8080] });
    const result = bindFirstUsable(planBindAttempts({ preferredPort: 8080, walk: 20, osAssignedFallback: true, hostnames: GROUP }), net.listen);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe("fatal");
    expect(result.failure).toMatchObject({ hostname: "::1", port: 8080 });
    expect(net.calls).toEqual([["127.0.0.1", 8080], ["::1", 8080]]);
    expect(net.created[0]!.stopped).toBe(true);
  });

  test("container single port busy -> exhausted with empty next", () => {
    const net = fakeNetwork({ busy: [["0.0.0.0", 8080]] });
    const nexts: Array<BindAttempt | undefined> = [];
    const result = bindFirstUsable(
      planBindAttempts({ preferredPort: 8080, walk: 1, osAssignedFallback: false, hostnames: ["0.0.0.0"] }),
      net.listen,
      (_failure, next) => nexts.push(next),
    );
    expect(result).toMatchObject({ ok: false, kind: "exhausted", failure: { hostname: "0.0.0.0", port: 8080 } });
    expect(nexts).toEqual([undefined]);
  });

  test("empty candidate list throws", () => {
    expect(() => bindFirstUsable([], fakeNetwork({}).listen)).toThrow();
  });
});

// ---------------------------------------------------------------------------
// Real sockets: assert both loopback addresses respond (handles Windows coexistence and Linux EADDRINUSE walk).
// ---------------------------------------------------------------------------

const ipv6 = probeIpv6Loopback();
const cleanup: StoppableListener[] = [];
afterEach(() => stopListeners(cleanup.splice(0)));

function freePort(): number {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = probe.port;
  probe.stop(true);
  return port;
}

function occupy(hostname: string, port: number): StoppableListener {
  const listener = Bun.listen({ hostname, port, socket: { data() {} } });
  cleanup.push(listener);
  return listener;
}

function serveUs(hostname: string, port: number) {
  const server = Bun.serve({ hostname, port, fetch: () => new Response("US") });
  cleanup.push(server);
  return server;
}

async function answer(url: string): Promise<string> {
  try {
    return await (await fetch(url)).text();
  } catch {
    return "<unreachable>";
  }
}

function bindGroupFrom(port: number) {
  const result = bindFirstUsable(planBindAttempts({ preferredPort: port, walk: 5, osAssignedFallback: true, hostnames: GROUP }), serveUs);
  if (!result.ok) throw new Error(`Bind failed: ${String(result.failure.error)}`);
  return result;
}

async function expectBothDoorsOurs(port: number) {
  expect(await answer(`http://127.0.0.1:${port}/`)).toBe("US");
  expect(await answer(`http://[::1]:${port}/`)).toBe("US");
}

describe.skipIf(!ipv6)("real sockets (IPv6 loopback available)", () => {
  test("#62 direction A: third party holds ::1:p -> walk off p and release 127.0.0.1:p", async () => {
    const p = freePort();
    occupy("::1", p);
    const bound = bindGroupFrom(p);
    expect(bound.port).not.toBe(p);
    await expectBothDoorsOurs(bound.port);
    occupy("127.0.0.1", p); // throws EADDRINUSE if rollback did not release
  });

  test("third party holds 127.0.0.1:p -> walks to next port", async () => {
    const p = freePort();
    occupy("127.0.0.1", p);
    const bound = bindGroupFrom(p);
    expect(bound.port).not.toBe(p);
    await expectBothDoorsOurs(bound.port);
  });

  test("third party holds wildcard :: -> both doors on landed port belong to us", async () => {
    const p = freePort();
    occupy("::", p);
    const bound = bindGroupFrom(p);
    await expectBothDoorsOurs(bound.port);
  });

  test("#62 direction B: we bind first -> third-party ::1 / localhost / 127.0.0.1 binds fail", async () => {
    const bound = bindGroupFrom(freePort());
    for (const hostname of ["::1", "localhost", "127.0.0.1"]) {
      expect(() => occupy(hostname, bound.port)).toThrow();
    }
    await expectBothDoorsOurs(bound.port);
  });
});

// ---------------------------------------------------------------------------
// Contract: UI_HOST resolves within loopback group; shell UI URL comes solely from server markers
// ---------------------------------------------------------------------------

describe("UI dial contract", () => {
  test("UI_HOST resolved addresses are subset of loopback bound addresses", () => {
    const dialed = UI_HOST === "localhost" ? ["127.0.0.1", "::1"] : [UI_HOST];
    expect(resolveListenHostnames("127.0.0.1", () => true)).toEqual(expect.arrayContaining(dialed));
    expect(uiOrigin(8080)).toBe(`http://${UI_HOST}:8080`);
  });

  test("shell: UI URL comes from server markers (--ui-shell + UI_*), fallback matches UI_HOST", () => {
    const shell = readFileSync(join(import.meta.dir, "..", "..", "web-ui", "src-tauri", "src", "lib.rs"), "utf8");
    // Shell informs server of UI consumer so origin relay is enabled
    expect(shell).toContain('.args(["--no-open", "--ui-shell"])');
    expect(shell).toContain('strip_prefix("RIKKAHUB_UI_ORIGIN:")');
    expect(shell).toContain('strip_prefix("RIKKAHUB_UI_ENTRY:")');
    // Fallback host if UI_* markers are missing
    expect(shell).toContain(`format!("http://${UI_HOST}:{port}")`);
    expect(shell).toContain(`format!("http://${UI_HOST}:{port}/")`);
    // Shell must not hardcode its own UI_HOST constant
    expect(shell).not.toMatch(/const UI_HOST/);
  });

  test("shell guard format string: all five navigation scenarios behave correctly", () => {
    const shell = readFileSync(join(import.meta.dir, "..", "..", "web-ui", "src-tauri", "src", "lib.rs"), "utf8");
    const formatStr = /let js = format!\(\s*"([^"]+)"/.exec(shell)?.[1];
    expect(formatStr).toBeDefined();
    // Format string must not hardcode host
    expect(formatStr!).not.toContain("localhost");

    const ENTRY = "http://localhost:9000/"; // simulated relay first hop
    const FINAL = "http://localhost:17455";
    const run = (env: { app?: boolean; relay?: boolean; nav?: boolean; splash?: boolean; origin: string }) => {
      // Convert Rust format string to executable JS
      const source = formatStr!
        .replace(/\{\{/g, "{")
        .replace(/\}\}/g, "}")
        .replace(/\{e:\?\}/g, JSON.stringify(ENTRY))
        .replace(/\{f:\?\}/g, JSON.stringify(FINAL));
      const fakeWindow: Record<string, unknown> = {};
      if (env.app) fakeWindow.__RIKKAHUB_APP__ = 1;
      if (env.relay) fakeWindow.__RIKKAHUB_RELAY__ = 1;
      if (env.nav) fakeWindow.__RIKKAHUB_NAV__ = 1;
      if (env.splash) fakeWindow.__RIKKAHUB_SPLASH__ = 1;
      const replaces: string[] = [];
      const fakeLocation = { origin: env.origin, replace: (url: string) => replaces.push(url) };
      new Function("window", "location", source)(fakeWindow, fakeLocation);
      return { replaces, window: fakeWindow };
    };

    // 1) SPA already on final origin: do nothing
    expect(run({ app: true, origin: FINAL }).replaces).toEqual([]);
    // 2) Splash screen: navigate to entry and set NAV flag
    const splashRun = run({ splash: true, origin: "http://tauri.localhost" });
    expect(splashRun.replaces).toEqual([ENTRY]);
    expect(splashRun.window.__RIKKAHUB_NAV__).toBe(1);
    // 3) Relay page in progress: do not interrupt
    expect(run({ relay: true, origin: "http://localhost:9000" }).replaces).toEqual([]);
    // 4) Navigation already started in this document: do not interrupt
    expect(run({ nav: true, splash: true, origin: "http://tauri.localhost" }).replaces).toEqual([]);
    // 5) Error page or stale origin live page: navigate straight to final origin
    expect(run({ origin: "http://localhost:17456" }).replaces).toEqual([FINAL]);
    expect(run({ app: true, origin: "http://localhost:8080" }).replaces).toEqual([FINAL]);
  });
});
