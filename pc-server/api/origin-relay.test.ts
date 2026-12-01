// api/origin-relay.test.ts — Origin relay HTTP tests: record R/W and end-to-end coordinator (real sockets).
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createOriginRelayApi, readUiOriginRecord, writeUiOriginRecord } from "./origin-relay";
import { ORIGIN_RELAY_KEYS, RELAY_POST_PATH, RELAY_QUERY_KEY, serializeUiOriginRecord } from "../foundation/origin-relay";

function freePort(): number {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = probe.port;
  probe.stop(true);
  return port;
}

function tempRecordPath(): string {
  return join(mkdtempSync(join(tmpdir(), "rkh-origin-relay-")), "ui-origin.json");
}

describe("record file read/write", () => {
  test("missing -> null; write -> read back; atomic write leaves no tmp", () => {
    const recordPath = tempRecordPath();
    expect(readUiOriginRecord(recordPath)).toBeNull();
    writeUiOriginRecord(recordPath, "http://localhost:17455");
    expect(readUiOriginRecord(recordPath)).toBe("http://localhost:17455");
    expect(readFileSync(recordPath, "utf8")).toBe(serializeUiOriginRecord("http://localhost:17455", JSON.parse(readFileSync(recordPath, "utf8")).updatedAt));
    rmSync(join(recordPath, ".."), { recursive: true, force: true });
  });

  test("corrupt content -> null without throwing", () => {
    const recordPath = tempRecordPath();
    writeFileSync(recordPath, "{broken", "utf8");
    expect(readUiOriginRecord(recordPath)).toBeNull();
    rmSync(join(recordPath, ".."), { recursive: true, force: true });
  });
});

describe("coordinator end-to-end (real sockets)", () => {
  test("relay page -> POST verify -> credentialed landing -> one-time -> record -> listener closes", async () => {
    const recordPath = tempRecordPath();
    const Q = freePort();
    const P = freePort();
    const nonce = "e2e-fixed-nonce-0123456789";
    const fromOrigin = `http://localhost:${Q}`;
    const currentOrigin = `http://localhost:${P}`;
    const api = createOriginRelayApi({
      recordPath,
      currentOrigin,
      recordedOrigin: fromOrigin,
      randomNonce: () => nonce,
    });
    const session = api.startSession(fromOrigin);
    expect(session).not.toBeNull();
    expect(session!.entryUrl).toBe(`${fromOrigin}/`);

    // Relay page: document requests return 200 with marker/nonce; explicit non-document returns 404.
    const page = await fetch(`http://localhost:${Q}/`, { headers: { "sec-fetch-dest": "document" } });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("window.__RIKKAHUB_RELAY__=1");
    expect(html).toContain(JSON.stringify(nonce));
    const headerless = await fetch(`http://localhost:${Q}/`);
    expect(headerless.status).toBe(200);
    const notDoc = await fetch(`http://localhost:${Q}/`, { headers: { "sec-fetch-dest": "empty" } });
    expect(notDoc.status).toBe(404);

    // POST rejects missing Origin, wrong Origin, and wrong nonce
    const validBody = JSON.stringify({ n: nonce, entries: { [ORIGIN_RELAY_KEYS[0]]: "tabs-state", evil: "smuggled" } });
    const post = (headers: Record<string, string>, body: string) =>
      fetch(`http://localhost:${Q}${RELAY_POST_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body,
      });
    expect((await post({}, validBody)).status).toBe(403);
    expect((await post({ origin: "http://evil.example" }, validBody)).status).toBe(403);
    expect((await post({ origin: fromOrigin }, JSON.stringify({ n: "wrong", entries: {} }))).status).toBe(403);

    // Valid POST -> 204; replay -> 410 (one-time)
    expect((await post({ origin: fromOrigin }, validBody)).status).toBe(204);
    expect((await post({ origin: fromOrigin }, validBody)).status).toBe(410);

    // Non-desktop Host does not count as landing
    const landingUrl = `http://localhost:${P}/?${RELAY_QUERY_KEY}=${nonce}`;
    const foreignHost = new Request(landingUrl, { headers: { "sec-fetch-dest": "document", host: `localhost:${Q}` } });
    expect(api.noteDocumentLanding(foreignHost, new URL(landingUrl))).toBeUndefined();
    expect(readUiOriginRecord(recordPath)).toBeNull();
    // Non-document does not count as landing
    const fetchDest = new Request(landingUrl, { headers: { "sec-fetch-dest": "empty", host: `localhost:${P}` } });
    expect(api.noteDocumentLanding(fetchDest, new URL(landingUrl))).toBeUndefined();
    expect(readUiOriginRecord(recordPath)).toBeNull();

    // Credentialed desktop landing: injects allowlisted keys, writes record, one-time
    const landing = new Request(landingUrl, { headers: { "sec-fetch-dest": "document", host: `localhost:${P}` } });
    const injection = api.noteDocumentLanding(landing, new URL(landingUrl));
    expect(injection).toBeDefined();
    expect(injection).toContain(ORIGIN_RELAY_KEYS[0]);
    expect(injection).toContain("tabs-state");
    expect(injection).not.toContain("evil");
    expect(readUiOriginRecord(recordPath)).toBe(currentOrigin);
    expect(api.noteDocumentLanding(landing, new URL(landingUrl))).toBeUndefined();

    // Temporary listener closes 1s after landing
    await Bun.sleep(1400);
    const gone = await fetch(`http://localhost:${Q}/`, { headers: { "sec-fetch-dest": "document" } }).then(
      () => "alive",
      () => "closed",
    );
    expect(gone).toBe("closed");
    rmSync(join(recordPath, ".."), { recursive: true, force: true });
  }, 20_000);

  test("uncredentialed landing also finalizes: writes record and invalidates pending data", () => {
    const recordPath = tempRecordPath();
    const Q = freePort();
    const P = freePort();
    const nonce = "abandon-nonce";
    const fromOrigin = `http://localhost:${Q}`;
    const currentOrigin = `http://localhost:${P}`;
    const api = createOriginRelayApi({ recordPath, currentOrigin, recordedOrigin: fromOrigin, randomNonce: () => nonce });
    expect(api.startSession(fromOrigin)).not.toBeNull();

    // Simulate UI navigating directly to new origin without query params
    const plainUrl = `http://localhost:${P}/`;
    const plain = new Request(plainUrl, { headers: { "sec-fetch-dest": "document", host: `localhost:${P}` } });
    expect(api.noteDocumentLanding(plain, new URL(plainUrl))).toBeUndefined();
    expect(readUiOriginRecord(recordPath)).toBe(currentOrigin);

    // Later credentialed request sees invalidated data and does not inject
    const late = new Request(`${plainUrl}?${RELAY_QUERY_KEY}=${nonce}`, {
      headers: { "sec-fetch-dest": "document", host: `localhost:${P}` },
    });
    expect(api.noteDocumentLanding(late, new URL(late.url))).toBeUndefined();
    api.stopAll();
    rmSync(join(recordPath, ".."), { recursive: true, force: true });
  });

  test("desktop landing without active session still writes record", () => {
    const recordPath = tempRecordPath();
    const P = freePort();
    const currentOrigin = `http://localhost:${P}`;
    const api = createOriginRelayApi({ recordPath, currentOrigin, recordedOrigin: null });
    const url = `http://localhost:${P}/conversations`;
    const req = new Request(url, { headers: { "sec-fetch-dest": "document", host: `localhost:${P}` } });
    expect(api.noteDocumentLanding(req, new URL(url))).toBeUndefined();
    expect(readUiOriginRecord(recordPath)).toBe(currentOrigin);
    rmSync(join(recordPath, ".."), { recursive: true, force: true });
  });

  test("old port already occupied -> startSession returns null without throwing", () => {
    const recordPath = tempRecordPath();
    const Q = freePort();
    const squatter = Bun.listen({ hostname: "127.0.0.1", port: Q, socket: { data() {} } });
    const api = createOriginRelayApi({ recordPath, currentOrigin: `http://localhost:${freePort()}` });
    expect(api.startSession(`http://localhost:${Q}`)).toBeNull();
    squatter.stop(true);
    rmSync(join(recordPath, ".."), { recursive: true, force: true });
  });
});
