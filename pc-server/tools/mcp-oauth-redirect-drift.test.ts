// A4 regression (Topic 9): MCP OAuth port-drift guard. DCR pins redirect_uris to localhost:<port>;
// if the port changes, re-auth with the old clientId fails with invalid redirect_uri in the browser.
// startMcpOAuth uses redirectUriDriftAction: drift + DCR -> reregister; no DCR -> fail in-app;
// preconfigured/legacy state (no recorded redirectUri) -> keep.
// Since #62, server binds both 127.0.0.1 and ::1: switching localhost <-> 127.0.0.1 on the same port
// is not drift, and auth/token exchange must reuse the exact registered callback.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";

import { canonicalResource, completeMcpOAuth, isSameLoopbackCallback, oauthStateOf, redirectUriDriftAction, startMcpOAuth } from "./mcp-oauth";
import { handleSettingsRoutes } from "../api/handlers/settings";
import { flushSaveState, setState, state } from "../persistence/json-store";
import type { JsonValue, State } from "../foundation/types";

const CUR = "http://localhost:8090/api/mcp/oauth/callback";
const OLD = "http://localhost:8080/api/mcp/oauth/callback";

describe("redirectUriDriftAction", () => {
  test("no existing auth state: keep (normal initial registration)", () => {
    expect(redirectUriDriftAction(null, CUR, true)).toBe("keep");
  });

  test("callback unchanged: keep (reuse existing clientId)", () => {
    expect(redirectUriDriftAction({ clientId: "c1", redirectUri: CUR }, CUR, true)).toBe("keep");
  });

  test("drift + DCR supported: reregister (new identity, old auth invalidated as expected)", () => {
    expect(redirectUriDriftAction({ clientId: "c1", redirectUri: OLD }, CUR, true)).toBe("reregister");
  });

  test("drift + no DCR: fail (in-app error instead of browser redirect failure)", () => {
    expect(redirectUriDriftAction({ clientId: "c1", redirectUri: OLD }, CUR, false)).toBe("fail");
  });

  test("no recorded redirectUri (preconfigured / legacy auth): keep without replacing identity", () => {
    expect(redirectUriDriftAction({ clientId: "c1" }, CUR, true)).toBe("keep");
    expect(redirectUriDriftAction({ clientId: "c1", redirectUri: null }, CUR, false)).toBe("keep");
  });

  test("loopback host alias only (localhost <-> 127.0.0.1, same port): keep regardless of DCR", () => {
    const literal = "http://127.0.0.1:8080/api/mcp/oauth/callback";
    expect(redirectUriDriftAction({ clientId: "c1", redirectUri: OLD }, literal, true)).toBe("keep");
    expect(redirectUriDriftAction({ clientId: "c1", redirectUri: literal }, OLD, false)).toBe("keep");
  });
});

describe("isSameLoopbackCallback", () => {
  const path = "/api/mcp/oauth/callback";
  test("treats localhost and 127.0.0.1 (case-insensitive) as the same callback", () => {
    expect(isSameLoopbackCallback(`http://localhost:8080${path}`, `http://127.0.0.1:8080${path}`)).toBe(true);
    expect(isSameLoopbackCallback(`http://LOCALHOST:8080${path}`, `http://localhost:8080${path}`)).toBe(true);
  });
  test("identical strings match (including non-loopback web deployment URLs)", () => {
    expect(isSameLoopbackCallback(`https://rikka.example.com${path}`, `https://rikka.example.com${path}`)).toBe(true);
  });
  test("different port, path, query, or scheme are not equivalent", () => {
    expect(isSameLoopbackCallback(`http://localhost:8080${path}`, `http://127.0.0.1:8081${path}`)).toBe(false);
    expect(isSameLoopbackCallback(`http://localhost:8080${path}`, `http://127.0.0.1:8080/other`)).toBe(false);
    expect(isSameLoopbackCallback(`http://localhost:8080${path}?a=1`, `http://127.0.0.1:8080${path}`)).toBe(false);
    expect(isSameLoopbackCallback(`https://localhost:8080${path}`, `http://127.0.0.1:8080${path}`)).toBe(false);
  });
  test("[::1] and LAN addresses are not interchangeable; invalid URLs are not equivalent", () => {
    expect(isSameLoopbackCallback(`http://[::1]:8080${path}`, `http://localhost:8080${path}`)).toBe(false);
    expect(isSameLoopbackCallback(`http://192.168.1.5:8080${path}`, `http://localhost:8080${path}`)).toBe(false);
    expect(isSameLoopbackCallback("not a url", `http://localhost:8080${path}`)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Full startMcpOAuth -> completeMcpOAuth flow: mock MCP resource + auth servers and assert
// the actual redirect_uri sent in DCR, authorize URL, and token exchange.
// ---------------------------------------------------------------------------

const registrations: string[][] = [];
const tokenForms: URLSearchParams[] = [];
let authServer: ReturnType<typeof Bun.serve>;
let base = "";

const priorState = state;
beforeAll(() => {
  authServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/mcp") {
        return new Response("", { status: 401, headers: { "WWW-Authenticate": `Bearer resource_metadata="${base}/prm"` } });
      }
      // Server without PRM (Android 4ba5d79f interop): no 401, well-known returns 404 ->
      // discovery must fall back to server origin as issuer.
      if (pathname === "/plain-mcp") return new Response("ok");
      if (pathname === "/prm") return Response.json({ resource: `${base}/mcp`, authorization_servers: [base] });
      if (pathname === "/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          registration_endpoint: `${base}/register`,
        });
      }
      if (pathname === "/register") {
        const body = (await request.json()) as { redirect_uris: string[] };
        registrations.push(body.redirect_uris);
        return Response.json({ client_id: "c-new" });
      }
      if (pathname === "/token") {
        tokenForms.push(new URLSearchParams(await request.text()));
        return Response.json({ access_token: "at", expires_in: 3600 });
      }
      return new Response("not found", { status: 404 });
    },
  });
  base = `http://127.0.0.1:${authServer.port}`;
});
afterEach(() => {
  registrations.length = 0;
  tokenForms.length = 0;
});
afterAll(async () => {
  authServer.stop(true);
  // persistOauth -> updateSettings -> saveState is fire-and-forget: drain in-flight writes before reset.
  await flushSaveState();
  setState(priorState);
});

function withServer(oauth: Record<string, JsonValue>) {
  const server = { id: "s1", url: `${base}/mcp`, commonOptions: { name: "Demo", oauth } };
  setState({ settings: { mcpServers: [server] } } as unknown as State);
}

function storedOauth() {
  return oauthStateOf((state.settings.mcpServers as Array<Record<string, JsonValue>>)[0]!);
}

describe("startMcpOAuth callback URL (end-to-end)", () => {
  test("loopback alias change only: reuses clientId without DCR, uses registered callback verbatim", async () => {
    const registered = "http://localhost:8080/api/mcp/oauth/callback";
    withServer({ enabled: true, clientId: "c1", redirectUri: registered });

    const { authorizationUrl } = await startMcpOAuth("s1", "http://127.0.0.1:8080/api/mcp/oauth/callback");
    const auth = new URL(authorizationUrl);
    expect(auth.searchParams.get("client_id")).toBe("c1");
    expect(auth.searchParams.get("redirect_uri")).toBe(registered);
    expect(registrations).toHaveLength(0);

    const outcome = await completeMcpOAuth({ code: "code-1", state: auth.searchParams.get("state") });
    expect(outcome.ok).toBe(true);
    expect(tokenForms[0]!.get("redirect_uri")).toBe(registered);
    expect(storedOauth()).toMatchObject({ clientId: "c1", redirectUri: registered, accessToken: "at" });
  });

  test("port change is still drift: reregisters with current URL and uses it for auth and token exchange", async () => {
    const current = "http://127.0.0.1:8081/api/mcp/oauth/callback";
    withServer({ enabled: true, clientId: "c1", redirectUri: "http://localhost:8080/api/mcp/oauth/callback" });

    const { authorizationUrl } = await startMcpOAuth("s1", current);
    const auth = new URL(authorizationUrl);
    expect(registrations).toEqual([[current]]);
    expect(auth.searchParams.get("client_id")).toBe("c-new");
    expect(auth.searchParams.get("redirect_uri")).toBe(current);

    await completeMcpOAuth({ code: "code-2", state: auth.searchParams.get("state") });
    expect(tokenForms[0]!.get("redirect_uri")).toBe(current);
    expect(storedOauth()).toMatchObject({ clientId: "c-new", redirectUri: current });
  });
});

// ---------------------------------------------------------------------------
// Interop enhancements (Android b8e0fec4/4ba5d79f): strip trailing slash on root in canonicalResource
// and fall back to server origin when PRM is missing.
// ---------------------------------------------------------------------------
describe("canonicalResource (no trailing slash on root)", () => {
  test("strips trailing slash on root path and preserves non-root paths", () => {
    expect(canonicalResource("https://mcp.mongodb.com/")).toBe("https://mcp.mongodb.com");
    expect(canonicalResource("https://mcp.mongodb.com")).toBe("https://mcp.mongodb.com");
    expect(canonicalResource("https://example.com/mcp/")).toBe("https://example.com/mcp/");
    expect(canonicalResource("https://example.com/mcp#frag")).toBe("https://example.com/mcp");
  });
  test("preserves root path with query string", () => {
    expect(canonicalResource("https://example.com/?a=1")).toBe("https://example.com/?a=1");
  });
  test("returns invalid URLs as-is", () => {
    expect(canonicalResource("not a url")).toBe("not a url");
  });
});

describe("PRM missing fallback to server origin", () => {
  test("server without RFC 9728 metadata: completes discovery and auth using origin as issuer", async () => {
    setState({
      settings: { mcpServers: [{ id: "s2", url: `${base}/plain-mcp`, commonOptions: { name: "Plain" } }] },
    } as unknown as State);
    const { authorizationUrl } = await startMcpOAuth("s2", "http://localhost:8080/api/mcp/oauth/callback");
    const auth = new URL(authorizationUrl);
    // issuer=origin -> well-known hits same origin, authorization endpoint comes from that metadata.
    expect(auth.searchParams.get("redirect_uri")).toBe("http://localhost:8080/api/mcp/oauth/callback");
    expect(registrations).toHaveLength(1);
    expect(auth.searchParams.get("resource")).toBe(`${base}/plain-mcp`);
  });

  test("does not fall back when metadata is present (declared authorization_servers takes precedence)", async () => {
    withServer({});
    const { authorizationUrl } = await startMcpOAuth("s1", "http://localhost:8080/api/mcp/oauth/callback");
    expect(new URL(authorizationUrl).searchParams.get("resource")).toBe(`${base}/mcp`);
  });
});

// ---------------------------------------------------------------------------
// Loopback callback normalization (Android #1972): normalize loopback host to literal localhost
// before calling startMcpOAuth so WAFs blocking IPv4 URLs do not 403 DCR. Non-loopback passes through.
// ---------------------------------------------------------------------------
describe("oauth/start loopback normalization", () => {
  async function startViaHandler(origin: string): Promise<{ authorizationUrl: string }> {
    const url = new URL(`${origin}/api/settings/mcp-server/oauth/start`);
    const request = new Request(url, { method: "POST", body: JSON.stringify({ serverId: "s1" }) });
    const response = await handleSettingsRoutes(request, url, "settings/mcp-server/oauth/start");
    if (!response || !response.ok) throw new Error(`handler returned ${response?.status}`);
    return (await response.json()) as { authorizationUrl: string };
  }

  test("UI accessed via 127.0.0.1: DCR registers localhost callback (not IPv4 host)", async () => {
    withServer({});
    const { authorizationUrl } = await startViaHandler("http://127.0.0.1:8080");
    expect(registrations).toEqual([["http://localhost:8080/api/mcp/oauth/callback"]]);
    expect(new URL(authorizationUrl).searchParams.get("redirect_uri")).toBe("http://localhost:8080/api/mcp/oauth/callback");
  });

  test("UI accessed via localhost: already literal, passed through verbatim", async () => {
    withServer({});
    await startViaHandler("http://localhost:8080");
    expect(registrations).toEqual([["http://localhost:8080/api/mcp/oauth/callback"]]);
  });

  test("non-loopback origin (web deployment): passed through without normalization", async () => {
    withServer({});
    const { authorizationUrl } = await startViaHandler("https://rikka.example.com");
    expect(new URL(authorizationUrl).searchParams.get("redirect_uri")).toBe("https://rikka.example.com/api/mcp/oauth/callback");
  });
});
