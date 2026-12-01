// api/export-to-path.test.ts — Security gate and validation tests for data/export/to-path.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { handleDataRoutes } from "./handlers/data";
import { isLoopbackAddress, isLoopbackRequest, markRequestNetworkContext } from "./net-context";

const url = new URL("http://127.0.0.1:8710/api/data/export/to-path");

function makeRequest(targetPath: unknown, headers?: Record<string, string>): Request {
  return new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(headers ?? {}) },
    body: JSON.stringify({ targetPath }),
  });
}

async function callEndpoint(request: Request): Promise<Response> {
  const response = await handleDataRoutes(request, url, "data/export/to-path");
  if (!response) throw new Error("Endpoint did not match any route");
  return response;
}

describe("net-context: loopback detection", () => {
  test("isLoopbackAddress matches IPv4/IPv6/mapped loopback and rejects others", () => {
    expect(isLoopbackAddress("127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("::1")).toBe(true);
    expect(isLoopbackAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("192.168.1.5")).toBe(false);
    expect(isLoopbackAddress("")).toBe(false);
  });

  test("requires loopback address without proxy forwarding headers", () => {
    const direct = makeRequest("x");
    markRequestNetworkContext(direct, "127.0.0.1");
    expect(isLoopbackRequest(direct)).toBe(true);

    const viaProxy = makeRequest("x", { "x-forwarded-for": "203.0.113.9" });
    markRequestNetworkContext(viaProxy, "127.0.0.1");
    expect(isLoopbackRequest(viaProxy)).toBe(false);

    const remote = makeRequest("x");
    markRequestNetworkContext(remote, "192.168.1.5");
    expect(isLoopbackRequest(remote)).toBe(false);
  });
});

describe("data/export/to-path: security gate and validation", () => {
  test("returns 403 when not marked as loopback", async () => {
    const res = await callEndpoint(makeRequest(join(tmpdir(), "b.zip")));
    expect(res.status).toBe(403);
  });

  async function loopbackCall(targetPath: unknown): Promise<Response> {
    const req = makeRequest(targetPath);
    markRequestNetworkContext(req, "127.0.0.1");
    return callEndpoint(req);
  }

  test("returns 400 for relative path, non-zip suffix, or non-string", async () => {
    expect((await loopbackCall("relative/b.zip")).status).toBe(400);
    expect((await loopbackCall(join(tmpdir(), "b.tar.gz"))).status).toBe(400);
    expect((await loopbackCall(42)).status).toBe(400);
  });

  test("returns 400 for Windows reserved names or missing target directory", async () => {
    expect((await loopbackCall(join(tmpdir(), "nul.zip"))).status).toBe(400);
    expect((await loopbackCall(join(tmpdir(), "no-such-dir-9f2c", "b.zip"))).status).toBe(400);
  });
});
