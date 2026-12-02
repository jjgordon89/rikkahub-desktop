// api/handlers/settings.ts — Settings routes (settings GET/stream, display/keybindings, assistant/*, mcp-server/*,
// mode-injection/*, lorebook/*, quick-message/*, search/*, models & provider/*, proxy/port)
// Discipline: moved from server.ts routeApi(); settings data contract is frozen.

import { existsSync } from "node:fs";
import type { Assistant, JsonValue, Provider, ProxyConfig, SearchService } from "../../foundation/types";
import type { Settings } from "../../foundation/types/settings";
import { getStringArray, id, isRecord } from "../../foundation/utils";
import { RUNNING_IN_CONTAINER } from "../../foundation/platform";
import { searchSelectionAfterDelete } from "../../foundation/search-selection";
import { handleSetWebPassword, handleWebAuthStatus, stripAuthSecrets } from "../auth";
import { refreshShellAvailability } from "../../workspace/runtime";
import { shellStatusPayload } from "./workspaces";
import {
  applyEffectiveProxy,
  friendlyRequestError,
  proxyStatusPayload,
  detectSystemProxy,
  detectSystemPacUrl,
  resolveEffectiveProxy,
} from "../../foundation/net";
import { state } from "../../persistence/json-store";
import { defaultAssistant } from "../../assistants/index";
import { firstProviderModel } from "../../model-providers/index";
import { loadModelsDev, modelsDevCache } from "../../inference-engine/providers";
import { backfillModelDisplayNames } from "../../model-providers/display-names";
import { syncMcpServerTools } from "../../tools/mcp";
import { normalizeMcpHeaders } from "../../tools/mcp-headers";
import { clearMcpOAuth, completeMcpOAuth, ensureFreshMcpToken, startMcpOAuth } from "../../tools/mcp-oauth";
import { retryMcpServerNow } from "../../tools/mcp-health";
import { listSkills } from "../../tools/skills";
import { testSearchService } from "../../search/index";
import { callImageGeneration } from "../../media/image-gen";
import { memoryStore } from "../../memory/index";
import { invalidateContextSnapshots } from "../../inference-engine/context-snapshots";
import { addLog } from "../logs";
import { error, json, readJson, sseHeaders } from "../request";
import { broadcastMemoryUpdate, sseFrame } from "../sse";
import { deleteById, reorderByIds, uniqueStrings, upsertById, validateKnownJsonIds } from "../../foundation/utils";
import { normalizePreferredPort, normalizeProxyConfig } from "../../foundation/net";
import { defaultSettings } from "../../app-config/defaults";
import { DEFAULT_COMPRESS_PROMPT, DEFAULT_OCR_PROMPT, DEFAULT_PROMPT_OPTIMIZE_PROMPT, DEFAULT_SUGGESTION_PROMPT, DEFAULT_TITLE_PROMPT, DEFAULT_TRANSLATION_PROMPT } from "../../app-config/prompts";
import { PI_COMPACTION_PROMPT } from "../../pi-engine/compaction-prompt-text";
import { updateSettings } from "../../app-config";
import { analyticsLockedByEnvironment, analyticsStatus, syncAnalyticsFromSettings } from "../../app-config/analytics";
import { markProviderTestResult, providerAuthChanged } from "../../model-providers/checks";
import { endpointFor, fetchProviderBalance, fetchProviderModels, runProviderCheck } from "../../model-providers/checks";
import { cancelLogin, currentLoginEvent, loginInProgress, logoutProvider, resumePrompt, startLogin } from "../../model-providers/auth";

// R5-4: Serialize MCP server writes per id so concurrent detail/sync/delete calls never clobber each other.
// Auth/endpoint fields for search services: shared between detail-save invalidation (R5-3) and in-flight test verification.
const SEARCH_SERVICE_AUTH_FIELDS = ["type", "apiKey", "url", "customUrl", "model", "username", "password", "engines", "mode"] as const;

const mcpServerWriteQueues = new Map<string, Promise<unknown>>();
function withMcpServerWriteLock(serverId: string, task: () => Promise<Response>): Promise<Response> {
  const prev = mcpServerWriteQueues.get(serverId) ?? Promise.resolve();
  const run = prev.then(task, task);
  mcpServerWriteQueues.set(serverId, run.catch(() => { /* error already handled by task/route */ }));
  return run;
}

export interface AssistantInjectionPatch {
  modeInjectionIds?: string[];
  lorebookIds?: string[];
  quickMessageIds?: string[];
}

/** Partial update for assistant injection bindings: only validate and overwrite arrays present in body.
 *  Omitted fields are left untouched; explicit empty arrays clear the binding. */
export function buildAssistantInjectionPatch(
  settings: { modeInjections?: unknown; lorebooks?: unknown; quickMessages?: unknown },
  body: { modeInjectionIds?: unknown; lorebookIds?: unknown; quickMessageIds?: unknown },
): AssistantInjectionPatch {
  const patch: AssistantInjectionPatch = {};
  if (body.modeInjectionIds !== undefined) {
    patch.modeInjectionIds = validateKnownJsonIds(settings.modeInjections, body.modeInjectionIds, "modeInjectionIds");
  }
  if (body.lorebookIds !== undefined) {
    patch.lorebookIds = validateKnownJsonIds(settings.lorebooks, body.lorebookIds, "lorebookIds");
  }
  if (body.quickMessageIds !== undefined) {
    patch.quickMessageIds = validateKnownJsonIds(settings.quickMessages, body.quickMessageIds, "quickMessageIds");
  }
  return patch;
}

export async function handleSettingsRoutes(request: Request, url: URL, path: string): Promise<Response | null> {
  if (path === "settings" && request.method === "GET") return json(stripAuthSecrets(state.settings));
  if (path === "settings/analytics" && request.method === "GET") {
    syncAnalyticsFromSettings(state.settings);
    return json(analyticsStatus());
  }
  if (path === "settings/analytics" && request.method === "POST") {
    if (analyticsLockedByEnvironment()) {
      return error("Analytics is controlled by the RIKKAHUB_ANALYTICS environment variable.", 400);
    }
    const body = await readJson<{ enabled?: boolean }>(request).catch(() => ({} as { enabled?: boolean }));
    if (typeof body.enabled !== "boolean") return error("enabled must be a boolean", 400);
    updateSettings({ ...state.settings, analyticsEnabled: body.enabled });
    syncAnalyticsFromSettings(state.settings);
    return json(analyticsStatus());
  }
  // Read-only native compaction prompts per engine (chat engine uses editable settings.compressPrompt).
  if (path === "settings/engine-compaction-prompts" && request.method === "GET") {
    return json({ engines: [{ engine: "pi", prompt: PI_COMPACTION_PROMPT }] });
  }
  // Settings snapshot push is unified into the /api/events channel (settings event).
  if (path === "settings/display" && request.method === "POST") {
    const body = await readJson<Record<string, JsonValue>>(request);
    updateSettings({ ...state.settings, displaySetting: { ...state.settings.displaySetting, ...body } });
    return json({ status: "ok" });
  }
  // Update a single action's shortcut keys or enabled flag (only default actions accepted).
  if (path === "settings/keybindings" && request.method === "POST") {
    const body = await readJson<{ action: string; keys?: string[]; enabled?: boolean }>(request);
    const defaults = defaultSettings().keybindings;
    // R5-6: Use Object.hasOwn instead of `in` to reject prototype-chain keys like __proto__/constructor.
    if (typeof body.action !== "string" || !Object.hasOwn(defaults, body.action)) {
      return error("Unknown keybinding action", 400);
    }
    const current = { ...defaults, ...state.settings.keybindings } as Record<string, JsonValue>;
    const existing = isRecord(current[body.action]) ? (current[body.action] as Record<string, JsonValue>) : {};
    const next: Record<string, JsonValue> = { ...existing };
    if (Array.isArray(body.keys)) next.keys = body.keys.filter((k) => typeof k === "string");
    if (typeof body.enabled === "boolean") next.enabled = body.enabled;
    current[body.action] = next;
    updateSettings({ ...state.settings, keybindings: current });
    return json({ status: "ok" });
  }
  // Reset all keybindings and send-on-Enter to defaults in a single atomic updateSettings call.
  if (path === "settings/keybindings/reset" && request.method === "POST") {
    const defaults = defaultSettings();
    updateSettings({
      ...state.settings,
      keybindings: defaults.keybindings,
      displaySetting: { ...state.settings.displaySetting, sendOnEnter: defaults.displaySetting.sendOnEnter },
    });
    return json({ status: "ok" });
  }
  if (path === "settings/assistant" && request.method === "POST") {
    const body = await readJson<{ assistantId: string }>(request);
    if (!state.settings.assistants.some((assistant) => assistant.id === body.assistantId)) return error("Assistant not found", 404);
    updateSettings({ ...state.settings, assistantId: body.assistantId });
    return json({ status: "ok" });
  }
  if (path === "settings/assistant/detail" && request.method === "POST") {
    const body = await readJson<Assistant>(request);
    const assistant = { ...defaultAssistant(), ...body, id: body.id || id() };
    updateSettings({
      ...state.settings,
      assistantId: assistant.id,
      assistants: state.settings.assistants.some((item) => item.id === assistant.id)
        ? state.settings.assistants.map((item) => (item.id === assistant.id ? assistant : item))
        : [...state.settings.assistants, assistant],
      // Saving/re-adding a preset assistant id clears its deletion tombstone.
      dismissedAssistantIds: state.settings.dismissedAssistantIds.filter((item) => item !== assistant.id),
    });
    // Refresh assistantName snapshot in assistant_memory.json after rename and broadcast to frontend.
    memoryStore.refreshAssistantNames(state.settings.assistants);
    broadcastMemoryUpdate();
    return json({ status: "ok", assistant });
  }
  // Duplicate assistant: clone config with a new id and optionally copy its memories atomically.
  // Reset Image avatar to Dummy so deleting one copy does not break the other's avatar file.
  if (path === "settings/assistant/copy" && request.method === "POST") {
    const body = await readJson<{ id?: string; name?: string; copyMemories?: boolean }>(request);
    const source = state.settings.assistants.find((item) => item.id === body.id);
    if (!source) return error("Assistant not found", 404);
    const copied: Assistant = {
      ...source,
      id: id(),
      name: String(body.name ?? "").trim() || source.name,
      // Reset Image avatar to Dummy to avoid shared-file deletion issues.
      avatar: source.avatar?.type === "image" ? { type: "dummy" } : source.avatar,
    };
    updateSettings({
      ...state.settings,
      assistants: [...state.settings.assistants, copied],
    });
    if (body.copyMemories) memoryStore.copyAssistantMemories(source.id, copied.id);
    return json({ status: "ok", assistant: copied });
  }
  const assistantDelete = path.match(/^settings\/assistant\/([^/]+)$/);
  if (assistantDelete && request.method === "DELETE") {
    const idValue = decodeURIComponent(assistantDelete[1]);
    if (state.settings.assistants.length <= 1) return error("At least one assistant is required", 400);
    const deleteMemories = url.searchParams.get("deleteMemories") === "true";
    const assistants = state.settings.assistants.filter((item) => item.id !== idValue);
    // M4: Keep memories as orphans by default; only delete them when deleteMemories=true.
    if (deleteMemories) {
      memoryStore.deleteMemoriesByAssistant(idValue);
      invalidateContextSnapshots();
      broadcastMemoryUpdate();
    }
    // Record tombstone when deleting a preset assistant so startup defaults do not resurrect it.
    const isPresetAssistant = defaultSettings().assistants.some((item) => item.id === idValue);
    updateSettings({
      ...state.settings,
      assistants,
      dismissedAssistantIds: isPresetAssistant
        ? uniqueStrings([...state.settings.dismissedAssistantIds, idValue])
        : state.settings.dismissedAssistantIds,
      assistantId: state.settings.assistantId === idValue ? assistants[0].id : state.settings.assistantId,
    });
    return json({ status: "deleted" });
  }
  if (path === "settings/assistants/reorder" && request.method === "POST") {
    const body = await readJson<{ ids: string[] }>(request);
    const byId = new Map(state.settings.assistants.map((item) => [item.id, item]));
    const ordered = body.ids.map((itemId) => byId.get(itemId)).filter(Boolean) as Assistant[];
    const rest = state.settings.assistants.filter((item) => !body.ids.includes(item.id));
    updateSettings({ ...state.settings, assistants: [...ordered, ...rest] });
    return json({ status: "ok" });
  }
  if (path === "settings/assistant/model" && request.method === "POST") {
    const body = await readJson<{ assistantId: string; modelId: string }>(request);
    updateSettings({
      ...state.settings,
      assistants: state.settings.assistants.map((assistant) =>
        assistant.id === body.assistantId ? { ...assistant, chatModelId: body.modelId } : assistant,
      ),
    });
    return json({ status: "ok" });
  }
  if (path === "settings/assistant/thinking-budget" && request.method === "POST") {
    const body = await readJson<{ assistantId: string; reasoningLevel: string }>(request);
    updateSettings({
      ...state.settings,
      assistants: state.settings.assistants.map((assistant) =>
        assistant.id === body.assistantId ? { ...assistant, reasoningLevel: body.reasoningLevel } : assistant,
      ),
    });
    return json({ status: "ok" });
  }
  if (path === "settings/assistant/mcp" && request.method === "POST") {
    const body = await readJson<{ assistantId: string; mcpServerIds: string[] }>(request);
    const assistantExists = state.settings.assistants.some((assistant) => assistant.id === body.assistantId);
    if (!assistantExists) return error("Assistant not found", 404);
    let mcpServerIds: string[];
    try {
      mcpServerIds = validateKnownJsonIds(state.settings.mcpServers, body.mcpServerIds, "mcpServerIds");
    } catch (err) {
      return error(err instanceof Error ? err.message : String(err), 400);
    }
    updateSettings({
      ...state.settings,
      assistants: state.settings.assistants.map((assistant) => {
        if (assistant.id !== body.assistantId) return assistant;
        // Master-on transition for assistant-level MCP servers. Mirror the global server's
        // behavior: when the user flips an assistant's MCP server master ON, if every tool
        // in this server is currently disabled-by-override for THIS assistant (meaning
        // there's no surviving user preference at the assistant scope), wipe the overrides
        // so the freshly-enabled MCP exposes all globally-enabled tools. If even one tool
        // override doesn't disable a tool, the user has expressed an intentional subset —
        // leave overrides untouched.
        const prevServers = new Set(getStringArray(assistant.mcpServers));
        const newlyAdded: string[] = mcpServerIds.filter((sid) => !prevServers.has(sid));
        const overrides = isRecord(assistant.mcpToolOverrides)
          ? { ...assistant.mcpToolOverrides as Record<string, Record<string, { enable?: boolean; needsApproval?: boolean }>> }
          : {};
        for (const sid of newlyAdded) {
          const globalServer = (state.settings.mcpServers as Array<Record<string, JsonValue>>).find((s) => String(s.id) === sid);
          const globalCommon = globalServer && isRecord(globalServer.commonOptions) ? globalServer.commonOptions : null;
          const globalTools = globalCommon && Array.isArray(globalCommon.tools) ? globalCommon.tools.filter(isRecord) : [];
          const visibleTools = globalTools.filter((tool) => tool.enable !== false);
          if (visibleTools.length === 0) continue;
          const perServerOverride = overrides[sid] ?? {};
          // Every visible tool effectively disabled by THIS assistant means the override
          // map is the only thing standing in the way of these tools being exposed.
          const allOverriddenOff = visibleTools.every((tool) => perServerOverride[String(tool.name ?? "")]?.enable === false);
          if (allOverriddenOff) {
            // Strip per-tool `enable` overrides for this server. Keep needsApproval entries —
            // they're an independent dimension and shouldn't get wiped just because the
            // user re-enabled the master switch.
            const cleanedServerOverride: Record<string, { enable?: boolean; needsApproval?: boolean }> = {};
            for (const [toolName, ov] of Object.entries(perServerOverride)) {
              if (typeof ov?.needsApproval === "boolean") {
                cleanedServerOverride[toolName] = { needsApproval: ov.needsApproval };
              }
            }
            if (Object.keys(cleanedServerOverride).length === 0) {
              delete overrides[sid];
            } else {
              overrides[sid] = cleanedServerOverride;
            }
          }
        }
        return { ...assistant, mcpServers: mcpServerIds, mcpToolOverrides: overrides };
      }),
    });
    return json({ status: "ok" });
  }
  // Per-tool override within one MCP server, for ONE assistant. Body shape:
  //   { assistantId, serverId, toolName, enable?, needsApproval? }
  // - enable: null/undefined → clear override (revert to global); true/false → set
  // - needsApproval: same semantics
  // Sending both nulls removes the entry from mcpToolOverrides[serverId][toolName]. If that
  // makes the server's override map empty, we drop the server key as well to keep state.json
  // tidy.
  if (path === "settings/assistant/mcp-tool-override" && request.method === "POST") {
    const body = await readJson<{
      assistantId?: string;
      serverId?: string;
      toolName?: string;
      enable?: boolean | null;
      needsApproval?: boolean | null;
    }>(request);
    const assistantId = String(body.assistantId ?? "");
    const serverId = String(body.serverId ?? "");
    const toolName = String(body.toolName ?? "");
    if (!assistantId || !serverId || !toolName) {
      return error("assistantId, serverId, toolName are required", 400);
    }
    const assistantExists = state.settings.assistants.some((assistant) => assistant.id === assistantId);
    if (!assistantExists) return error("Assistant not found", 404);
    const serverKnown = (state.settings.mcpServers as Array<Record<string, JsonValue>>).some((server) => String(server.id) === serverId);
    if (!serverKnown) return error("MCP server not found", 404);
    updateSettings({
      ...state.settings,
      assistants: state.settings.assistants.map((assistant) => {
        if (assistant.id !== assistantId) return assistant;
        const overrides = isRecord(assistant.mcpToolOverrides)
          ? { ...assistant.mcpToolOverrides as Record<string, Record<string, { enable?: boolean; needsApproval?: boolean }>> }
          : {};
        const serverOverrides = isRecord(overrides[serverId])
          ? { ...overrides[serverId] }
          : {};
        const next: { enable?: boolean; needsApproval?: boolean } = { ...(serverOverrides[toolName] ?? {}) };
        if (body.enable === null) delete next.enable;
        else if (typeof body.enable === "boolean") next.enable = body.enable;
        if (body.needsApproval === null) delete next.needsApproval;
        else if (typeof body.needsApproval === "boolean") next.needsApproval = body.needsApproval;
        if (Object.keys(next).length === 0) {
          delete serverOverrides[toolName];
        } else {
          serverOverrides[toolName] = next;
        }
        if (Object.keys(serverOverrides).length === 0) {
          delete overrides[serverId];
        } else {
          overrides[serverId] = serverOverrides;
        }
        // Mirror the global server's "all tools off → master off" rule at the assistant
        // scope: if every globally-enabled tool on this server is now disabled-by-override
        // for this assistant, remove the server from assistant.mcpServers (auto master-off).
        // This is the assistant-level counterpart of Transition 2 in settings/mcp-server/detail.
        let mcpServers = assistant.mcpServers;
        if (assistant.mcpServers.includes(serverId)) {
          const globalServer = (state.settings.mcpServers as Array<Record<string, JsonValue>>).find((s) => String(s.id) === serverId);
          const globalCommon = globalServer && isRecord(globalServer.commonOptions) ? globalServer.commonOptions : null;
          const globalTools = globalCommon && Array.isArray(globalCommon.tools) ? globalCommon.tools.filter(isRecord) : [];
          const visibleTools = globalTools.filter((tool) => tool.enable !== false);
          const serverOverrideForCheck = overrides[serverId] ?? {};
          if (visibleTools.length > 0 && visibleTools.every((tool) => serverOverrideForCheck[String(tool.name ?? "")]?.enable === false)) {
            mcpServers = assistant.mcpServers.filter((sid) => sid !== serverId);
          }
        }
        return { ...assistant, mcpServers, mcpToolOverrides: overrides };
      }),
    });
    return json({ status: "ok" });
  }
  if (path === "settings/assistant/injections" && request.method === "POST") {
    const body = await readJson<{
      assistantId: string;
      modeInjectionIds?: string[];
      lorebookIds?: string[];
      quickMessageIds?: string[];
    }>(request);
    const assistantExists = state.settings.assistants.some((assistant) => assistant.id === body.assistantId);
    if (!assistantExists) return error("Assistant not found", 404);
    let patch: AssistantInjectionPatch;
    try {
      patch = buildAssistantInjectionPatch(state.settings, body);
    } catch (err) {
      return error(err instanceof Error ? err.message : String(err), 400);
    }
    updateSettings({
      ...state.settings,
      assistants: state.settings.assistants.map((assistant) =>
        assistant.id === body.assistantId ? { ...assistant, ...patch } : assistant,
      ),
    });
    return json({ status: "ok" });
  }
  if (path === "settings/assistant/skills" && request.method === "POST") {
    const body = await readJson<{ assistantId: string; enabledSkills: string[] }>(request);
    const assistantExists = state.settings.assistants.some((assistant) => assistant.id === body.assistantId);
    if (!assistantExists) return error("Assistant not found", 404);
    const installedSkillNames = new Set(listSkills().map((skill) => skill.name));
    const enabledSkills = getStringArray(body.enabledSkills);
    const unknownSkill = enabledSkills.find((skillName) => !installedSkillNames.has(skillName));
    if (unknownSkill) return error(`enabledSkills contains unknown skill: ${unknownSkill}`, 400);
    updateSettings({
      ...state.settings,
      assistants: state.settings.assistants.map((assistant) =>
        assistant.id === body.assistantId ? { ...assistant, enabledSkills } : assistant,
      ),
    });
    return json({ status: "ok" });
  }
  if (path === "settings/mcp-server/detail" && request.method === "POST") {
    const body = await readJson<Record<string, JsonValue>>(request);
    const serverId = String(body.id ?? id());
    return withMcpServerWriteLock(serverId, async () => {
      const common = isRecord(body.commonOptions) ? body.commonOptions : {};
      // Read the previous server state so we can detect the user transitioning the main MCP
      // switch from off→on, which has special "revive child switches" semantics (see below).
      const prevServer = (state.settings.mcpServers as Array<Record<string, JsonValue>>)
        .find((item) => String(item.id) === String(body.id ?? "")) ?? null;
      const prevCommon = prevServer && isRecord(prevServer.commonOptions) ? prevServer.commonOptions : null;
      const wasEnabled = prevCommon ? prevCommon.enable !== false : false;
      const willEnable = common.enable !== false;
      // MCP OAuth: server is authoritative for oauth tokens; read latest value when rebuilding commonOptions.
      const liveOauth = () => {
        const live = (state.settings.mcpServers as Array<Record<string, JsonValue>>)
          .find((item) => String(item.id) === serverId);
        const liveCommon = live && isRecord(live.commonOptions) ? live.commonOptions : null;
        if (liveCommon && "oauth" in liveCommon) return liveCommon.oauth ?? null;
        return isRecord(common.oauth) ? (common.oauth as JsonValue) : null;
      };
      let server: Record<string, JsonValue> = {
        type: String(body.type ?? "streamable_http") === "sse" ? "sse" : "streamable_http",
        url: String(body.url ?? ""),
        ...body,
        id: serverId,
        commonOptions: {
          enable: willEnable,
          name: String(common.name ?? body.name ?? "MCP Server"),
          // Normalize persisted headers to Android Pair shape ({first, second}).
          headers: normalizeMcpHeaders(common.headers) as unknown as JsonValue[],
          tools: Array.isArray(common.tools) ? common.tools : [],
          lastSyncAt: typeof common.lastSyncAt === "number" ? common.lastSyncAt : null,
          lastSyncError: String(common.lastSyncError ?? ""),
          connected: common.connected === true,
          oauth: liveOauth(),
        },
      };
      // R3-3: ssePostEndpoint is runtime-only (mcpSsePostEndpointCache); strip it before persisting.
      delete (server as Record<string, JsonValue>).ssePostEndpoint;
      if (isRecord(server.commonOptions) && server.commonOptions.enable !== false && String(server.url ?? "").trim()) {
        // MCP OAuth: refresh expiring token before sync and re-read latest value.
        if (prevServer) {
          await ensureFreshMcpToken(prevServer);
          server.commonOptions = { ...server.commonOptions, oauth: liveOauth() };
        }
        server = await syncMcpServerTools(server, addLog);
        // H2: Guard against stale writeback if settings were replaced (e.g., backup restore) during the sync await.
        if (prevServer && !(state.settings.mcpServers as JsonValue[]).includes(prevServer)) {
          return error("MCP server was deleted or replaced while saving; changes discarded", 409);
        }
      }
      // ── Master/child switch coupling ─────────────────────────────────────────────────
      // The MCP server's `commonOptions.enable` is a master switch; each tool's `enable`
      // is a child switch that persists across master toggles to preserve user intent.
      //
      // Transition 1 — master off → on:
      //   If every child is currently off (i.e. there's no surviving user preference),
      //   revive them all to ON so the freshly-enabled MCP isn't a no-op surprise. If even
      //   one child is on, the user has expressed an intentional subset — leave it alone.
      //
      // Transition 2 — master is on AND user just turned every child off:
      //   Auto-flip master to off, since an MCP with no enabled tools is a dead control.
      //   This pairs with Transition 1: re-enabling later will revive everything.
      //
      // Transition 3 — master on → off (manual):
      //   DON'T touch child states. The user might just be temporarily hiding MCP from
      //   chat; we want their next re-enable to remember which tools were on.
      if (isRecord(server.commonOptions)) {
        const finalCommon = server.commonOptions as Record<string, JsonValue>;
        const tools = Array.isArray(finalCommon.tools) ? finalCommon.tools.filter(isRecord) : [];
        const allOff = tools.length > 0 && tools.every((tool) => tool.enable === false);
        if (!wasEnabled && willEnable && allOff) {
          // Transition 1: revive child switches.
          server.commonOptions = {
            ...finalCommon,
            tools: tools.map((tool) => ({ ...tool, enable: true })),
          };
        } else if (willEnable && allOff) {
          // Transition 2: auto-flip master off. This catches the "user turned off the last
          // tool" case from the per-tool save path (settings/mcp-server/detail also handles
          // tool toggle saves since the UI debounces a full server snapshot).
          server.commonOptions = { ...finalCommon, enable: false };
        }
        // Transition 3 needs no action — the tools array is already preserved verbatim.
      }
      // Re-read latest oauth before persisting in case an auth callback or refresh occurred during sync.
      if (isRecord(server.commonOptions)) {
        server.commonOptions = { ...server.commonOptions, oauth: liveOauth() };
      }
      const result = upsertById(state.settings.mcpServers as JsonValue[], server);
      updateSettings({ ...state.settings, mcpServers: result.items });
      return json({ status: "ok", server: result.item });
    });
  }
  const mcpDelete = path.match(/^settings\/mcp-server\/([^/]+)$/);
  if (mcpDelete && request.method === "DELETE") {
    const idValue = decodeURIComponent(mcpDelete[1]);
    return withMcpServerWriteLock(idValue, async () => {
      updateSettings({
        ...state.settings,
        mcpServers: deleteById(state.settings.mcpServers as JsonValue[], idValue),
        assistants: state.settings.assistants.map((assistant) => ({
          ...assistant,
          mcpServers: assistant.mcpServers.filter((serverId) => serverId !== idValue),
        })),
      });
      return json({ status: "deleted" });
    });
  }
  if (path === "settings/mcp-server/reorder" && request.method === "POST") {
    const body = await readJson<{ ids: string[] }>(request);
    updateSettings({ ...state.settings, mcpServers: reorderByIds(state.settings.mcpServers as JsonValue[], body.ids ?? []) });
    return json({ status: "ok" });
  }
  if (path === "settings/mcp-server/sync" && request.method === "POST") {
    const body = await readJson<{ serverId: string }>(request);
    return withMcpServerWriteLock(String(body.serverId ?? ""), async () => {
      const server = (state.settings.mcpServers as Array<Record<string, JsonValue>>).find((item) => String(item.id) === body.serverId);
      if (!server) return error("MCP server not found", 404);
      // MCP OAuth: refresh expiring token before sync (preserves server reference for stale-writeback check).
      await ensureFreshMcpToken(server);
      const nextServer = await syncMcpServerTools(server, addLog);
      // H1: Verify the captured server reference is still in current settings before writing sync results.
      if (!(state.settings.mcpServers as JsonValue[]).includes(server)) {
        return error("MCP server was deleted or replaced during sync; sync result discarded", 409);
      }
      const result = upsertById(state.settings.mcpServers as JsonValue[], nextServer);
      updateSettings({ ...state.settings, mcpServers: result.items });
      const common = (isRecord(nextServer.commonOptions) ? nextServer.commonOptions : {}) as Record<string, JsonValue>;
      if (common.connected === false) return error(String(common.lastSyncError ?? "MCP sync failed"), 502);
      return json({ status: "ok", tools: Array.isArray(common.tools) ? common.tools : [], server: result.item });
    });
  }
  // MCP OAuth 2.1: start authorization -> browser flow -> callback persist.
  // Normalize loopback redirect_uri host to literal 'localhost' to avoid WAF rejections of 127.0.0.1.
  if (path === "settings/mcp-server/oauth/start" && request.method === "POST") {
    const body = await readJson<{ serverId: string }>(request);
    const origin = new URL(url.origin);
    if (origin.hostname === "127.0.0.1" || origin.hostname === "[::1]") origin.hostname = "localhost";
    const redirectUri = `${origin.origin}/api/mcp/oauth/callback`;
    try {
      const result = await startMcpOAuth(String(body.serverId ?? ""), redirectUri);
      return json(result);
    } catch (err) {
      return error(err instanceof Error ? err.message : String(err), 502);
    }
  }
  if (path === "settings/mcp-server/oauth/clear" && request.method === "POST") {
    const body = await readJson<{ serverId: string }>(request);
    try {
      clearMcpOAuth(String(body.serverId ?? ""));
    } catch (err) {
      return error(err instanceof Error ? err.message : String(err), 404);
    }
    return json({ status: "ok" });
  }
  // Settings 'Reconnect now' button: clear failure count and probe immediately, bypassing backoff.
  if (path === "settings/mcp-server/reconnect" && request.method === "POST") {
    const body = await readJson<{ serverId: string }>(request);
    retryMcpServerNow(String(body.serverId ?? ""));
    return json({ status: "ok" });
  }
  // Browser OAuth callback target (GET, auth-exempt in api/auth.ts; one-time state + in-memory PKCE verifier).
  if (path === "mcp/oauth/callback" && request.method === "GET") {
    let outcome: { ok: boolean; message: string; serverName?: string };
    try {
      outcome = await completeMcpOAuth({
        code: url.searchParams.get("code"),
        state: url.searchParams.get("state"),
        error: url.searchParams.get("error"),
        errorDescription: url.searchParams.get("error_description"),
      });
    } catch (err) {
      outcome = { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
    const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const title = outcome.ok ? "Authorization Succeeded" : "Authorization Failed";
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${title} - RikkaHub</title>
<style>body{font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f6f6f7;color:#1c1c1e}
.card{background:#fff;border-radius:12px;padding:32px 40px;box-shadow:0 4px 24px rgba(0,0,0,.08);text-align:center;max-width:28rem}
h1{font-size:1.25rem;margin:0 0 8px}p{margin:4px 0;color:#6b6b70;font-size:.9rem}</style></head>
<body><div class="card"><h1>${outcome.ok ? "✅" : "❌"} ${title}</h1>
${outcome.serverName ? `<p>${esc(outcome.serverName)}</p>` : ""}
<p>${esc(outcome.message)}</p><p>${outcome.ok ? "You can close this page and return to RikkaHub." : "Please return to RikkaHub and try authorizing again."}</p></div></body></html>`;
    return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
  }
  if (path === "settings/mode-injection/detail" && request.method === "POST") {
    const body = await readJson<Record<string, JsonValue>>(request);
    const item = {
      type: "mode",
      enabled: true,
      priority: 0,
      position: "after_system_prompt",
      content: "",
      injectDepth: 4,
      role: "USER",
      ...body,
      id: String(body.id ?? id()),
      name: String(body.name ?? "Mode Injection"),
    };
    const result = upsertById(state.settings.modeInjections as JsonValue[], item);
    updateSettings({ ...state.settings, modeInjections: result.items });
    return json({ status: "ok", item: result.item });
  }
  const modeDelete = path.match(/^settings\/mode-injection\/([^/]+)$/);
  if (modeDelete && request.method === "DELETE") {
    const idValue = decodeURIComponent(modeDelete[1]);
    updateSettings({
      ...state.settings,
      modeInjections: deleteById(state.settings.modeInjections as JsonValue[], idValue),
      assistants: state.settings.assistants.map((assistant) => ({
        ...assistant,
        modeInjectionIds: assistant.modeInjectionIds.filter((itemId) => itemId !== idValue),
      })),
    });
    return json({ status: "deleted" });
  }
  if (path === "settings/mode-injection/reorder" && request.method === "POST") {
    const body = await readJson<{ ids: string[] }>(request);
    updateSettings({ ...state.settings, modeInjections: reorderByIds(state.settings.modeInjections as JsonValue[], body.ids ?? []) });
    return json({ status: "ok" });
  }
  if (path === "settings/lorebook/detail" && request.method === "POST") {
    const body = await readJson<Record<string, JsonValue>>(request);
    const item = {
      enabled: true,
      description: "",
      entries: [] as JsonValue[],
      ...body,
      id: String(body.id ?? id()),
      name: String(body.name ?? "Lorebook"),
    };
    const result = upsertById(state.settings.lorebooks as JsonValue[], item);
    updateSettings({ ...state.settings, lorebooks: result.items });
    return json({ status: "ok", item: result.item });
  }
  const lorebookDelete = path.match(/^settings\/lorebook\/([^/]+)$/);
  if (lorebookDelete && request.method === "DELETE") {
    const idValue = decodeURIComponent(lorebookDelete[1]);
    updateSettings({
      ...state.settings,
      lorebooks: deleteById(state.settings.lorebooks as JsonValue[], idValue),
      assistants: state.settings.assistants.map((assistant) => ({
        ...assistant,
        lorebookIds: assistant.lorebookIds.filter((itemId) => itemId !== idValue),
      })),
    });
    return json({ status: "deleted" });
  }
  if (path === "settings/lorebook/reorder" && request.method === "POST") {
    const body = await readJson<{ ids: string[] }>(request);
    updateSettings({ ...state.settings, lorebooks: reorderByIds(state.settings.lorebooks as JsonValue[], body.ids ?? []) });
    return json({ status: "ok" });
  }
  if (path === "settings/quick-message/detail" && request.method === "POST") {
    const body = await readJson<Record<string, JsonValue>>(request);
    const item = { title: "", content: "", ...body, id: String(body.id ?? id()) };
    const result = upsertById(state.settings.quickMessages as JsonValue[], item);
    updateSettings({ ...state.settings, quickMessages: result.items });
    return json({ status: "ok", item: result.item });
  }
  const quickMessageDelete = path.match(/^settings\/quick-message\/([^/]+)$/);
  if (quickMessageDelete && request.method === "DELETE") {
    const idValue = decodeURIComponent(quickMessageDelete[1]);
    updateSettings({
      ...state.settings,
      quickMessages: deleteById(state.settings.quickMessages as JsonValue[], idValue),
      assistants: state.settings.assistants.map((assistant) => ({
        ...assistant,
        quickMessageIds: assistant.quickMessageIds.filter((itemId) => itemId !== idValue),
      })),
    });
    return json({ status: "deleted" });
  }
  if (path === "settings/quick-message/reorder" && request.method === "POST") {
    const body = await readJson<{ ids: string[] }>(request);
    updateSettings({ ...state.settings, quickMessages: reorderByIds(state.settings.quickMessages as JsonValue[], body.ids ?? []) });
    return json({ status: "ok" });
  }
  if (path === "settings/search/enabled" && request.method === "POST") {
    const body = await readJson<{ enabled: boolean }>(request);
    updateSettings({ ...state.settings, enableWebSearch: body.enabled });
    return json({ status: "ok" });
  }
  if (path === "settings/search/service" && request.method === "POST") {
    const body = await readJson<{ index: number }>(request);
    updateSettings({ ...state.settings, searchServiceSelected: body.index });
    return json({ status: "ok" });
  }
  if (path === "settings/search/reorder" && request.method === "POST") {
    const body = await readJson<{ ids: string[]; selectedId?: string }>(request);
    const services = state.settings.searchServices as Array<Record<string, JsonValue>>;
    const byId = new Map(services.map((item) => [String(item.id), item]));
    const ordered = body.ids.map((itemId) => byId.get(String(itemId))).filter(Boolean) as JsonValue[];
    const rest = services.filter((item) => !body.ids.includes(String(item.id)));
    const searchServices = [...ordered, ...rest];
    const selectedId = body.selectedId ?? String(services[state.settings.searchServiceSelected]?.id ?? "");
    const selectedIndex = Math.max(0, searchServices.findIndex((item) => String((item as Record<string, JsonValue>).id) === selectedId));
    updateSettings({ ...state.settings, searchServices, searchServiceSelected: selectedIndex });
    return json({ status: "ok" });
  }
  if (path === "settings/search/service/detail" && request.method === "POST") {
    const body = await readJson<SearchService>(request);
    const service: SearchService = { ...body, id: String(body.id ?? id()) };
    const services = state.settings.searchServices as SearchService[];
    const existing = services.find((item) => String(item.id) === String(service.id));
    // Imported scripts stay disabled until the client explicitly sets scriptTrusted.
    if (existing?.scriptTrusted === false && service.scriptTrusted !== true) {
      service.scriptTrusted = false;
    }
    // Invalidate testPassed when any auth/endpoint field changes. Preset types
    // (bing_local, rikkahub) don't need testPassed gating — they always show in chat.
    if (existing && existing.testPassed === true) {
      const changed = SEARCH_SERVICE_AUTH_FIELDS.some((key) => String(existing[key] ?? "") !== String(service[key] ?? ""));
      if (changed) {
        service.testPassed = false;
        service.testPassedAt = 0;
      } else {
        service.testPassed = existing.testPassed;
        service.testPassedAt = existing.testPassedAt;
      }
    }
    updateSettings({
      ...state.settings,
      // Append new search service without changing the active selection.
      searchServices: existing ? services.map((item) => (String(item.id) === String(service.id) ? service : item)) : [...services, service],
      // R1-12: Saving/re-adding a search service type clears its deletion tombstone.
      dismissedSearchServiceTypes: state.settings.dismissedSearchServiceTypes
        .filter((t) => t !== String(service.type ?? "").toLowerCase()),
    });
    return json({ status: "ok", service });
  }
  if (path === "settings/search/service/test" && request.method === "POST") {
    const body = await readJson<SearchService>(request);
    try {
      const result = await testSearchService(body);
      // Return structured per-key test results; mark testPassed only when status=ok.
      if (result.status === "ok") {
        const services = state.settings.searchServices as SearchService[];
        const targetId = String(body.id ?? "");
        if (targetId) {
          // R5-3: Skip stamping testPassed if auth/endpoint fields changed while the test was in flight.
          updateSettings({
            ...state.settings,
            searchServices: services.map((item) =>
              String(item.id) === targetId
                  && SEARCH_SERVICE_AUTH_FIELDS.every((key) => String(item[key] ?? "") === String(body[key] ?? ""))
                ? { ...item, testPassed: true, testPassedAt: Date.now() }
                : item,
            ),
          });
        }
      }
      return json(result);
    } catch (err) {
      return error(friendlyRequestError(err, state.settings.proxyConfig), 502);
    }
  }
  const searchDelete = path.match(/^settings\/search\/service\/([^/]+)$/);
  if (searchDelete && request.method === "DELETE") {
    const idValue = decodeURIComponent(searchDelete[1]);
    const services = state.settings.searchServices as SearchService[];
    const removed = services.find((item) => String(item.id) === idValue) ?? null;
    const nextServices = services.filter((item) => String(item.id) !== idValue);
    // R1-12: Record deletion tombstone when no instances of the deleted type remain.
    const removedType = removed ? String(removed.type ?? "").toLowerCase() : "";
    const typeStillPresent = removedType !== "" && nextServices.some((item) => String(item.type ?? "").toLowerCase() === removedType);
    updateSettings({
      ...state.settings,
      searchServices: nextServices,
      dismissedSearchServiceTypes: removedType && !typeStillPresent
        ? uniqueStrings([...state.settings.dismissedSearchServiceTypes, removedType])
        : state.settings.dismissedSearchServiceTypes,
      searchServiceSelected: searchSelectionAfterDelete(services, state.settings.searchServiceSelected, idValue),
    });
    return json({ status: "deleted" });
  }
  if (path === "settings/default-models" && request.method === "POST") {
    const body = await readJson<Partial<Settings>>(request);
    updateSettings({
      ...state.settings,
      chatModelId: String(body.chatModelId ?? state.settings.chatModelId),
      fastModelId: String(body.fastModelId ?? state.settings.fastModelId),
      // Fast-model feature toggles: preserve existing value when omitted.
      enableSuggestion: typeof body.enableSuggestion === "boolean" ? body.enableSuggestion : state.settings.enableSuggestion,
      titleGenerationEnabled: typeof body.titleGenerationEnabled === "boolean" ? body.titleGenerationEnabled : state.settings.titleGenerationEnabled,
      translateModeId: String(body.translateModeId ?? state.settings.translateModeId),
      imageGenerationModelId: String(body.imageGenerationModelId ?? state.settings.imageGenerationModelId),
      ocrModelId: String(body.ocrModelId ?? state.settings.ocrModelId),
      compressModelId: String(body.compressModelId ?? state.settings.compressModelId),
      promptOptimizeModelId: String(body.promptOptimizeModelId ?? state.settings.promptOptimizeModelId ?? ""),
      promptOptimizePrompt: String(body.promptOptimizePrompt ?? state.settings.promptOptimizePrompt ?? DEFAULT_PROMPT_OPTIMIZE_PROMPT),
      titlePrompt: String(body.titlePrompt ?? state.settings.titlePrompt ?? DEFAULT_TITLE_PROMPT),
      translatePrompt: String(body.translatePrompt ?? state.settings.translatePrompt ?? DEFAULT_TRANSLATION_PROMPT),
      suggestionPrompt: String(body.suggestionPrompt ?? state.settings.suggestionPrompt ?? DEFAULT_SUGGESTION_PROMPT),
      ocrPrompt: String(body.ocrPrompt ?? state.settings.ocrPrompt ?? DEFAULT_OCR_PROMPT),
      compressPrompt: String(body.compressPrompt ?? state.settings.compressPrompt ?? DEFAULT_COMPRESS_PROMPT),
    });
    return json({ status: "ok" });
  }
  if (path === "settings/favorite-models" && request.method === "POST") {
    const body = await readJson<{ modelIds: string[] }>(request);
    updateSettings({ ...state.settings, favoriteModels: body.modelIds ?? [] });
    return json({ status: "ok" });
  }
  if (path === "settings/model/built-in-tool" && request.method === "POST") {
    const body = await readJson<{ modelId: string; tool: string; enabled: boolean }>(request);
    const toolName = String(body.tool ?? "").trim();
    updateSettings({
      ...state.settings,
      providers: state.settings.providers.map((providerItem) => ({
        ...providerItem,
        models: providerItem.models.map((modelItem) => {
          if (modelItem.id !== body.modelId) return modelItem;
          const existingTools = Array.isArray(modelItem.tools) ? modelItem.tools : [];
          const nextTools = body.enabled
            ? [...existingTools.filter((tool) => String((tool as Record<string, JsonValue>).type ?? tool) !== toolName), { type: toolName }]
            : existingTools.filter((tool) => String((tool as Record<string, JsonValue>).type ?? tool) !== toolName);
          return { ...modelItem, tools: nextTools };
        }),
      })),
    });
    return json({ status: "ok" });
  }
  if (path === "settings/provider" && request.method === "POST") {
    // Strip derived oauthStatus sent back by frontend drafts so it never becomes a stale persisted field.
    const { oauthStatus: _view, ...body } = await readJson<Provider & { oauthStatus?: unknown }>(request);
    updateSettings({
      ...state.settings,
      providers: state.settings.providers.some((item) => item.id === body.id)
        ? state.settings.providers.map((item) => {
          if (item.id !== body.id) return item;
          // Preserve server-side oauth credentials (frontend only receives oauthStatus, never credentials).
          const preservedOAuth = item.oauth;
          // Keep server-managed authMode for subscription providers so stale frontend drafts cannot overwrite it.
          const preservedAuthMode = item.authMode === "oauth" ? item.authMode : body.authMode;
          // R5-3: Invalidate testPassed when credential/endpoint fields change; preserve it for unrelated edits.
          if (providerAuthChanged(item, body)) return { ...item, ...body, oauth: preservedOAuth, authMode: preservedAuthMode, testPassed: false, testPassedAt: 0 };
          return {
            ...item,
            ...body,
            oauth: preservedOAuth,
            authMode: preservedAuthMode,
            testPassed: item.testPassed === true ? true : body.testPassed,
            testPassedAt: item.testPassed === true ? item.testPassedAt : body.testPassedAt,
          };
        })
        : [...state.settings.providers, { ...body, id: body.id || id(), builtIn: false }],
      // Clear deletion tombstone when saving/re-adding a preset provider id.
      dismissedProviderIds: state.settings.dismissedProviderIds.filter((item) => item !== body.id),
    });
    return json({ status: "ok" });
  }
  const providerDelete = path.match(/^settings\/provider\/([^/]+)$/);
  if (providerDelete && request.method === "DELETE") {
    const idValue = decodeURIComponent(providerDelete[1]);
    if (state.settings.providers.length <= 1) return error("At least one provider is required", 400);
    // Record tombstone when deleting a preset provider so startup defaults do not resurrect it.
    const isPresetProvider = defaultSettings().providers.some((item) => item.id === idValue);
    updateSettings({
      ...state.settings,
      providers: state.settings.providers.filter((item) => item.id !== idValue),
      dismissedProviderIds: isPresetProvider
        ? uniqueStrings([...state.settings.dismissedProviderIds, idValue])
        : state.settings.dismissedProviderIds,
    });
    return json({ status: "deleted" });
  }
  if (path === "settings/provider/reorder" && request.method === "POST") {
    const body = await readJson<{ ids: string[] }>(request);
    const byId = new Map(state.settings.providers.map((item) => [item.id, item]));
    const ordered = body.ids.map((itemId) => byId.get(itemId)).filter(Boolean) as Provider[];
    const rest = state.settings.providers.filter((item) => !body.ids.includes(item.id));
    updateSettings({ ...state.settings, providers: [...ordered, ...rest] });
    return json({ status: "ok" });
  }
  // -- Subscription provider OAuth --
  // Credential writes live in login.ts; progress is streamed via SSE provider_auth events.
  if (path === "settings/provider/oauth/start" && request.method === "POST") {
    const body = await readJson<{ providerId: string }>(request);
    // startLogin returns once the attempt is registered; auth flow runs in background via SSE.
    const result = await startLogin(String(body.providerId ?? ""));
    if (!result.ok) return error(result.error, 400);
    return json({ status: "ok" });
  }
  // Return latest frame for in-progress login attempts so UI can recover state after refresh.
  if (path === "settings/provider/oauth/status" && request.method === "GET") {
    const providerId = url.searchParams.get("providerId") ?? "";
    return json({ inProgress: loginInProgress(providerId), event: currentLoginEvent(providerId) });
  }
  if (path === "settings/provider/oauth/cancel" && request.method === "POST") {
    const body = await readJson<{ providerId: string }>(request);
    cancelLogin(String(body.providerId ?? ""));
    return json({ status: "ok" });
  }
  if (path === "settings/provider/oauth/manual-code" && request.method === "POST") {
    const body = await readJson<{ providerId: string; input: string }>(request);
    const ok = resumePrompt(String(body.providerId ?? ""), String(body.input ?? ""));
    if (!ok) return error("No pending prompt for this provider", 400);
    return json({ status: "ok" });
  }
  if (path === "settings/provider/oauth/logout" && request.method === "POST") {
    const body = await readJson<{ providerId: string }>(request);
    const ok = logoutProvider(String(body.providerId ?? ""));
    if (!ok) return error("Provider not signed in", 400);
    return json({ status: "ok" });
  }
  if (path === "settings/provider/balance" && request.method === "POST") {
    const body = await readJson<{ providerId: string }>(request);
    const providerItem = state.settings.providers.find((item) => item.id === body.providerId);
    if (!providerItem) return error("Provider not found", 404);
    try {
      return json(await fetchProviderBalance(providerItem));
    } catch (err) {
      return error(err instanceof Error ? err.message : String(err), 502);
    }
  }
  if (path === "settings/provider/test" && request.method === "POST") {
    const body = await readJson<{ providerId: string; modelId?: string }>(request);
    const providerItem = state.settings.providers.find((item) => item.id === body.providerId);
    if (!providerItem) return error("Provider not found", 404);
    try {
      const result = await fetchProviderModels(providerItem);
      const selectedModel = firstProviderModel(providerItem, body.modelId, result.models);
      const checks = [];
      for (const mode of ["non_stream", "stream", "tools"] as const) {
        checks.push(await runProviderCheck(providerItem, mode, selectedModel, result.models).catch((err) => ({
          mode,
          ok: false,
          status: 0,
          endpoint: endpointFor(providerItem),
          preview: friendlyRequestError(err, state.settings.proxyConfig),
        })));
      }
      markProviderTestResult(providerItem, checks);
      return json({
        status: "ok",
        endpoint: result.endpoint,
        responseApiEndpoint: endpointFor(providerItem),
        testModelId: selectedModel,
        modelCount: result.models.length,
        models: result.models.slice(0, 20),
        checks,
        preview: result.preview,
      });
    } catch (err) {
      return error(friendlyRequestError(err, state.settings.proxyConfig), 502);
    }
  }

  if (path === "settings/provider/test/image" && request.method === "POST") {
    const body = await readJson<{ providerId: string; modelId?: string; prompt?: string }>(request);
    const providerItem = state.settings.providers.find((item) => item.id === body.providerId);
    if (!providerItem) return error("Provider not found", 404);
    const requestedModelId = String(body.modelId ?? "").trim();
    const modelItem = (providerItem.models ?? []).find((item) => item.modelId === requestedModelId)
      ?? (providerItem.models ?? []).find((item) => (item.type as string) === "IMAGE")
      ?? null;
    if (!modelItem) return error("No image model available for this provider", 400);
    // 4-4: Pass explicit modelId override instead of temporarily mutating global imageGenerationModelId.
    try {
      const prompt = String(body.prompt ?? "A red apple on a white background").trim() || "A red apple on a white background";
      const images = await callImageGeneration({ prompt, numberOfImages: 1, aspectRatio: "square", overrideModelUuid: modelItem.id });
      const generated = images[0];
      if (!generated) return error("Image generation returned no images", 502);
      return json({
        status: "ok",
        modelId: modelItem.modelId,
        image: { url: generated.url, mime: generated.mime, fileName: generated.fileName },
      });
    } catch (err) {
      return error(friendlyRequestError(err, state.settings.proxyConfig), 502);
    }
  }

  if (path === "settings/provider/test/stream" && request.method === "POST") {
    const body = await readJson<{ providerId: string; modelId?: string }>(request);
    const providerItem = state.settings.providers.find((item) => item.id === body.providerId);
    if (!providerItem) return error("Provider not found", 404);

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (event: string, payload: JsonValue | object) => controller.enqueue(sseFrame(event, payload));
        try {
          send("progress", { message: "Fetching model list..." });
          const result = await fetchProviderModels(providerItem);
          const selectedModel = firstProviderModel(providerItem, body.modelId, result.models);
          send("models", {
            endpoint: result.endpoint,
            responseApiEndpoint: endpointFor(providerItem),
            testModelId: selectedModel,
            modelCount: result.models.length,
            models: result.models.slice(0, 20),
            preview: result.preview,
          });
          const checks = [];
          for (const mode of ["non_stream", "stream", "tools"] as const) {
            send("progress", { message: `Testing ${mode}...` });
            const check = await runProviderCheck(providerItem, mode, selectedModel, result.models).catch((err) => ({
              mode,
              ok: false,
              status: 0,
              endpoint: endpointFor(providerItem),
              preview: friendlyRequestError(err, state.settings.proxyConfig),
            }));
            checks.push(check);
            send("check", check);
          }
          markProviderTestResult(providerItem, checks);
          send("done", {
            status: "ok",
            endpoint: result.endpoint,
            responseApiEndpoint: endpointFor(providerItem),
            testModelId: selectedModel,
            modelCount: result.models.length,
            models: result.models.slice(0, 20),
            checks,
            preview: result.preview,
          });
        } catch (err) {
          send("error", { error: friendlyRequestError(err, state.settings.proxyConfig) });
        } finally {
          controller.close();
        }
      },
    });
    return new Response(stream, { headers: sseHeaders() });
  }
  if (path === "settings/provider/models" && request.method === "POST") {
    const body = await readJson<{ providerId: string; save?: boolean }>(request);
    const providerItem = state.settings.providers.find((item) => item.id === body.providerId);
    if (!providerItem) return error("Provider not found", 404);
    // Refresh models.dev cache in the background when fetching models so new context limits and display names appear immediately.
    void loadModelsDev(true).then(() => backfillModelDisplayNames(modelsDevCache));
    try {
      const result = await fetchProviderModels(providerItem);
      if (body.save !== false) {
        updateSettings({
          ...state.settings,
          providers: state.settings.providers.map((item) =>
            item.id === providerItem.id ? { ...item, models: result.models } : item,
          ),
        });
      }
      return json({ status: "ok", endpoint: result.endpoint, models: result.models, preview: result.preview });
    } catch (err) {
      return error(err instanceof Error ? err.message : String(err), 502);
    }
  }
  if (path === "settings/proxy" && request.method === "POST") {
    const body = await readJson<Partial<ProxyConfig>>(request);
    // P0-2: Explicitly reject SOCKS proxies (Bun fetch silently ignores them).
    const trimmedUrl = String(body?.url ?? "").trim();
    if (/^socks/i.test(trimmedUrl)) {
      return json(
        { error: "SOCKS proxy is not supported (Bun fetch only handles HTTP/HTTPS). Please use the proxy tool's HTTP port." },
        { status: 400 },
      );
    }
    // Field-level merge so proxy and port/UA settings pages do not overwrite each other's fields.
    const proxyConfig = normalizeProxyConfig({
      ...state.settings.proxyConfig,
      ...(body && typeof body === "object" ? body : {}),
    });
    updateSettings({ ...state.settings, proxyConfig });
    applyEffectiveProxy(state.settings.proxyConfig);
    return json({ status: "ok", config: proxyConfig, ...proxyStatusPayload(state.settings.proxyConfig) });
  }
  if (path === "web-auth/status" && request.method === "GET") {
    // Return boolean flags only (no password hash) for exposure banner and settings status card.
    return handleWebAuthStatus();
  }
  if (path === "settings/web-password" && request.method === "POST") {
    // Set/change/clear access password (P1). Rejects if locked by deployment; verifies currentPassword if set.
    return await handleSetWebPassword(request);
  }
  if (path === "settings/port" && request.method === "POST") {
    // D6: Reject port changes in container deployments where port mapping is controlled by docker run -p.
    if (RUNNING_IN_CONTAINER) {
      return error("In container deployments, the port is controlled by docker run -p; in-app port settings do not apply.", 400);
    }
    const body = await readJson<{ port?: number | null }>(request).catch(
      () => ({}) as { port?: number | null },
    );
    const preferredPort = normalizePreferredPort(body?.port);
    updateSettings({ ...state.settings, preferredPort });
    // The port is only consulted at startup, so this change takes effect on the next launch.
    // The running server keeps its current port; we return requiresRestart so the UI can tell
    // the user to restart.
    return json({ status: "ok", preferredPort, requiresRestart: true });
  }
  if (path === "settings/shell-path" && request.method === "POST") {
    // shellPath is a Windows-only bash path; reject in container deployments.
    if (RUNNING_IN_CONTAINER) {
      return error("Container deployments use the system shell; in-app bash path settings do not apply.", 400);
    }
    const body = await readJson<{ shellPath?: string | null }>(request).catch(
      () => ({}) as { shellPath?: string | null },
    );
    const shellPath = String(body?.shellPath ?? "").trim();
    // Non-empty shellPath must point to an existing .exe; empty string clears it back to auto-detect.
    if (shellPath) {
      if (!/\.exe$/i.test(shellPath)) {
        return error("Please specify a bash executable (.exe)", 400);
      }
      if (!existsSync(shellPath)) {
        return error(`Path does not exist: ${shellPath}`, 400);
      }
    }
    updateSettings({ ...state.settings, shellPath });
    // Re-probe shell availability after shellPath changes and return updated status.
    refreshShellAvailability();
    return json({ status: "ok", shellPath, shell: shellStatusPayload() });
  }
  if (path === "settings/proxy/detect" && request.method === "POST") {
    // R1-7: Async cross-platform system proxy detection (Windows registry / GNOME gsettings).
    const detected = await detectSystemProxy();
    // Fall back to PAC detection only when no standard system proxy is found.
    const pac = detected ? null : ((await detectSystemPacUrl()) ?? null);
    return json({ detected: detected ?? null, pac });
  }
  if (path === "settings/proxy/status" && request.method === "GET") {
    return json(proxyStatusPayload(state.settings.proxyConfig));
  }
  if (path === "settings/proxy/test" && request.method === "POST") {
    // Test active proxy connectivity with explicit proxy option (bypassing env); defaults to generate_204.
    const { url } = resolveEffectiveProxy(state.settings.proxyConfig);
    if (!url) return json({ ok: false, error: "no_proxy" });
    let testUrl = "https://www.gstatic.com/generate_204";
    try {
      const body = await request.json();
      if (typeof body?.url === "string") {
        let u = body.url.trim();
        // Prepend https:// if the user entered a bare hostname like "example.com".
        if (u && !/^https?:\/\//i.test(u)) u = `https://${u}`;
        if (/^https?:\/\//i.test(u)) testUrl = u;
      }
    } catch { /* empty body uses default */ }
    const t0 = Date.now();
    try {
      const resp = await fetch(testUrl, {
        proxy: url,
        signal: AbortSignal.timeout(8000),
        redirect: "manual",
      });
      // Treat 2xx/3xx as reachable; 5xx indicates proxy error or unreachable target
      const ok = resp.status >= 200 && resp.status < 400;
      return json({ ok, status: resp.status, latencyMs: Date.now() - t0 });
    } catch (e) {
      return json({
        ok: false,
        error: e instanceof Error ? e.message : String(e),
        latencyMs: Date.now() - t0,
      });
    }
  }
  return null;
}
