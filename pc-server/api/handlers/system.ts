// api/handlers/system.ts — System routes (health/ai-icon/fonts, context-limit/prompt-optimize, logs/stats/sponsors)
// Discipline: moved from server.ts routeApi(); helper imports from ../../server to be consolidated.

import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { customFontsDir, dataDir } from "../../foundation/paths";
import { saveState, state } from "../../persistence/json-store";
import { APP_VERSION } from "../../updates/index";
import { loadModelsDev, modelsDevCache } from "../../inference-engine/providers";
import { findModel } from "../../model-providers";
import { activeLoginEvents } from "../../model-providers/auth";
import { contextWindowFor } from "../../model-providers/model-limits";
import { error, json, readJson } from "../request";
import { isLoopbackRequest } from "../net-context";
import { stripAuthSecrets } from "../auth";
import { appClients, mcpHealthSnapshotFrame, openSse } from "../sse";
import { memoryStore } from "../../memory/index";
import { recentAppErrors } from "../../observability/app-errors";
import { computeStats } from "../../conversations/stats";
import { getConversation } from "../../conversations";
import { DEFAULT_PROMPT_OPTIMIZE_PROMPT, PROMPT_OPTIMIZE_OUTPUT_TOKENS } from "../../app-config/prompts";
import { markUiActivity } from "../../app-config/analytics";
import { conversationModelIdFor, fetchAuxiliaryText, modelExists } from "../../conversations/auxiliary";
import { readGlobalAgentsFile, writeGlobalAgentsFile } from "../../agents/global-agents";
import { serveAIIcon } from "../../assets/icons";
import { FONT_EXTENSIONS_SET, FONT_MIME, MAX_FONT_BYTES, fontCssName, fontExtension, isBareFileName, isFontFile, listBuiltinFonts, listCustomFonts, listSystemFonts, makeBundledFontEntry, resolveFontFile } from "../../assets/fonts";

export async function handleSystemRoutes(request: Request, url: URL, path: string): Promise<Response | null> {
  // 4-6: Do not expose absolute dataDir path on unauthenticated health endpoint.
  if (path === "health") return json({ ok: true, version: APP_VERSION });
  // UI activity beacon: frontend reports focused active duration for analytics.
  if (path === "activity" && request.method === "POST") {
    // C3: Clamp and accumulate focused ms from fire-and-forget beacon; malformed body defaults to 0.
    const body = await readJson<{ ms?: number }>(request).catch(() => ({}) as { ms?: number });
    markUiActivity(Number(body?.ms ?? 0));
    return json({ ok: true });
  }
  // Unified app SSE channel (settings/memories/errors/invalidation). Sends full snapshots on connect
  // with stripAuthSecrets applied to settings.
  if (path === "events") {
    return openSse(
      () => [
        ["settings", stripAuthSecrets(state.settings)],
        ["memory", memoryStore.getSnapshot()],
        ["app_errors_snapshot", { type: "snapshot", errors: recentAppErrors() }],
        ["invalidate", { type: "invalidate", assistantId: state.settings.assistantId, timestamp: Date.now() }],
        mcpHealthSnapshotFrame(),
        // Replay latest frame for any in-progress OAuth login attempts on reconnect.
        ...activeLoginEvents().map((event): [string, object] => ["provider_auth", event]),
      ],
      (controller) => {
        appClients.add(controller);
        return () => appClients.delete(controller);
      },
    );
  }
  // Global workspace instructions (pc-data/AGENTS.md, engine-neutral) applied across all workspaces.
  if (path === "global-agents" && request.method === "GET") {
    return json({ agentsFile: readGlobalAgentsFile() });
  }
  if (path === "global-agents" && request.method === "PUT") {
    try {
      const body = await readJson<{ content?: string }>(request);
      return json({ agentsFile: writeGlobalAgentsFile(String(body.content ?? "")) });
    } catch (err) {
      return error(err instanceof Error ? err.message : "AGENTS.md operation failed", 400);
    }
  }
  // 'Open in browser' for code blocks (desktop shell): write temp file under dataDir/tmp and open via OS default app.
  if (path === "code-preview/open" && request.method === "POST") {
    const body = await readJson<{ content?: string; language?: string }>(request);
    const content = typeof body?.content === "string" ? body.content : "";
    if (!content) return error("Missing content", 400);
    const normalized = String(body?.language ?? "").trim().toLowerCase();
    const ext = normalized === "html" || normalized === "htm" ? "html" : normalized === "svg" ? "svg" : "txt";
    const previewDir = join(dataDir, "tmp", "code-preview");
    mkdirSync(previewDir, { recursive: true });
    // Clean up preview files older than 1 hour.
    const expireBefore = Date.now() - 60 * 60 * 1000;
    for (const name of readdirSync(previewDir)) {
      const stale = join(previewDir, name);
      try {
        if (statSync(stale).mtimeMs < expireBefore) rmSync(stale, { force: true });
      } catch {
        // Ignore racy unlink failure
      }
    }
    const file = join(previewDir, `code-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.${ext}`);
    await Bun.write(file, content);
    const opener =
      process.platform === "win32"
        ? ["cmd", "/c", "start", "", file]
        : process.platform === "darwin"
          ? ["open", file]
          : ["xdg-open", file];
    Bun.spawn(opener, { stdout: "ignore", stderr: "ignore" });
    return json({ ok: true });
  }
  // Save share export to dataDir/exports/ and reveal in OS file manager (loopback desktop only).
  if (path === "exports/save" && request.method === "POST") {
    if (!isLoopbackRequest(request)) return error("Forbidden: this endpoint is loopback-only", 403);
    const body = await readJson<{ content?: string; filename?: string; encoding?: string }>(request);
    const content = typeof body?.content === "string" ? body.content : "";
    if (!content) return error("Missing content", 400);
    // Sanitize filename to safe basename to prevent path traversal.
    const safeName = (typeof body?.filename === "string" ? body.filename : "")
      .replace(/[\u0000-\u001f<>:"/\\|?*]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/[. ]+$/g, "");
    if (!safeName) return error("Invalid filename", 400);
    const isBase64 = body?.encoding === "base64";
    const exportsDir = join(dataDir, "exports");
    mkdirSync(exportsDir, { recursive: true });
    // Append numeric suffix on name collision instead of overwriting.
    let file = join(exportsDir, safeName);
    const dot = safeName.lastIndexOf(".");
    const stem = dot > 0 ? safeName.slice(0, dot) : safeName;
    const ext = dot > 0 ? safeName.slice(dot) : "";
    for (let i = 1; existsSync(file); i++) file = join(exportsDir, `${stem} (${i})${ext}`);
    await Bun.write(file, isBase64 ? Buffer.from(content, "base64") : content);
    return json({ ok: true, path: file, filename: basename(file) });
  }
  if (path === "exports/reveal" && request.method === "POST") {
    if (!isLoopbackRequest(request)) return error("Forbidden: this endpoint is loopback-only", 403);
    const body = await readJson<{ path?: unknown }>(request);
    const target = typeof body?.path === "string" ? body.path : "";
    // Restrict reveal to files inside dataDir/exports/.
    const exportsDir = join(dataDir, "exports");
    if (!target.startsWith(exportsDir) || !existsSync(target)) return error("Invalid path", 400);
    const opener =
      process.platform === "win32"
        ? ["explorer", "/select,", target]
        : process.platform === "darwin"
          ? ["open", "-R", target]
          : ["xdg-open", exportsDir];
    Bun.spawn(opener, { stdout: "ignore", stderr: "ignore" });
    return json({ ok: true });
  }
  if (path === "ai-icon" && request.method === "GET") {
    const name = url.searchParams.get("name")?.trim();
    if (!name) return error("Missing name", 400);
    return serveAIIcon(name);
  }
  // Font catalog: return builtin, custom, and deduplicated system fonts.
  if (path === "fonts/list" && request.method === "GET") {
    const builtin = listBuiltinFonts();
    const custom = listCustomFonts();
    const exclude = new Set<string>();
    for (const entry of [...builtin, ...custom]) exclude.add(entry.cssName.toLowerCase());
    const system = listSystemFonts(exclude);
    return json({ builtin, custom, system });
  }
  const fontServe = path.match(/^fonts\/(builtin|custom)\/(.+)$/);
  if (fontServe && request.method === "GET") {
    const source = fontServe[1] as "builtin" | "custom";
    let fileName: string;
    try { fileName = decodeURIComponent(fontServe[2]); }
    catch { return error("Invalid font name", 400); }
    const target = resolveFontFile(source, fileName);
    if (!target) return error("Font not found", 404);
    return new Response(Bun.file(target), {
      headers: {
        "Content-Type": FONT_MIME[fontExtension(fileName)] ?? "application/octet-stream",
        "Cache-Control": "public, max-age=86400",
      },
    });
  }
  if (path === "fonts/upload" && request.method === "POST") {
    const form = await request.formData();
    const file = form.get("file");
    if (!(file instanceof File)) return error("Missing file", 400);
    const ext = fontExtension(file.name);
    if (!FONT_EXTENSIONS_SET.has(ext)) return error("Unsupported font format (use ttf/otf/woff/woff2)", 400);
    if (file.size > MAX_FONT_BYTES) return error(`Font too large (max ${MAX_FONT_BYTES / 1024 / 1024}MB)`, 413);
    // Sanitize to basename only to prevent path traversal.
    const rawName = fontCssName(file.name) + ext;
    const safeName = rawName.replace(/[\\/\u0000]/g, "_");
    if (!isBareFileName(safeName) || safeName === "." || safeName === "..") return error("Invalid filename", 400);
    mkdirSync(customFontsDir, { recursive: true });
    const target = join(customFontsDir, safeName);
    await Bun.write(target, file);
    console.log(`[fonts] uploaded ${safeName} (${(file.size / 1024).toFixed(1)} KB)`);
    return json({ font: makeBundledFontEntry("custom", safeName) });
  }
  const fontDelete = path.match(/^fonts\/custom\/(.+)$/);
  if (fontDelete && request.method === "DELETE") {
    let fileName: string;
    try { fileName = decodeURIComponent(fontDelete[1]); }
    catch { return error("Invalid font name", 400); }
    if (!isBareFileName(fileName) || !isFontFile(fileName)) return error("Invalid font name", 400);
    const target = join(customFontsDir, fileName);
    if (!existsSync(target)) return error("Font not found", 404);
    rmSync(target, { force: true });
    console.log(`[fonts] deleted ${fileName}`);
    return json({ status: "deleted" });
  }
  if (path === "context-limit" && request.method === "GET") {
    // Look up a model's context window limit from models.dev by endpoint identity.
    const mid = url.searchParams.get("modelId");
    if (!mid) return json({ contextLimit: null });
    // Await models.dev load (deduped in-flight) so null definitively means not found.
    await loadModelsDev();
    if (!modelsDevCache) return json({ contextLimit: null });
    const found = findModel(mid);
    return json({ contextLimit: contextWindowFor(modelsDevCache, found.provider, found.model.modelId) });
  }
  if (path === "prompt/optimize" && request.method === "POST") {
    // Prompt optimization endpoint: sends original prompt (+ optional recent context) to the configured or fallback model.
    const body = await readJson<{ text: string; context?: string; conversationId?: string }>(request);
    const text = String(body.text ?? "").trim();
    if (!text) return error("No text to optimize", 400);
    const conversationId = String(body.conversationId ?? "").trim();
    const conversation = conversationId ? getConversation(conversationId) : undefined;
    if (!modelExists(state.settings.promptOptimizeModelId) && !conversation) {
      return error("No prompt optimization model configured; please select one in Settings -> Models -> Scenario Models", 400);
    }
    // Resolve configured model, falling back to conversation model or global chatModelId.
    const modelId = modelExists(state.settings.promptOptimizeModelId)
      ? state.settings.promptOptimizeModelId
      : conversation
        ? conversationModelIdFor(conversation)
        : state.settings.chatModelId;
    const context = String(body.context ?? "").trim();
    let prompt = String(state.settings.promptOptimizePrompt ?? "").trim() || DEFAULT_PROMPT_OPTIMIZE_PROMPT;
    if (context) {
      // Conditional context: instruct model to use conversation context only when the prompt references it.
      prompt += `\n\n## Conversation Context (for reference only; do not optimize or include this in the output)\n\nBelow are recent turns between the user and AI. Use this context only if the prompt clearly references it; otherwise ignore it and optimize the prompt as a standalone request.\n\n<conversation_context>\n${context}\n</conversation_context>`;
    }
    prompt += `\n\nPlease optimize the following prompt and output only the improved version:\n\n<original_prompt>\n${text}\n</original_prompt>`;
    try {
      // temperature 0.5 balances clarity and fidelity; output tokens capped by internalOutputCap; default reasoning level.
      const optimized = await fetchAuxiliaryText(modelId, prompt, "prompt-optimize", {
        maxTokens: PROMPT_OPTIMIZE_OUTPUT_TOKENS,
        temperature: 0.5,
        // Only attach session identity header when a real conversationId exists.
        ...(conversation ? { conversationId } : {}),
      });
      return json({ text: optimized });
    } catch (err) {
      return error(err instanceof Error ? err.message : String(err), 502);
    }
  }
  if (path === "logs" && request.method === "GET") return json(state.logs);
  if (path === "logs" && request.method === "DELETE") {
    state.logs = [];
    saveState();
    return json({ ok: true });
  }
  if (path === "stats" && request.method === "GET") return json(await computeStats());
  // -- Sponsors list (reserved endpoint for future static JSON data source) --
  //   { userName: string, avatar: string, amount?: string }
  if (path === "sponsors" && request.method === "GET") return json([]);
  return null;
}
