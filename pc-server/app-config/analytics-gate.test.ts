// analytics-gate.test.ts — Behavior lock for analytics gating.
// Compiles a real standalone exe to test the compiled-binary branch that `bun test` cannot hit directly.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { analyticsEnabled, noteAnalyticsPreference } from "./analytics";

const workDir = mkdtempSync(join(tmpdir(), "rkh-analytics-gate-"));
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

describe("analyticsEnabled in source mode", () => {
  test("disabled by default under bun test / bun run server.ts", () => {
    delete process.env.RIKKAHUB_ANALYTICS;
    expect(analyticsEnabled()).toBe(false);
  });

  test("explicit env var overrides mode detection", () => {
    process.env.RIKKAHUB_ANALYTICS = "1";
    expect(analyticsEnabled()).toBe(true);
    process.env.RIKKAHUB_ANALYTICS = "0";
    expect(analyticsEnabled()).toBe(false);
    delete process.env.RIKKAHUB_ANALYTICS;
  });

  test("a stored choice applies until the environment variable overrides it", () => {
    delete process.env.RIKKAHUB_ANALYTICS;
    noteAnalyticsPreference(false);
    expect(analyticsEnabled()).toBe(false);
    noteAnalyticsPreference(true);
    expect(analyticsEnabled()).toBe(true);
    process.env.RIKKAHUB_ANALYTICS = "0";
    expect(analyticsEnabled()).toBe(false);
    delete process.env.RIKKAHUB_ANALYTICS;
    noteAnalyticsPreference(null);
    expect(analyticsEnabled()).toBe(false);
  });
});

describe("analyticsEnabled in compiled standalone exe", () => {
  // Place entry in temp dir and import module by absolute path
  const modulePath = resolve(import.meta.dir, "analytics.ts").replaceAll("\\", "/");
  const entryPath = join(workDir, "gate-entry.ts");
  writeFileSync(
    entryPath,
    `import { analyticsEnabled } from ${JSON.stringify(modulePath)};\n`
      + `process.stdout.write(analyticsEnabled() ? "ENABLED" : "DISABLED");\n`,
  );
  const exePath = join(workDir, process.platform === "win32" ? "gate-entry.exe" : "gate-entry");
  const built = Bun.spawnSync(["bun", "build", "--compile", entryPath, "--outfile", exePath]);
  const buildOk = built.exitCode === 0;

  function runExe(analyticsEnv?: string): string {
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      // Point dataDir to temp dir so real pc-data is never touched.
      RIKKAHUB_PC_DATA_DIR: workDir,
    };
    if (analyticsEnv === undefined) delete env.RIKKAHUB_ANALYTICS;
    else env.RIKKAHUB_ANALYTICS = analyticsEnv;
    const proc = Bun.spawnSync([exePath], { env });
    expect(proc.exitCode).toBe(0);
    return new TextDecoder().decode(proc.stdout).trim();
  }

  test("compiles successfully", () => {
    expect(buildOk, new TextDecoder().decode(built.stderr).slice(0, 800)).toBe(true);
  });

  test("enabled when no env var is set (2.0.0-preview regression)", () => {
    expect(runExe()).toBe("ENABLED");
  });

  test("RIKKAHUB_ANALYTICS=0 kill switch works in compiled exe", () => {
    expect(runExe("0")).toBe("DISABLED");
  });
});
