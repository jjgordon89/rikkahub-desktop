import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { cpSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { platform } from "node:os";

import { listZipEntryNames } from "../backup/zip";
import androidSchemaV24 from "../backup/android-schema-v24.json";

type AnyRecord = Record<string, any>;

const rootDir = resolve(import.meta.dir, "../..");
const serverDir = join(rootDir, "pc-server");
const tempDir = join(rootDir, "pc-data", "smoke-backup-roundtrip");
const workDir = join(rootDir, "pc-data", "smoke-backup-roundtrip-work");
const pcPort = Number(process.env.SMOKE_PC_PORT ?? 18281);
const mockPort = Number(process.env.SMOKE_MOCK_PORT ?? 18282);
const baseUrl = `http://127.0.0.1:${pcPort}`;
const mockBaseUrl = `http://127.0.0.1:${mockPort}`;

const ASSISTANT_NAME = "Backup Roundtrip Test Assistant";
const NICKNAME = "Backup Test User";
const MEMORY_CONTENT = "Global memory for verifying backup round-trip.";
const MODEL_ID = "smoke-model";
const PROVIDER_ID = "smoke-provider";
const CONVERSATION_ID = "smoke-conversation";

const PRESET_MESSAGE_TEXT = "Preset message: backup round-trip smoke";
const CUSTOM_JS_SERVICE_ID = "smoke-custom-js";

const TINY_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lQSCdAAAAABJRU5ErkJggg==";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function spawnPcServer() {
  return Bun.spawn(["bun", "run", "server.ts"], {
    cwd: serverDir,
    env: {
      ...process.env,
      PORT: String(pcPort),
      RIKKAHUB_PC_DATA_DIR: tempDir,
      BROWSER: "none",
      // Disable analytics on smoke-spawned server.
      RIKKAHUB_ANALYTICS: "0",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
}

function startMockProvider() {
  // Note: mock only answers /v1/chat/completions while provider baseUrl omits /v1,
  // intentionally triggering 404 so PC writes a PC-only model_call_error annotation for A-2 export filtering.
  //
  return Bun.serve({
    port: mockPort,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
        const body = req.body;
        if (!body) return new Response("No body", { status: 400 });
        const text = await req.text();
        const parsed = text ? JSON.parse(text) : {};
        const content = "Hi from backup smoke.";
        if (parsed.stream) {
          const payload = JSON.stringify({
            id: "chatcmpl-smoke",
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: { role: "assistant", content } }],
          });
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(`data: ${payload}\n\n`));
              controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
              controller.close();
            },
          });
          return new Response(stream, {
            headers: { "Content-Type": "text/event-stream" },
          });
        }
        return Response.json({
          id: "chatcmpl-smoke",
          choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
}

async function waitForHealth(timeoutMs = 15_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) return;
    } catch {
      // Server still starting
    }
    await Bun.sleep(200);
  }
  throw new Error("PC server did not become healthy");
}

async function api(path: string, init: RequestInit = {}) {
  const isJson = init.body && typeof init.body === "string";
  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      ...(isJson ? { "Content-Type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
  });
  const text = await response.text();
  let body: any = undefined;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  if (!response.ok) {
    throw new Error(`API ${path} failed: ${response.status} ${text.slice(0, 500)}`);
  }
  return body;
}

function apiJson(path: string, body: AnyRecord) {
  return api(path, { method: "POST", body: JSON.stringify(body) });
}

async function seedState() {
  const settings: AnyRecord = await api("/api/settings");
  const assistant = settings.assistants[0];
  assert(assistant, "Default assistant not found");

  // Add an OpenAI-compatible provider pointing to the mock server
  await apiJson("/api/settings/provider", {
    id: PROVIDER_ID,
    name: "Smoke Provider",
    type: "openai",
    enabled: true,
    baseUrl: mockBaseUrl,
    apiKey: "smoke-api-key",
    chatCompletionsPath: "/chat/completions",
    useResponseApi: false,
    models: [
      {
        id: MODEL_ID,
        modelId: MODEL_ID,
        displayName: "Smoke Model",
        type: "CHAT",
        inputModalities: ["TEXT"],
        outputModalities: ["TEXT"],
        abilities: [],
        tools: [],
      },
    ],
  });

  // H-1/A-1: upload avatar and configure simplified preset message; export asserts Android contract.
  const avatarForm = new FormData();
  // Bytes must differ from conversation attachment (export deduplicates by sha256).
  avatarForm.append("files", new File([Buffer.concat([Buffer.from(TINY_PNG_BASE64, "base64"), Buffer.from("avatar-variant")])], "smoke-avatar.png", { type: "image/png" }));
  const avatarResponse = await fetch(`${baseUrl}/api/files/upload`, { method: "POST", body: avatarForm });
  assert(avatarResponse.ok, `Avatar upload failed: ${avatarResponse.status}`);
  const avatarUrl = ((await avatarResponse.json()) as AnyRecord).files?.[0]?.url as string;
  assert(/^\/api\/files\/\d+\/content$/.test(avatarUrl ?? ""), `Avatar upload did not return PC URL: ${avatarUrl}`);

  // Bind default assistant to mock model, rename, attach avatar and simplified preset message
  await apiJson("/api/settings/assistant/detail", {
    ...assistant,
    name: ASSISTANT_NAME,
    chatModelId: MODEL_ID,
    systemPrompt: "You are an assistant for backup round-trip testing.",
    avatar: { type: "url", url: avatarUrl },
    useAssistantAvatar: true,
    presetMessages: [{ role: "USER", content: PRESET_MESSAGE_TEXT }],
  });

  // S-1 regression: custom_js is a valid Android search service type and must be preserved in settings.json.
  await apiJson("/api/settings/search/service/detail", {
    id: CUSTOM_JS_SERVICE_ID,
    type: "custom_js",
    name: "Smoke Custom JS",
    searchScript: "return []",
  });

  await apiJson("/api/settings/display", { userNickname: NICKNAME });
  await apiJson("/api/settings/memory-settings", { globalEnabled: true, writeStrategy: "ask" });
  await apiJson("/api/memory/global", { content: MEMORY_CONTENT });

  // Upload an attachment and reference it in a message (end-to-end dedup/URL rewrite/restore)
  const uploadForm = new FormData();
  uploadForm.append("files", new File([Buffer.from(TINY_PNG_BASE64, "base64")], "smoke-att.png", { type: "image/png" }));
  const uploadResponse = await fetch(`${baseUrl}/api/files/upload`, { method: "POST", body: uploadForm });
  assert(uploadResponse.ok, `Attachment upload failed: ${uploadResponse.status}`);
  const uploadData = (await uploadResponse.json()) as AnyRecord;
  const attachmentId = uploadData.files?.[0]?.id;
  assert(Number.isFinite(attachmentId), "Attachment upload did not return id");

  // B6-1a: create folder workspace before sending first message so conversation binds to it.
  //
  //
  const folderRoot = join(workDir, "smoke-workspace-root");
  mkdirSync(folderRoot, { recursive: true });
  const wsResp: AnyRecord = await api("/api/workspaces", {
    method: "POST",
    body: JSON.stringify({ type: "folder", name: "Smoke Workspace", root: folderRoot }),
  });
  const boundWorkspaceId = wsResp?.workspace?.id;
  assert(typeof boundWorkspaceId === "string", `Workspace creation failed: ${JSON.stringify(wsResp)}`);

  // Send a user message with attachment to create conversation and bind workspace
  await apiJson(`/api/conversations/${CONVERSATION_ID}/messages`, {
    workspaceId: boundWorkspaceId,
    parts: [
      { type: "image", url: `/api/files/${attachmentId}/content` },
      { type: "text", text: "hello" },
    ],
  });

  // Wait for generation to finish (mock returns immediately)
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const conversation: AnyRecord = await api(`/api/conversations/${CONVERSATION_ID}`);
    const hasAssistant = conversation.messages?.some((node: AnyRecord) =>
      node.messages?.some((m: AnyRecord) => m.role === "ASSISTANT")
    );
    if (hasAssistant) break;
    await Bun.sleep(200);
  }

  // Lock A-2 precondition: failed generation must write model_call_error annotation.
  //
  let annotationSeen = false;
  const annotationDeadline = Date.now() + 10_000;
  while (Date.now() < annotationDeadline) {
    const seeded: AnyRecord = await api(`/api/conversations/${CONVERSATION_ID}`);
    if (JSON.stringify(seeded).includes("model_call_error")) { annotationSeen = true; break; }
    await Bun.sleep(200);
  }
  assert(annotationSeen, "Expected model_call_error annotation did not appear");

  return { assistantId: assistant.id, workspaceId: boundWorkspaceId, folderRoot };
}

async function exportBackupZip(): Promise<string> {
  const response = await fetch(`${baseUrl}/api/data/export`);
  assert(response.ok, `export failed: ${response.status}`);
  const arrayBuffer = await response.arrayBuffer();
  const filename = response.headers.get("X-Export-Filename") ?? `rikkahub-backup-${Date.now()}.zip`;
  const zipPath = join(tempDir, filename);
  await Bun.write(zipPath, new Uint8Array(arrayBuffer));
  return zipPath;
}

function extractZip(zipPath: string, outDir: string) {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  if (platform() === "win32") {
    const ps = `
      Add-Type -AssemblyName System.IO.Compression.FileSystem;
      [System.IO.Compression.ZipFile]::ExtractToDirectory('${zipPath.replace(/'/g, "''")}', '${outDir.replace(/'/g, "''")}');
    `;
    const result = spawnSync("powershell", ["-Command", ps], { encoding: "utf8" });
    assert(result.status === 0, `ZipFile.ExtractToDirectory failed: ${result.stderr}`);
  } else {
    const result = spawnSync("unzip", ["-q", "-o", zipPath, "-d", outDir], { encoding: "utf8" });
    assert(result.status === 0, `unzip failed: ${result.stderr}`);
  }
}

// Repackage selected entries from extracted dir into a zip for dump-only / settings-only tests.
function repackagePcZip(extractDir: string, outPath: string, entries: string[]) {
  rmSync(outPath, { force: true });
  const stage = join(tempDir, `pc-repack-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  for (const entry of entries) {
    const src = join(extractDir, entry);
    if (!existsSync(src)) continue;
    cpSync(src, join(stage, entry), { recursive: true });
  }
  if (platform() === "win32") {
    const ps = `
      Add-Type -AssemblyName System.IO.Compression.FileSystem;
      [System.IO.Compression.ZipFile]::CreateFromDirectory('${stage.replace(/'/g, "''")}', '${outPath.replace(/'/g, "''")}');
    `;
    const result = spawnSync("powershell", ["-Command", ps], { encoding: "utf8" });
    assert(result.status === 0, `repackagePcZip failed: ${result.stderr}`);
  } else {
    const result = spawnSync("zip", ["-q", "-r", outPath, "."], { cwd: stage, encoding: "utf8" });
    assert(result.status === 0, `repackagePcZip zip failed: ${result.stderr}`);
  }
}

function repackageAndroidZip(extractDir: string, outPath: string) {
  rmSync(outPath, { force: true });
  if (platform() === "win32") {
    const workDir = join(tempDir, `android-repack-${Date.now()}`);
    rmSync(workDir, { recursive: true, force: true });
    mkdirSync(workDir, { recursive: true });
    cpSync(join(extractDir, "settings.json"), join(workDir, "settings.json"));
    cpSync(join(extractDir, "rikka_hub.db"), join(workDir, "rikka_hub.db"));
    if (existsSync(join(extractDir, "upload"))) {
      cpSync(join(extractDir, "upload"), join(workDir, "upload"), { recursive: true });
    }
    const ps = `
      Add-Type -AssemblyName System.IO.Compression.FileSystem;
      [System.IO.Compression.ZipFile]::CreateFromDirectory('${workDir.replace(/'/g, "''")}', '${outPath.replace(/'/g, "''")}');
    `;
    const result = spawnSync("powershell", ["-Command", ps], { encoding: "utf8" });
    assert(result.status === 0, `ZipFile.CreateFromDirectory failed: ${result.stderr}`);
  } else {
    const entries = ["settings.json", "rikka_hub.db"];
    if (existsSync(join(extractDir, "upload"))) entries.push("upload");
    const result = spawnSync("zip", ["-q", "-r", outPath, ...entries], { cwd: extractDir, encoding: "utf8" });
    assert(result.status === 0, `zip failed: ${result.stderr}`);
  }
}

async function importZip(zipPath: string) {
  const file = Bun.file(zipPath);
  const response = await fetch(`${baseUrl}/api/data/import`, {
    method: "POST",
    headers: {
      "Content-Type": "application/zip",
      "X-Filename": zipPath.split(/[\\/]/).pop() ?? "backup.zip",
    },
    body: file,
  });
  const text = await response.text();
  assert(response.ok, `import failed: ${response.status} ${text.slice(0, 500)}`);
  return JSON.parse(text);
}

// Verify attachment integrity after restore: /api/files/<id>/content readable and state.files count exact.
//
async function verifyAttachmentIntegrity(expectedCount: number, label: string) {
  const conversation: AnyRecord = await api(`/api/conversations/${CONVERSATION_ID}`);
  const refs = [...JSON.stringify(conversation).matchAll(/\/api\/files\/(\d+)\/content/g)].map((m) => Number(m[1]));
  assert(refs.length > 0, `${label}: restored conversation missing attachment refs`);
  for (const id of new Set(refs)) {
    const res = await fetch(`${baseUrl}/api/files/${id}/content`);
    assert(res.ok, `${label}: attachment /api/files/${id}/content unreadable (${res.status})`);
  }
  const deadline = Date.now() + 10_000;
  let actual = -1;
  while (Date.now() < deadline) {
    try {
      const stateJson = JSON.parse(readFileSync(join(tempDir, "state.json"), "utf8"));
      actual = Array.isArray(stateJson.files) ? stateJson.files.length : -1;
      if (actual === expectedCount) return;
    } catch { /* state.json being written, retry */ }
    await Bun.sleep(300);
  }
  assert(false, `${label}: expected ${expectedCount} state.files entries, got ${actual}`);
}

async function verifyRestoredState(opts: { expectCustomJs?: boolean } = {}) {
  const settings: AnyRecord = await api("/api/settings");
  assert(settings.assistants?.some((a: AnyRecord) => a.name === ASSISTANT_NAME), "Assistant not restored");
  const restoredAssistant = (settings.assistants as AnyRecord[]).find((a) => a.name === ASSISTANT_NAME)!;
  // H-1: restored avatar must be a readable PC /api/files/<id>/content URL.
  const restoredAvatar = String(restoredAssistant.avatar?.url ?? "");
  assert(/^\/api\/files\/\d+\/content$/.test(restoredAvatar), `Restored avatar is not a PC URL: ${restoredAvatar}`);
  const avatarRes = await fetch(`${baseUrl}${restoredAvatar}`);
  assert(avatarRes.ok, `Restored avatar unreadable (${avatarRes.status}): ${restoredAvatar}`);
  // A-1: preset message survives round-trip.
  assert(JSON.stringify(restoredAssistant.presetMessages ?? []).includes(PRESET_MESSAGE_TEXT), "Preset message lost in round-trip");
  if (opts.expectCustomJs) {
    // S-1: custom_js must survive all import paths.
    assert((settings.searchServices as AnyRecord[])?.some((svc) => svc.type === "custom_js" && svc.id === CUSTOM_JS_SERVICE_ID), "custom_js search service lost in PC->PC round-trip");
  }
  assert(settings.displaySetting?.userNickname === NICKNAME, "Display settings not restored");
  assert(settings.memorySettings?.globalEnabled === true, "Memory settings not restored");

  const memories: AnyRecord = await api("/api/memory/global");
  assert(memories.memories?.some((m: AnyRecord) => m.content === MEMORY_CONTENT), "Global memory not restored");

  const conversation: AnyRecord = await api(`/api/conversations/${CONVERSATION_ID}`);
  assert(conversation, "Conversation not restored");
  const hasAssistant = conversation.messages?.some((node: AnyRecord) =>
    node.messages?.some((m: AnyRecord) => m.role === "ASSISTANT")
  );
  assert(hasAssistant, "Assistant reply not restored");
}

async function main() {
  rmSync(tempDir, { recursive: true, force: true });
  rmSync(workDir, { recursive: true, force: true });
  mkdirSync(tempDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  // T-1: first export must use vendored Android schema (verified via room identity hash below).
  //

  const mock = startMockProvider();
  let pc = spawnPcServer();
  let stdout = "";
  let stderr = "";
  pc.stdout.pipeTo(new WritableStream({ write: (chunk) => { stdout += new TextDecoder().decode(chunk); } })).catch((): undefined => undefined);
  pc.stderr.pipeTo(new WritableStream({ write: (chunk) => { stderr += new TextDecoder().decode(chunk); } })).catch((): undefined => undefined);

  try {
    await waitForHealth();
    console.log("[backup-smoke] Server started");

    const seedInfo = await seedState();
    console.log("[backup-smoke] Seeded test state (with conversation)");

    // 1. Export PC -> zip into workDir so clearing tempDir does not delete it
    const exportedZipPath = await exportBackupZip();
    const savedZipPath = join(workDir, "pc-backup.zip");
    cpSync(exportedZipPath, savedZipPath);
    console.log(`[backup-smoke] Exported PC backup: ${savedZipPath}`);

    // 2. Verify zip contains Android-compatible files
    const extractDir = join(workDir, "extracted");
    extractZip(savedZipPath, extractDir);
    assert(existsSync(join(extractDir, "settings.json")), "Backup zip missing settings.json");
    assert(existsSync(join(extractDir, "rikka_hub.db")), "Backup zip missing rikka_hub.db (Android DB)");
    assert(existsSync(join(extractDir, "pc-backup.json")), "Backup zip missing pc-backup.json");
    assert(existsSync(join(extractDir, "pc_conversations.db")), "Backup zip missing pc_conversations.db");
    {
      // B6-1a: format 2 dump must include pc_workspace table with seeded workspace row.
      const { Database } = require("bun:sqlite");
      const dump = new Database(join(extractDir, "pc_conversations.db"), { readonly: true });
      const fmt = (dump.query("SELECT value FROM pc_dump_meta WHERE key='format'").get() as AnyRecord)?.value;
      assert(fmt === "2", `pc_dump_meta.format should be 2, got ${fmt}`);
      const wsRows = dump.query("SELECT id, name, type, permission_preset FROM pc_workspace").all() as AnyRecord[];
      dump.close();
      const wsRow = wsRows.find((w) => w.id === seedInfo.workspaceId);
      assert(wsRow, `pc dump missing pc_workspace row for ${seedInfo.workspaceId}`);
      assert(wsRow.type === "folder" && wsRow.name === "Smoke Workspace", `pc_workspace row mismatch: ${JSON.stringify(wsRow)}`);
      // Conversation row must also carry workspace_id in dump.
      const dump2 = new Database(join(extractDir, "pc_conversations.db"), { readonly: true });
      const convRow = dump2.query("SELECT workspace_id FROM pc_conversation WHERE id = ?").get(CONVERSATION_ID) as AnyRecord;
      dump2.close();
      assert(convRow?.workspace_id === seedInfo.workspaceId, `dump conversation workspace_id mismatch: ${convRow?.workspace_id}`);
    }
    const uploadEntries = readdirSync(join(extractDir, "upload"));
    assert(uploadEntries.length === 2, `upload/ should have 2 files (attachment + avatar), got ${uploadEntries.length}: ${uploadEntries.join(",")}`);
    {
      // Exported Android DB must rewrite PC attachment URLs to Android upload URIs
      const { Database } = require("bun:sqlite");
      const rk = new Database(join(extractDir, "rikka_hub.db"), { readonly: true });
      const nodeJson = (rk.query("SELECT messages FROM message_node").all() as { messages: string }[]).map((r) => r.messages).join("");
      rk.close();
      assert(!nodeJson.includes("/api/files/"), "rikka_hub.db still contains PC attachment URLs");
      assert(nodeJson.includes("file:///data/user/0/me.rerere.rikkahub/files/upload/"), "rikka_hub.db missing Android attachment URI");
    }
    {
      // Z-1: zip entry names must use forward slashes without ./ prefix.
      //
      const entryNames = listZipEntryNames(savedZipPath);
      for (const name of entryNames) {
        assert(!name.includes("\\"), `zip entry contains backslash: ${name}`);
        assert(!name.startsWith("./"), `zip entry has ./ prefix: ${name}`);
      }
      assert(entryNames.some((n) => n.startsWith("upload/") && !n.endsWith("/")), "zip missing upload/ entry");
    }
    {
      // A-1/S-1/H-1: Android contract for settings.json.
      const settingsText = readFileSync(join(extractDir, "settings.json"), "utf8");
      const exported = JSON.parse(settingsText) as AnyRecord;
      // S-1: custom_js must not be filtered out on export.
      const exportedServices = (JSON.parse(settingsText).searchServices ?? []) as AnyRecord[];
      assert(exportedServices.some((svc) => svc.type === "custom_js" && svc.id === CUSTOM_JS_SERVICE_ID), "custom_js search service missing from exported settings.json");
      assert(!settingsText.includes("/api/files/"), "settings.json still contains PC attachment URLs");
      const exportedAssistant = (exported.assistants as AnyRecord[]).find((a) => a.name === ASSISTANT_NAME);
      assert(exportedAssistant, "settings.json missing test assistant");
      const preset = (exportedAssistant.presetMessages as AnyRecord[])?.[0];
      assert(Array.isArray(preset?.parts) && preset.parts[0]?.text === PRESET_MESSAGE_TEXT, "Preset message not converted to Android UIMessage shape");
      assert(!("content" in (preset ?? {})), "Preset message still has PC simplified content key");
      const avatarOut = String(exportedAssistant.avatar?.url ?? "");
      assert(avatarOut.startsWith("file:///data/user/0/me.rerere.rikkahub/files/upload/"), `Assistant avatar not rewritten to Android URI: ${avatarOut}`);
    }
    {
      // T-1/E-1: rikka_hub.db must use vendored schema v24 with valid UUID message IDs.
      //
      const { Database } = require("bun:sqlite");
      const rk = new Database(join(extractDir, "rikka_hub.db"), { readonly: true });
      const identity = rk.query("SELECT identity_hash FROM room_master_table WHERE id = 42").get() as AnyRecord;
      assert(identity?.identity_hash === (androidSchemaV24 as AnyRecord).database.identityHash, `rikka_hub.db identity hash mismatch: ${identity?.identity_hash}`);
      const uv = (rk.query("PRAGMA user_version").get() as AnyRecord)?.user_version;
      assert(uv === (androidSchemaV24 as AnyRecord).database.version, `rikka_hub.db user_version should be v${(androidSchemaV24 as AnyRecord).database.version}, got ${uv}`);
      const nodeRows = rk.query("SELECT messages FROM message_node").all() as { messages: string }[];
      rk.close();
      assert(nodeRows.length > 0, "rikka_hub.db has no message nodes");
      for (const row of nodeRows) {
        for (const m of JSON.parse(row.messages) as AnyRecord[]) {
          assert(typeof m.id === "string" && /^[0-9a-fA-F-]{36}$/.test(m.id), `Invalid message id: ${JSON.stringify(m.id)}`);
          assert(Array.isArray(m.annotations) && m.annotations.every((a: AnyRecord) => a?.type !== "model_call_error"), "Message still contains model_call_error annotation");
        }
      }
    }
    console.log("[backup-smoke] Zip structure verified (pc dump, attachment dedup, Android URLs, Z-1 names, settings contract, DB)");

    // 3. PC -> zip -> PC: clear data and re-import the same zip
    pc.kill();
    await pc.exited.catch((): undefined => undefined);
    rmSync(tempDir, { recursive: true, force: true });
    mkdirSync(tempDir, { recursive: true });

    pc = spawnPcServer();
    pc.stdout.pipeTo(new WritableStream({ write: (chunk) => { stdout += new TextDecoder().decode(chunk); } })).catch((): undefined => undefined);
    pc.stderr.pipeTo(new WritableStream({ write: (chunk) => { stderr += new TextDecoder().decode(chunk); } })).catch((): undefined => undefined);
    await waitForHealth();

    const pcImportResult = await importZip(savedZipPath);
    assert(pcImportResult.source === "android-zip" || pcImportResult.source === "pc-zip", `Unknown import source: ${pcImportResult.source}`);
    console.log(`[backup-smoke] PC->zip->PC import source: ${pcImportResult.source}`);
    await verifyRestoredState({ expectCustomJs: true });
    await verifyAttachmentIntegrity(2, "PC→zip→PC");
    {
      // B6-1a: workspace entity and conversation binding restored via dump.
      const wsList: AnyRecord = await api("/api/workspaces");
      const restored = (wsList.workspaces as AnyRecord[])?.find((w) => w.id === seedInfo.workspaceId);
      assert(restored, `Workspace entity lost after PC->PC restore (${seedInfo.workspaceId})`);
      assert(restored.name === "Smoke Workspace" && restored.type === "folder", `Restored workspace mismatch: ${JSON.stringify(restored)}`);
      assert(restored.status === "ready", `Expected workspace status ready, got ${restored.status}`);
      const convAfter: AnyRecord = await api(`/api/conversations/${CONVERSATION_ID}`);
      assert(convAfter?.workspaceId === seedInfo.workspaceId, `Conversation workspaceId not restored: ${convAfter?.workspaceId}`);
      console.log("[backup-smoke] B6-1a workspace dump round-trip verified");
    }
    console.log("[backup-smoke] PC->zip->PC state verified (with attachments)");

    // 4. PC -> Android DB -> PC: repackage settings.json + rikka_hub.db as Android zip and re-import
    pc.kill();
    await pc.exited.catch((): undefined => undefined);
    rmSync(tempDir, { recursive: true, force: true });
    mkdirSync(tempDir, { recursive: true });

    const androidZipPath = join(workDir, "android-roundtrip.zip");
    repackageAndroidZip(extractDir, androidZipPath);
    assert(existsSync(androidZipPath), "Failed to repackage Android zip");
    console.log("[backup-smoke] Repackaged Android zip");

    pc = spawnPcServer();
    pc.stdout.pipeTo(new WritableStream({ write: (chunk) => { stdout += new TextDecoder().decode(chunk); } })).catch((): undefined => undefined);
    pc.stderr.pipeTo(new WritableStream({ write: (chunk) => { stderr += new TextDecoder().decode(chunk); } })).catch((): undefined => undefined);
    await waitForHealth();

    const androidImportResult = await importZip(androidZipPath);
    assert(androidImportResult.source === "android-zip", `Unexpected Android zip import source: ${androidImportResult.source}`);
    console.log(`[backup-smoke] PC->Android DB->PC import source: ${androidImportResult.source}`);
    await verifyRestoredState({ expectCustomJs: true });
    await verifyAttachmentIntegrity(2, "PC→Android DB→PC");
    console.log("[backup-smoke] PC->Android DB->PC state verified (with attachments)");

    // 4b. Re-importing same Android zip must deduplicate attachments
    await importZip(androidZipPath);
    await verifyAttachmentIntegrity(2, "Android zip re-import");
    console.log("[backup-smoke] Android zip re-import attachment dedup verified");

    // 5. dump-only restore: without rikka_hub.db, PC native dump still restores completely
    pc.kill();
    await pc.exited.catch((): undefined => undefined);
    rmSync(tempDir, { recursive: true, force: true });
    mkdirSync(tempDir, { recursive: true });
    pc = spawnPcServer();
    pc.stdout.pipeTo(new WritableStream({ write: (chunk) => { stdout += new TextDecoder().decode(chunk); } })).catch((): undefined => undefined);
    pc.stderr.pipeTo(new WritableStream({ write: (chunk) => { stderr += new TextDecoder().decode(chunk); } })).catch((): undefined => undefined);
    await waitForHealth();
    const dumpOnlyZip = join(workDir, "pc-dump-only.zip");
    repackagePcZip(extractDir, dumpOnlyZip, ["settings.json", "pc-backup.json", "pc_conversations.db", "upload"]);
    await importZip(dumpOnlyZip);
    await verifyRestoredState({ expectCustomJs: true });
    await verifyAttachmentIntegrity(2, "dump-only");
    console.log("[backup-smoke] dump-only restore verified");

    // 6. settings-only fallback: zip with neither DB must preserve existing conversations (P0-1 regression)
    repackagePcZip(extractDir, join(workDir, "pc-settings-only.zip"), ["settings.json", "pc-backup.json"]);
    await importZip(join(workDir, "pc-settings-only.zip"));
    const convAfterSettingsOnly: AnyRecord = await api(`/api/conversations/${CONVERSATION_ID}`);
    const stillHasMessages = convAfterSettingsOnly?.messages?.some((node: AnyRecord) =>
      node.messages?.some((m: AnyRecord) => m.role === "ASSISTANT")
    );
    assert(stillHasMessages, "settings-only import wiped existing conversations (P0-1 regression!)");
    console.log("[backup-smoke] settings-only fallback verified (existing conversations preserved)");

    console.log(JSON.stringify({ ok: true, dataDir: tempDir }, null, 2));
  } catch (err) {
    console.error("[backup-smoke] Failed:", err instanceof Error ? err.message : String(err));
    if (stdout.trim()) console.error("[stdout]", stdout.slice(-2000));
    if (stderr.trim()) console.error("[stderr]", stderr.slice(-2000));
    process.exitCode = 1;
    throw err;
  } finally {
    pc.kill();
    await pc.exited.catch((): undefined => undefined);
    mock.stop(true);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
