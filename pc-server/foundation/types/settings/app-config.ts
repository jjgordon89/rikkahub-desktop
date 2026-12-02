import type { JsonValue } from "..";

export interface AppConfig {
  dynamicColor: boolean;
  themeId: string;
  developerMode: boolean;
  displaySetting: Record<string, JsonValue>;
  preferredPort: number | null;
  /** PC-only: last workspace permission tier chosen by the user (default memory for new workspaces);
   *  null = never chosen, new workspaces default to balanced. */
  workspaceLastPermissionPreset: string | null;
  keybindings: Record<string, JsonValue>;
  webServerJwtEnabled: boolean;
  /** PC-only: explicit anonymous-usage choice. undefined = release builds report and
   *  source runs do not. RIKKAHUB_ANALYTICS=0/1 overrides this. Stripped on Android export. */
  analyticsEnabled?: boolean;
  /** PC-only: HMAC-derived hash of the built-in access password in Settings (P1). undefined/empty = unset.
   *  Never stored in plaintext or sent to frontend (only exposed via webPasswordConfigured boolean); stripped on to-android export
   *  (same as shellPath, sensitive + PC-only), kept in pc-backup for PC-to-PC restore. */
  webPasswordHash?: string;
  /** PC-only: custom bash executable path (e.g. C:\cygwin64\bin\bash.exe).
   *  Empty string = unspecified; getShellConfig auto-detects (system Git Bash -> bundled fallback).
   *  Machine-specific absolute path, stripped on backup export (meaningless for PC->APP / cross-machine, see backup/export.ts stripPcOnly). */
  shellPath?: string;
  /** PC-only: structured degradation report from the latest cloud (WebDAV/S3) restore (B2). Streaming restore has no import
   *  summary card, so skipped/degraded counts are stored here and pushed via settings SSE to the frontend Data page. Recorded only, not exported. */
  lastRestoreReport?: {
    finishedAt: string;
    source: string;
    filesDeduped: number;
    dbReadError: string | null;
    messageNodesUnreadable: number;
  } | null;
}
