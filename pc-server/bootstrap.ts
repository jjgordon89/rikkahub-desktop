// bootstrap.ts — Explicit startup orchestration (audit 0-3/8-4/1-8/R1-1)
// Previously startup depended on import evaluation order and top-level side effects
// (state-load migrations, conversation timers, api/sse wiring).
//
// R1-1: async bootstrap invoked by server.ts after Bun.serve binds and prints RIKKAHUB_PORT,
// so large one-time migrations don't trigger shell startup timeouts. While migrating,
// /api returns 503 via foundation/startup-gate and the frontend shows migration progress.
//
// Instance lock (1-5) also moved to server.ts so lock conflicts exit before printing the port.
//

import { applyEffectiveProxy, installProxyFetchInterceptor, primeSystemProxyCache } from "./foundation/net";
import { installLlmRequestLogInterceptor } from "./pi-engine/llm-request-log";
import { setStartupPhase } from "./foundation/startup-gate";
import { saveState, setState, state } from "./persistence/json-store";
import { loadState } from "./persistence/state-load";
import { getConversationsDb, initConversationsRuntime } from "./conversations";
import { repairForkNodeTheft } from "./conversations/fork-repair";
import { initSseWiring } from "./api/sse";
import { initMcpHealthBroadcast } from "./api/sse";
import { startMcpHealthSupervisor } from "./tools/mcp-health";
import { ensureAutomationTables } from "./automation/db";
import { automationScheduler } from "./automation/scheduler";
import { ensureSshTables } from "./ssh/db";
import { ensureTelegramTables, getTelegramConfig } from "./telegram/db";
import { telegramBotService } from "./telegram/bot-service";

export async function bootstrap(): Promise<void> {
  // 1) Load state + one-time migration chain (SQLite import, memory split, attachment dedup, .tmp cleanup).
  //    R1-1: batched commits and per-file yields keep the startup status endpoint responsive.
  setStartupPhase("load-state");
  setState(await loadState());
  state.launchCount += 1;

  // 2) Proxy interceptor: must install before first outbound fetch, otherwise Bun snapshots env
  //    and later proxy changes won't take effect. /api returns 503 until ready.
  installProxyFetchInterceptor(() => state.settings.proxyConfig);
  // 2b) Workspace LLM logging wrapper (log issue 1): wraps proxy interceptor so pi SDK's
  //     internal LLM fetches log via AsyncLocalStorage into the unified addLog pipeline.
  installLlmRequestLogInterceptor();
  // R1-7: system proxy detection (reg query/gsettings) is async; interceptor reads cache per-request.
  // Warm up once here so the first outbound request has the right system proxy
  // (stale-while-revalidate on TTL expiry, never blocking the event loop).
  await primeSystemProxyCache();
  applyEffectiveProxy(state.settings.proxyConfig);

  // 3) Conversation runtime: working set wiring + idle eviction timer.
  initConversationsRuntime();

  // 3b) Legacy fork bug repair: restore stolen prefix nodes before ready (idempotent, mostly
  //     read-only scan; failures are logged without blocking startup).
  try {
    const db = getConversationsDb();
    if (db) {
      const outcome = repairForkNodeTheft(db);
      if (outcome.repaired > 0 || outcome.skipped > 0) {
        console.log(`[fork-repair] Done: repaired ${outcome.repaired} conversations, skipped ${outcome.skipped}`);
      }
    }
  } catch (err) {
    console.error("[fork-repair] Repair failed (non-fatal):", err);
  }

  // 4) SSE wiring: working set "UI active" predicate + error center SSE broadcast.
  initSseWiring();

  // 4b) MCP Health Supervisor (7.2): engine-agnostic background health probe & reconnect.
  //     Probes active servers asynchronously on startup without blocking.
  const mcpSupervisor = startMcpHealthSupervisor({
    getServers: () => (state.settings.mcpServers as Array<Record<string, import("./foundation/types").JsonValue>>),
    getAssistants: () => state.settings.assistants,
  });
  initMcpHealthBroadcast(() => mcpSupervisor.snapshot());

  // 5) 1-8: persist startup normalization results (backfills/migration flags) and launchCount immediately.
  //    Previously kept only in memory, causing read-only sessions to re-run normalization every launch.
  //
  setStartupPhase("finalize");
  saveState();

  // 6) Automation scheduler (Cron / one-shot tasks / workflows)
  try {
    ensureAutomationTables();
    automationScheduler.start();
  } catch (err) {
    console.error("[automation] Failed to start scheduler:", err);
  }

  // 7) Remote SSH and Telegram bot services
  try {
    ensureSshTables();
    ensureTelegramTables();
    const tgConfig = getTelegramConfig();
    if (tgConfig?.enabled && tgConfig.botToken) {
      void telegramBotService.start();
    }
  } catch (err) {
    console.error("[remote] Failed to initialize remote services:", err);
  }
}
