// Backup zip structure and Android interop contract unit tests (5.5).
// - readZipEntries: entry parser (EOCD -> central directory -> local header) tested with minimal
//   hand-crafted valid zips (stored + deflate), no external zip binary required.
// - rewriteAvatarsInSettings: frozen PC<->Android settings conversion contract
//   (avatar FQN mapping, PC-only field stripping, role/reasoningLevel casing, empty UUID fill).
import { describe, expect, test } from "bun:test";
import { deflateRawSync } from "node:zlib";

import { readZipEntries } from "../files/index";
import {
  ANDROID_AVATAR_TYPE_TO_PC,
  PC_AVATAR_TYPE_TO_ANDROID,
  rewriteAvatarsInSettings,
  wrapToolOutputEntriesForAndroid,
} from "./export";

// ── Minimal zip builder (test-only) ─────────────────────────────────────────
// readZipEntries only reads structural fields (no CRC/timestamp check), so CRC=0 suffices.

interface TestZipEntry {
  name: string;
  data: Buffer;
  deflate?: boolean;
  /** Build a corrupted local header signature to test skip tolerance */
  corruptLocalSignature?: boolean;
}

function buildTestZip(entries: TestZipEntry[]): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const compressed = entry.deflate ? deflateRawSync(entry.data) : entry.data;
    const compression = entry.deflate ? 8 : 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(entry.corruptLocalSignature ? 0xdeadbeef : 0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(compression, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    localChunks.push(local, nameBuf, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(compression, 10);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42); // local header offset
    centralChunks.push(central, nameBuf);

    offset += 30 + nameBuf.length + compressed.length;
  }
  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16); // central directory offset
  return Buffer.concat([...localChunks, centralDir, eocd]);
}

describe("readZipEntries", () => {
  test("parses both stored and deflate entries", () => {
    const zip = buildTestZip([
      { name: "settings.json", data: Buffer.from('{"a":1}') },
      { name: "upload/file.bin", data: Buffer.from("binary-content-here"), deflate: true },
    ]);
    const entries = readZipEntries(zip);
    expect(entries).toHaveLength(2);
    expect(entries[0].name).toBe("settings.json");
    expect(entries[0].data.toString()).toBe('{"a":1}');
    expect(entries[1].name).toBe("upload/file.bin");
    expect(entries[1].data.toString()).toBe("binary-content-here");
  });

  test("skips directory entries (trailing /)", () => {
    const zip = buildTestZip([
      { name: "upload/", data: Buffer.alloc(0) },
      { name: "upload/a.txt", data: Buffer.from("x") },
    ]);
    const entries = readZipEntries(zip);
    expect(entries.map((entry) => entry.name)).toEqual(["upload/a.txt"]);
  });

  test("returns empty array without throwing when EOCD is missing", () => {
    expect(readZipEntries(Buffer.from("definitely not a zip"))).toEqual([]);
    expect(readZipEntries(Buffer.alloc(0))).toEqual([]);
  });

  test("skips entries with corrupted local header signature and parses the rest", () => {
    const zip = buildTestZip([
      { name: "bad.txt", data: Buffer.from("bad"), corruptLocalSignature: true },
      { name: "good.txt", data: Buffer.from("good") },
    ]);
    const entries = readZipEntries(zip);
    expect(entries.map((entry) => entry.name)).toEqual(["good.txt"]);
  });
});

describe("wrapToolOutputEntriesForAndroid (Android parity batch 6)", () => {
  test("wraps bare {error}/{pending} payloads as text parts; leaves standard parts and primitives intact", () => {
    const out = wrapToolOutputEntriesForAndroid([
      { error: "boom" },
      { pending: true, questions: [] },
      { type: "text", text: "ok" },
      { type: "image", url: "/api/files/1/content" },
      "raw-string",
      null,
    ]) as any[];
    expect(out[0]).toEqual({ type: "text", text: JSON.stringify({ error: "boom" }) });
    expect(out[1]).toEqual({ type: "text", text: JSON.stringify({ pending: true, questions: [] }) });
    expect(out[2]).toEqual({ type: "text", text: "ok" });
    expect(out[3]).toEqual({ type: "image", url: "/api/files/1/content" });
    expect(out[4]).toBe("raw-string");
    expect(out[5]).toBeNull();
  });
});

describe("avatar type mapping tables", () => {
  test("PC->Android and Android->PC are inverses (url and image share Android Image)", () => {
    expect(PC_AVATAR_TYPE_TO_ANDROID.emoji).toBe("me.rerere.rikkahub.data.model.Avatar.Emoji");
    // Both image and url map to Android Image; reverse table is built with Object.fromEntries,
    // so url overwrites image and Android Image imports back to PC as url.
    expect(ANDROID_AVATAR_TYPE_TO_PC["me.rerere.rikkahub.data.model.Avatar.Image"]).toBe("url");
  });
});

describe("rewriteAvatarsInSettings (to-android export)", () => {
  const pcSettings = {
    chatModelId: "",
    proxyConfig: { host: "127.0.0.1" },
    preferredPort: 8080,
    shellPath: "D:\\SoftWare\\Git\\bin\\bash.exe",
    assistants: [
      {
        id: "a1",
        avatar: { type: "emoji", value: "🤖" },
        reasoningLevel: "AUTO",
        presetMessages: [{ role: "USER", content: "hi" }],
        mcpToolOverrides: { x: true },
        allowConversationSystemPrompt: true,
      },
    ],
    modeInjections: [{ role: "USER", content: "inject" }],
    displaySetting: { userAvatar: { type: "url", value: "http://x" }, chatFontFamilyCss: "mono", theme: "dark" },
  };

  test("avatar FQN mapping + casing + strip PC-only fields + fill empty UUIDs", () => {
    const out = rewriteAvatarsInSettings(pcSettings, PC_AVATAR_TYPE_TO_ANDROID, "to-android");
    const assistant = out.assistants[0];
    expect(assistant.avatar.type).toBe("me.rerere.rikkahub.data.model.Avatar.Emoji");
    expect(assistant.reasoningLevel).toBe("auto");
    expect(assistant.presetMessages[0].role).toBe("user");
    expect(assistant.mcpToolOverrides).toBeUndefined();
    // Android parity batch 6: allowConversationSystemPrompt is a real Android field (Assistant.kt) and must survive.
    expect(assistant.allowConversationSystemPrompt).toBe(true);
    expect(out.modeInjections[0].role).toBe("user");
    expect(out.displaySetting.userAvatar.type).toBe("me.rerere.rikkahub.data.model.Avatar.Image");
    expect(out.displaySetting.chatFontFamilyCss).toBeUndefined();
    expect(out.displaySetting.theme).toBe("dark");
    expect(out.proxyConfig).toBeUndefined();
    expect(out.preferredPort).toBeUndefined();
    // Machine-specific bash path is stripped on export so target auto-detects
    expect(out.shellPath).toBeUndefined();
    // Android Uuid deserialization rejects empty string -> fill random UUID
    expect(out.chatModelId).toMatch(/^[0-9a-f-]{36}$/);
    // Original object is not mutated in place
    expect(pcSettings.assistants[0].reasoningLevel).toBe("AUTO");
    expect(pcSettings.chatModelId).toBe("");
  });
});

describe("rewriteAvatarsInSettings (to-pc import)", () => {
  test("maps avatar only; does not strip, fill UUIDs, or alter role", () => {
    const androidSettings = {
      chatModelId: "",
      assistants: [
        {
          id: "a1",
          avatar: { type: "me.rerere.rikkahub.data.model.Avatar.Emoji", value: "🤖" },
          reasoningLevel: "auto",
          mcpToolOverrides: { x: true }, // PC-side fields must be preserved verbatim
        },
      ],
      proxyConfig: { host: "127.0.0.1" },
    };
    const out = rewriteAvatarsInSettings(androidSettings, ANDROID_AVATAR_TYPE_TO_PC, "to-pc");
    expect(out.assistants[0].avatar.type).toBe("emoji");
    expect(out.assistants[0].mcpToolOverrides).toEqual({ x: true });
    expect(out.proxyConfig).toEqual({ host: "127.0.0.1" });
    expect(out.chatModelId).toBe(""); // Does not fill random UUID
  });

  test("returns non-object input unchanged", () => {
    expect(rewriteAvatarsInSettings(null, PC_AVATAR_TYPE_TO_ANDROID)).toBeNull();
    expect(rewriteAvatarsInSettings("junk", PC_AVATAR_TYPE_TO_ANDROID)).toBe("junk");
  });
});
