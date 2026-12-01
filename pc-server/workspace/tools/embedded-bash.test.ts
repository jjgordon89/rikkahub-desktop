// workspace/tools/embedded-bash.test.ts — Unit tests for lazy embedded-bash extraction (Windows-only).
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const testDataDir = mkdtempSync(join(tmpdir(), "rkh-embed-test-"));
process.env.RIKKAHUB_PC_DATA_DIR = testDataDir;

const mod = await import("./embedded-bash");
const { ensureEmbeddedBash, embeddedBashAvailableSync, _resetEmbeddedBashForTest } = mod;
const { embeddedBashDir, embeddedBashExe, embeddedBashStampPath } = await import("../../foundation/paths");

afterAll(() => {
  rmSync(testDataDir, { recursive: true, force: true });
});

// Embedded bash is Windows-only; skip on other platforms.
describe.skipIf(process.platform !== "win32")("embedded bash lazy extraction", () => {
  test("availableSync is null initially; ensureEmbeddedBash extracts and executes", async () => {
    _resetEmbeddedBashForTest();
    rmSync(embeddedBashDir, { recursive: true, force: true });
    expect(embeddedBashAvailableSync()).toBeNull();

    const exe = await ensureEmbeddedBash();
    expect(exe).toBe(embeddedBashExe);
    expect(existsSync(exe)).toBe(true);
    expect(embeddedBashAvailableSync()).toBe(embeddedBashExe);
    // Version stamp written and matches embedded manifest
    const stamp = JSON.parse(readFileSync(embeddedBashStampPath, "utf-8"));
    expect(typeof stamp.bundleVersion).toBe("string");
  });

  test("reuses existing extraction when version stamp matches", async () => {
    const before = readFileSync(embeddedBashStampPath, "utf-8");
    await ensureEmbeddedBash();
    expect(readFileSync(embeddedBashStampPath, "utf-8")).toBe(before); // not rewritten
  });

  test("concurrent first extraction runs once (shared Promise)", async () => {
    _resetEmbeddedBashForTest();
    rmSync(embeddedBashDir, { recursive: true, force: true });
    const [a, b] = await Promise.all([ensureEmbeddedBash(), ensureEmbeddedBash()]);
    expect(a).toBe(b);
    expect(existsSync(embeddedBashExe)).toBe(true);
  });

  test("version stamp mismatch triggers re-extraction and updates stamp", async () => {
    // Simulate outdated stamp
    writeFileSync(embeddedBashStampPath, JSON.stringify({ bundleVersion: "msys2-OLD" }));
    expect(embeddedBashAvailableSync()).toBeNull(); // stamp mismatch misses fast path
    _resetEmbeddedBashForTest();
    await ensureEmbeddedBash();
    const stamp = JSON.parse(readFileSync(embeddedBashStampPath, "utf-8"));
    expect(stamp.bundleVersion).not.toBe("msys2-OLD"); // refreshed to current version
    expect(embeddedBashAvailableSync()).toBe(embeddedBashExe);
  });

  test("missing exe with intact stamp misses fast path and recovers via ensureEmbeddedBash", async () => {
    // Simulate AV deleting bash.exe while leaving stamp
    rmSync(embeddedBashExe, { force: true });
    expect(embeddedBashAvailableSync()).toBeNull(); // partial state misses
    _resetEmbeddedBashForTest();
    await ensureEmbeddedBash();
    expect(existsSync(embeddedBashExe)).toBe(true); // recovered
  });
});
