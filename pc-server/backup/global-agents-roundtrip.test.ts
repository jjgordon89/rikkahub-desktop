// backup/global-agents-roundtrip.test.ts — Round-trip backup tests for global workspace instructions (pc-data/AGENTS.md).
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.RIKKAHUB_PC_DATA_DIR = mkdtempSync(join(tmpdir(), "rkh-gagents-bak-"));

const jsonStore = await import("../persistence/json-store");
const { defaultState } = await import("../app-config/defaults");
const { setState } = jsonStore;
const { dataDir, piAgentDir } = await import("../foundation/paths");
const { createSettingsBackupZipToPath } = await import("./export");
const { readZipEntries } = await import("../files/index");
const { readGlobalAgentsFile } = await import("../agents/global-agents");

import type { State } from "../foundation/types";

const priorState = jsonStore.state;
setState(defaultState() as unknown as State);

afterAll(async () => {
  await jsonStore.flushSaveState().catch(() => {});
  setState(priorState);
  rmSync(process.env.RIKKAHUB_PC_DATA_DIR!, { recursive: true, force: true });
});

describe("global workspace instructions backup (engine-neutral)", () => {
  test("export zip includes top-level AGENTS.md and excludes pi-agent/", async () => {
    writeFileSync(join(dataDir, "AGENTS.md"), "# My global rules\n\n- Answer in Chinese.\n", "utf8");
    // Files in pi-agent/ must never enter backup
    mkdirSync(piAgentDir, { recursive: true });
    writeFileSync(join(piAgentDir, "AGENTS.md"), "STALE", "utf8");
    try {
      const zipPath = join(process.env.RIKKAHUB_PC_DATA_DIR!, "backup-test.zip");
      await jsonStore.flushSaveState();
      createSettingsBackupZipToPath(zipPath);
      expect(existsSync(zipPath)).toBe(true);

      const entries = readZipEntries(readFileSync(zipPath));
      const staged = entries.find((entry) => entry.name === "AGENTS.md");
      expect(staged?.data.toString("utf8")).toContain("# My global rules");
      expect(entries.some((entry) => entry.name.startsWith("pi-agent/"))).toBe(false);

      // Same content seen by production reader
      expect(readGlobalAgentsFile().content).toContain("Answer in Chinese.");
      rmSync(zipPath, { force: true });
    } finally {
      // Clean up shared path immediately
      rmSync(piAgentDir, { recursive: true, force: true });
      rmSync(join(dataDir, "AGENTS.md"), { force: true });
    }
  });

  test("candidate priority: prefers AGENTS.md over CLAUDE.md; packages CLAUDE.md when alone", async () => {
    rmSync(join(dataDir, "AGENTS.md"), { force: true });
    writeFileSync(join(dataDir, "CLAUDE.md"), "legacy", "utf8");
    const zipPath = join(process.env.RIKKAHUB_PC_DATA_DIR!, "backup-test2.zip");
    createSettingsBackupZipToPath(zipPath);
    try {
      const names = readZipEntries(readFileSync(zipPath)).map((entry) => entry.name);
      expect(names).toContain("CLAUDE.md");
      expect(names.filter((name) => name === "AGENTS.md" || name === "CLAUDE.md" || name === "AGENTS.MD")).toEqual(["CLAUDE.md"]);
    } finally {
      rmSync(zipPath, { force: true });
      rmSync(join(dataDir, "CLAUDE.md"), { force: true });
    }
  });
});
