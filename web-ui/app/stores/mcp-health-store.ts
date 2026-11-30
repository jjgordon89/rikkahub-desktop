// MCP connection health store: subscribes to mcp_health snapshots on /api/events.
// Only toasts once for actionable failures (auth expired / persistent failure), ignoring transient network blips.
import { useEffect } from "react";
import { create } from "zustand";
import { toast } from "sonner";

import { onAppEvent } from "~/services/app-events";
import i18n from "~/i18n";
import type { McpHealthEntryDto, McpHealthSnapshotDto } from "~/types";

interface McpHealthStoreState {
  /** serverId -> health entry (only enabled servers selected by at least one assistant). */
  health: McpHealthSnapshotDto;
  setHealth: (snapshot: McpHealthSnapshotDto) => void;
}

export const useMcpHealthStore = create<McpHealthStoreState>((set) => ({
  health: {},
  setHealth: (health) => set({ health }),
}));

/** Health entry for a single server (used by settings status indicator). */
export function useMcpServerHealth(serverId: string): McpHealthEntryDto | undefined {
  return useMcpHealthStore((s) => s.health[serverId]);
}

/** Notify at most once per (server, failure kind) until the server recovers. */
const notifiedFailures = new Set<string>();

function notifyIfActionable(serverId: string, entry: McpHealthEntryDto): void {
  if (entry.status !== "failed") {
    // Clear notified marker on recovery so future failures notify again.
    notifiedFailures.delete(serverId);
    return;
  }
  // Only notify on actionable failures (auth expired, config error, persistent failure); skip network_transient.
  const actionable = entry.kind === "auth_expired" || entry.kind === "config_error" || entry.kind === "server_unavailable";
  if (!actionable) return;
  const key = `${serverId}:${entry.kind}`;
  if (notifiedFailures.has(key)) return;
  notifiedFailures.add(key);
  toast.error(i18n.t(`settings:mcp.health_notify.${entry.kind}`, { defaultValue: entry.message }), {
    duration: 8000,
  });
}

/** Subscribe to mcp_health on the shared /api/events channel (called once at root). */
export function useMcpHealthSubscription(): void {
  const setHealth = useMcpHealthStore((s) => s.setHealth);
  useEffect(() => {
    return onAppEvent("mcp_health", (snapshot) => {
      const prev = useMcpHealthStore.getState().health;
      setHealth(snapshot);
      // Trigger deduplicated notification on transition into an actionable failed state.
      for (const [serverId, entry] of Object.entries(snapshot)) {
        const prevEntry = prev[serverId];
        // Only evaluate when entering failed or when failure kind changes.
        if (entry.status === "failed" && prevEntry?.status === "failed" && prevEntry.kind === entry.kind) continue;
        notifyIfActionable(serverId, entry);
      }
      // Clear notification markers for servers removed from the snapshot.
      for (const serverId of Object.keys(prev)) {
        if (!(serverId in snapshot)) notifiedFailures.delete(serverId);
      }
    });
  }, [setHealth]);
}
