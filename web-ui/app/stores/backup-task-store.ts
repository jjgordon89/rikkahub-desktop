// Module-level state for long-running Data > Backup & Restore tasks (local export/import, WebDAV/S3).
// Survives settings tab switches/close so progress and disabled states persist until completion,
// preventing concurrent duplicate imports/restores. In-memory only (not persisted).

import { create } from "zustand";

export interface RemoteBackupItem {
  href: string;
  displayName: string;
  size: number;
  lastModified: string;
}

export interface BackupProgress {
  message: string;
  percent: number;
}

export type ImportPhase = "idle" | "uploading" | "processing";

export type RemoteKind = "webdav" | "s3";

export interface RemoteTaskState {
  /** Active operation: "" when idle, else "list" | "test" | "backup" | "restore:<name>" | "delete:<name>". */
  busy: string;
  progress: BackupProgress | null;
  items: RemoteBackupItem[];
}

interface BackupTaskState {
  exporting: boolean;
  /** Downloaded / total bytes; 0 when total is unknown (e.g. during archive build). */
  exportLoaded: number;
  exportTotal: number;
  importing: boolean;
  importPhase: ImportPhase;
  importProgress: number;
  remote: Record<RemoteKind, RemoteTaskState>;
}

const IDLE_REMOTE: RemoteTaskState = { busy: "", progress: null, items: [] };

export const useBackupTaskStore = create<BackupTaskState>(() => ({
  exporting: false,
  exportLoaded: 0,
  exportTotal: 0,
  importing: false,
  importPhase: "idle",
  importProgress: 0,
  remote: { webdav: IDLE_REMOTE, s3: IDLE_REMOTE },
}));

export function patchBackupTask(patch: Partial<Omit<BackupTaskState, "remote">>): void {
  useBackupTaskStore.setState(patch);
}

export function patchRemoteTask(kind: RemoteKind, patch: Partial<RemoteTaskState>): void {
  useBackupTaskStore.setState((state) => ({
    remote: { ...state.remote, [kind]: { ...state.remote[kind], ...patch } },
  }));
}
