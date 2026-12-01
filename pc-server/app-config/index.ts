// app-config/index.ts — App-level UI/theme/shortcut/port/JWT config slice
// Discipline: depends only on foundation/types/settings, not server.ts or global state.

import { saveState, state } from "../persistence/json-store";
import { broadcastList, broadcastSettings } from "../api/sse";
import { applyEffectiveProxy, resolveEffectiveProxy } from "../foundation/net";
import { reconcileMcpHealth } from "../tools/mcp-health";
import type { AppConfig, Settings } from "../foundation/types/settings";

export type { AppConfig } from "../foundation/types/settings";

export function selectAppConfig(settings: Settings): AppConfig {
  return {
    dynamicColor: settings.dynamicColor,
    themeId: settings.themeId,
    developerMode: settings.developerMode,
    displaySetting: settings.displaySetting,
    preferredPort: settings.preferredPort,
    workspaceLastPermissionPreset: settings.workspaceLastPermissionPreset,
    keybindings: settings.keybindings,
    webServerJwtEnabled: settings.webServerJwtEnabled,
  };
}

export function patchAppConfig(settings: Settings, patch: Partial<AppConfig>): Settings {
  return { ...settings, ...patch };
}

export function updateSettings(next: Settings) {
  // Log proxy config changes; the fetch interceptor reads resolveEffectiveProxy per request.
  const prevProxyUrl = resolveEffectiveProxy(state.settings.proxyConfig).url;
  state.settings = next;
  saveState();
  broadcastSettings();
  broadcastList();
  // MCP Health Supervisor (7.2): reconcile probed server set on config/assistant changes (idempotent).
  reconcileMcpHealth();
  const newProxyUrl = resolveEffectiveProxy(state.settings.proxyConfig).url;
  if (newProxyUrl !== prevProxyUrl) {
    applyEffectiveProxy(state.settings.proxyConfig);
  }
}
