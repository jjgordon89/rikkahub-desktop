// Product decision #2 regression: Android-only settings fields pass through unchanged across APP->PC import -> PC usage -> PC export.
// Basis: import merge uses ...app as base (import.ts 7-layer strategy rule 1), all PC write paths use spread merge,
// normalizeState/export sanitization also use spread — this test locks the contract so future field-by-field rebuilds cannot silently drop fields.
// Android imports PC backups with full-replacement semantics; if PC omits these fields, a phone->PC->phone round-trip resets settings.
import { cleanupTempDir, waitForServerReady } from "../test-utils/e2e-server";
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readZipEntries } from "../files/index";

const serverEntry = join(import.meta.dir, "..", "server.ts");

// ── Valid zip builder (real CRC32; PowerShell/unzip validates before extracting, zip-structure's CRC=0 version is not enough) ──
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function buildStoredZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const checksum = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(entry.data.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    localChunks.push(local, nameBuf, entry.data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(entry.data.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centralChunks.push(central, nameBuf);
    offset += 30 + nameBuf.length + entry.data.length;
  }
  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localChunks, centralDir, eocd]);
}

describe("Android-only field passthrough (product decision #2)", () => {
  test("APP zip import -> visible in /settings -> preserved verbatim in PC exported zip settings.json", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rkh-passthrough-e2e-"));
    const proc = Bun.spawn(["bun", serverEntry, "--port", "18260", "--no-open"], {
      env: { ...process.env, RIKKAHUB_PC_DATA_DIR: dataDir, RIKKAHUB_ANALYTICS: "0" },
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const port = await waitForServerReady(proc);
      const base = `http://127.0.0.1:${port}`;

      // Android settings.json: top-level and per-assistant fields unknown to PC's type system
      const androidSettings = {
        fastModelId: "android-fast-model-uuid",
        // Android native toggle (suggestions disabled on phone): PC uncustomized (factory default true) -> merge adopts APP value.
        // titleGenerationEnabled is a PC-first field absent in APP backup -> must keep PC default (true).
        enableSuggestion: false,
        backupReminderConfig: { enabled: true, intervalDays: 7 },
        customThemes: [{ id: "t1", name: "AMOLED", seed: "#000000" }],
        assistants: [{
          id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
          name: "Mobile Assistant",
          androidOnlyPerAssistantFlag: "keep-me",
        }],
        displaySetting: { showDateTimeInMessage: true },
      };
      const zip = buildStoredZip([
        { name: "settings.json", data: Buffer.from(JSON.stringify(androidSettings), "utf8") },
      ]);

      const importRes = await fetch(`${base}/api/data/import`, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream", "X-Filename": "backup_android.zip" },
        body: new Uint8Array(zip),
      });
      expect(importRes.status).toBe(200);

      // After import, fields are present in PC runtime settings (which saveState persists)
      const settings = await (await fetch(`${base}/api/settings`)).json() as Record<string, unknown>;
      expect(settings.fastModelId).toBe("android-fast-model-uuid");
      expect(settings.enableSuggestion).toBe(false); // APP disabled state adopted via scalar semantics
      expect(settings.titleGenerationEnabled).toBe(true); // Missing in APP -> keep PC default
      expect((settings.backupReminderConfig as Record<string, unknown>).intervalDays).toBe(7);
      expect(Array.isArray(settings.customThemes) && (settings.customThemes as unknown[]).length).toBe(1);
      const importedAssistant = (settings.assistants as Array<Record<string, unknown>>)
        .find((a) => a.id === "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
      expect(importedAssistant?.androidOnlyPerAssistantFlag).toBe("keep-me");
      expect((settings.displaySetting as Record<string, unknown>).showDateTimeInMessage).toBe(true);

      // PC exported zip -> settings.json carries them verbatim (so APP full-replace import does not reset them)
      const exportRes = await fetch(`${base}/api/data/export`);
      expect(exportRes.status).toBe(200);
      const zipBuf = Buffer.from(await exportRes.arrayBuffer());
      const entry = readZipEntries(zipBuf).find((e) => e.name === "settings.json");
      expect(entry).toBeDefined();
      const exported = JSON.parse(entry!.data.toString("utf8")) as Record<string, unknown>;
      expect(exported.fastModelId).toBe("android-fast-model-uuid");
      // Disabled state round-trips on export (suggestions stay off after APP import); PC-first keys are carried verbatim and safely ignored by APP.
      expect(exported.enableSuggestion).toBe(false);
      expect(exported.titleGenerationEnabled).toBe(true);
      expect((exported.backupReminderConfig as Record<string, unknown>).intervalDays).toBe(7);
      expect(Array.isArray(exported.customThemes) && (exported.customThemes as unknown[]).length).toBe(1);
      const exportedAssistant = (exported.assistants as Array<Record<string, unknown>>)
        .find((a) => a.id === "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
      expect(exportedAssistant?.androidOnlyPerAssistantFlag).toBe("keep-me");
    } finally {
      proc.kill();
      await proc.exited;
      cleanupTempDir(dataDir);
    }
  }, 60_000);
});
