// api/handlers/memory.ts — Memory routes (pending, global, batch, settings/memory-settings; pushes via /api/events)
// Rule: moved verbatim from server.ts routeApi(); memory domain contract (MemorySnapshot, pending queue) is frozen.

import { saveState, state } from "../../persistence/json-store";
import { memoryStore } from "../../memory/index";
import { error, json, readJson } from "../request";
import { broadcastMemoryUpdate, broadcastSettings } from "../sse";
import { invalidateContextSnapshots } from "../../inference-engine/context-snapshots";
import { updateSettings } from "../../app-config";

export async function handleMemoryRoutes(request: Request, _url: URL, path: string): Promise<Response | null> {
  // ===== memory routes (1.3.2) =====
  // Memory snapshot pushes are merged into the /api/events channel (memory event).
  if (path === "memory/pending" && request.method === "GET") {
    return json({ pending: memoryStore.getPending() });
  }
  // batch must precede the :pendingId regex (otherwise "batch" matches as a pendingId)
  if (path === "memory/pending/batch" && request.method === "POST") {
    const body = await readJson<{ items?: Array<{ pendingId: string; action: "global" | "assistant" | "discard"; content?: string }> }>(request);
    if (!Array.isArray(body?.items)) return error("items array is required", 400);
    const results = await memoryStore.resolvePendingBatch(body.items);
    invalidateContextSnapshots();
    broadcastMemoryUpdate();
    return json({ status: "ok", results });
  }
  {
    const pendingResolve = path.match(/^memory\/pending\/([^/]+)$/);
    if (pendingResolve && request.method === "POST") {
      const body = await readJson<{ action?: string; content?: string }>(request);
      const pendingId = decodeURIComponent(pendingResolve[1]);
      const action = String(body.action ?? "");
      if (action !== "global" && action !== "assistant" && action !== "discard") {
        return error("action must be one of global/assistant/discard", 400);
      }
      const result = await memoryStore.resolvePending(pendingId, action, body.content);
      if (!result.resolved) return error(`Pending ${pendingId} not found`, 404);
      invalidateContextSnapshots();
      broadcastMemoryUpdate();
      return json({ status: "ok", memory: result.memory });
    }
  }
  if (path === "settings/memory-settings" && request.method === "POST") {
    const body = await readJson<{ globalEnabled?: boolean; writeStrategy?: string }>(request);
    const ms = { ...state.settings.memorySettings };
    if (typeof body.globalEnabled === "boolean") ms.globalEnabled = body.globalEnabled;
    const ws = String(body.writeStrategy ?? "");
    if (ws === "ask" || ws === "always_assistant" || ws === "always_global" || ws === "readonly") {
      ms.writeStrategy = ws;
    }
    // M3 conflicting-option guard: always_global is meaningless when globalEnabled=false -> downgrade to ask
    // (disabled in UI as well; server-side fallback prevents bypass)
    if (!ms.globalEnabled && ms.writeStrategy === "always_global") {
      ms.writeStrategy = "ask";
    }
    updateSettings({ ...state.settings, memorySettings: ms });
    saveState();
    broadcastSettings();
    broadcastMemoryUpdate();
    return json({ status: "ok", memorySettings: ms });
  }
  // ===== Memory CRUD (Phase 4 UI) =====
  // Global memory: GET list / POST create or edit {id,content} / DELETE :id
  if (path === "memory/global" && request.method === "GET") {
    return json({ memories: memoryStore.getGlobalMemories() });
  }
  if (path === "memory/global" && request.method === "POST") {
    const body = await readJson<{ id?: number; content?: string }>(request);
    const content = String(body.content ?? "").trim();
    if (!content) return error("content is required", 400);
    const memory = Number.isInteger(Number(body.id)) && Number(body.id) > 0
      ? memoryStore.updateMemory(Number(body.id), content)
      : memoryStore.addMemory({ scope: "global", content, source: "manual" });
    invalidateContextSnapshots();
    broadcastMemoryUpdate();
    return json({ status: "ok", memory });
  }
  {
    const m = path.match(/^memory\/global\/(\d+)$/);
    if (m && request.method === "DELETE") {
      const memoryId = Number(m[1]);
      if (!memoryStore.deleteMemory(memoryId)) return error(`Memory record #${memoryId} not found`, 404);
      invalidateContextSnapshots();
      broadcastMemoryUpdate();
      return json({ status: "deleted" });
    }
  }
  // Assistant memory: GET :assistantId list / POST :assistantId create or edit / DELETE :assistantId/:id
  {
    const m = path.match(/^memory\/assistant\/([^/]+)$/);
    if (m && request.method === "GET") {
      return json({ memories: memoryStore.getAssistantMemories(decodeURIComponent(m[1])) });
    }
    if (m && request.method === "POST") {
      const assistantId = decodeURIComponent(m[1]);
      const body = await readJson<{ id?: number; content?: string }>(request);
      const content = String(body.content ?? "").trim();
      if (!content) return error("content is required", 400);
      const memory = Number.isInteger(Number(body.id)) && Number(body.id) > 0
        ? memoryStore.updateMemory(Number(body.id), content)
        : memoryStore.addMemory({ scope: "assistant", assistantId, content, source: "manual" });
      invalidateContextSnapshots();
      broadcastMemoryUpdate();
      return json({ status: "ok", memory });
    }
  }
  {
    const m = path.match(/^memory\/assistant\/([^/]+)\/(\d+)$/);
    if (m && request.method === "DELETE") {
      const memoryId = Number(m[2]);
      if (!memoryStore.deleteMemory(memoryId)) return error(`Memory record #${memoryId} not found`, 404);
      invalidateContextSnapshots();
      broadcastMemoryUpdate();
      return json({ status: "deleted" });
    }
  }
  // Batch edit (full replace with schema validation + .bak backup, §9.3). Returns 400 on validation failure without persisting.
  if (path === "memory/batch/global" && request.method === "POST") {
    const body = await readJson<{ memories?: unknown }>(request);
    try {
      memoryStore.replaceGlobalMemories(body.memories);
    } catch (err) {
      return error(String(err instanceof Error ? err.message : String(err)), 400);
    }
    invalidateContextSnapshots();
    broadcastMemoryUpdate();
    return json({ status: "ok" });
  }
  if (path === "memory/batch/assistant" && request.method === "POST") {
    const body = await readJson<{ assistants?: unknown }>(request);
    try {
      memoryStore.replaceAssistantGroups(body.assistants);
    } catch (err) {
      return error(String(err instanceof Error ? err.message : String(err)), 400);
    }
    invalidateContextSnapshots();
    broadcastMemoryUpdate();
    return json({ status: "ok" });
  }
  return null;
}
