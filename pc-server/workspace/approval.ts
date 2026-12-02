// workspace/approval.ts — Workspace approval matrix and dangerous command detection (pure functions)
// Presets: confirm_each (approve write/edit/bash), balanced (approve outside-root write/edit & dangerous bash), full_access (auto-approve all).
// Two-phase approval: arg-free lower bound on card creation, final arg-aware check in pre-scan (monotonic: auto -> pending only).

import { isAbsolute, resolve, sep } from "node:path";
import type { JsonValue, WorkspacePermissionPreset } from "../foundation/types";
import { resolveToCwd } from "./tools/path-utils";

export const WORKSPACE_TOOL_NAMES = ["read", "write", "edit", "bash", "grep", "find", "ls"] as const;

/** Read-only workspace tools: always auto-approved across all presets. */
const READONLY_TOOL_NAMES: ReadonlySet<string> = new Set(["read", "grep", "find", "ls"]);

export type WorkspaceToolName = (typeof WORKSPACE_TOOL_NAMES)[number];

export function isWorkspaceToolName(name: string): name is WorkspaceToolName {
  return (WORKSPACE_TOOL_NAMES as readonly string[]).includes(name);
}

/** Arg-free lower bound for card creation: only non-readonly tools under confirm_each. */
export function workspaceToolNeedsApproval(tool: WorkspaceToolName, preset: WorkspacePermissionPreset): boolean {
  if (READONLY_TOOL_NAMES.has(tool)) return false;
  return preset === "confirm_each";
}

/** Lexical outside-root check (case-insensitive on Windows, no realpath). */
function isLexicallyOutsideRoot(absolutePath: string, root: string): boolean {
  const cmp = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  const target = cmp(resolve(absolutePath));
  const rootCmp = cmp(resolve(root));
  return target !== rootCmp && !target.startsWith(rootCmp.endsWith(sep) ? rootCmp : rootCmp + sep);
}

/** Lexical inside-root check (inverse of isLexicallyOutsideRoot). */
function isLexicallyInsideRoot(absolutePath: string, root: string): boolean {
  return !isLexicallyOutsideRoot(absolutePath, root);
}

/** Lexical resolution of session cwd without touching the filesystem. */
export function lexicalWorkspaceCwd(root: string, workspaceCwd: string | null | undefined): string {
  const raw = String(workspaceCwd ?? "").trim();
  if (!raw) return root;
  const absolute = isAbsolute(raw) ? resolve(raw) : resolve(root, raw);
  return isLexicallyOutsideRoot(absolute, root) ? root : absolute;
}

export interface WorkspaceCallContext {
  /** Workspace boundary root (absolute path). */
  root: string;
  /** Session working directory (always inside root). */
  cwd: string;
  /** Prefixes exempt from outside-root approval for write/edit under balanced preset (e.g. skills dir). */
  approvalExemptWritePrefixes?: readonly string[];
}

/** Final arg-aware approval check. Returns null if auto-approved, or a reason string (empty for preset-wide approval). */
export function workspaceCallApprovalReason(
  tool: WorkspaceToolName,
  preset: WorkspacePermissionPreset,
  args: Record<string, JsonValue>,
  ctx: WorkspaceCallContext,
): string | null {
  if (READONLY_TOOL_NAMES.has(tool) || preset === "full_access") return null;
  if (preset === "confirm_each") return "";
  if (tool === "bash") {
    const reason = findDangerousCommandReason(String(args.command ?? ""));
    return reason ? `Destructive command pattern: ${reason}` : null;
  }
  // balanced write/edit: require approval if target is outside workspace root.
  const raw = args.path;
  if (typeof raw !== "string" || !raw.trim()) return null;
  const resolved = resolveToCwd(raw, ctx.cwd);
  // Exempt writable prefixes (e.g. skills dir) skip outside-root approval.
  if (ctx.approvalExemptWritePrefixes?.some((prefix) => isLexicallyInsideRoot(resolved, prefix))) return null;
  return isLexicallyOutsideRoot(resolved, ctx.root)
    ? `Writes outside the workspace: ${resolved}`
    : null;
}

// Static list of catastrophic system-level commands [pattern, human-readable reason].
const DANGEROUS_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  // rm -rf targeting root, home, or drive root
  [/\brm\s+(-[a-zA-Z]*[rR][a-zA-Z]*f[a-zA-Z]*|-[a-zA-Z]*f[a-zA-Z]*[rR][a-zA-Z]*)\s+(["']?)(\/|~|\$HOME)\2(?=\s|$|[;&|)])/, "recursive force-delete of the filesystem root or home directory"],
  [/\brm\s+(-[a-zA-Z]*[rR][a-zA-Z]*f[a-zA-Z]*|-[a-zA-Z]*f[a-zA-Z]*[rR][a-zA-Z]*)\s+(["']?)(~|\$HOME)[/\\]/, "recursive force-delete under the home directory"],
  [/\brm\s+(-[a-zA-Z]*[rR][a-zA-Z]*f[a-zA-Z]*|-[a-zA-Z]*f[a-zA-Z]*[rR][a-zA-Z]*)\s+(["']?)\/(bin|boot|dev|etc|lib|proc|sys|usr|var)\b/, "recursive force-delete of a system directory"],
  [/\brm\s+(-[a-zA-Z]*[rR][a-zA-Z]*f[a-zA-Z]*|-[a-zA-Z]*f[a-zA-Z]*[rR][a-zA-Z]*)\s+(["']?)[A-Za-z]:[\\/]?\2(?=\s|$|[;&|)])/, "recursive force-delete of a drive root"],
  // Windows full-drive or system directory deletion
  [/\bdel\s+(\/[a-zA-Z]\s+)*\/s\b.*\s(["']?)[A-Za-z]:[\\/]?\2(?=\s|$|[;&|)])/i, "recursive delete of a drive root (del /s)"],
  [/\b(rd|rmdir)\s+\/s\b.*\s(["']?)[A-Za-z]:[\\/]?\2(?=\s|$|[;&|)])/i, "recursive removal of a drive root (rd /s)"],
  // Disk/filesystem destruction commands
  [/(?:^|[;&|(]\s*|\bsudo\s+)mkfs(\.\w+)?\b/, "filesystem format (mkfs)"],
  [/\bformat(\.com)?\s+[A-Za-z]:/i, "drive format"],
  [/(?:^|[;&|(]\s*|\bsudo\s+)diskpart\b/i, "disk partitioning tool (diskpart)"],
  [/\bdd\b[^;&|]*\bof=\/dev\/(sd[a-z]|hd[a-z]|nvme\d+n\d+|disk\d+)\b/, "raw write to a block device (dd)"],
  [/>\s*\/dev\/(sd[a-z]|hd[a-z]|nvme\d+n\d+)\b/, "raw write to a block device"],
  // System-level permission destruction / registry deletion
  [/\bchmod\s+(-[a-zA-Z]*R[a-zA-Z]*\s+)?[0-7]{3,4}\s+\/\s*(?:$|[;&|)])/, "recursive permission change on filesystem root"],
  [/\breg\s+delete\s+(["']?)HK(LM|EY_LOCAL_MACHINE)\b/i, "registry hive deletion (HKLM)"],
  // Fork bomb
  [/:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;?\s*:/, "fork bomb"],
  // Pipes and host shells. Balanced mode still auto-approves ordinary commands.
  [/\|\s*(sudo\s+)?(ba)?sh\b/, "pipe into a shell"],
  [/\|\s*(zsh|fish|ksh|dash|pwsh|powershell|cmd)(\.exe)?\b/i, "pipe into a shell"],
  [/(?:^|[;&|(`]\s*|\bsudo\s+)(powershell|pwsh)(\.exe)?\b/i, "PowerShell invocation"],
  [/\b(pc-data|state\.json)\b|\.ssh[/\\]|id_rsa\b|id_ed25519\b/i, "command references the data directory or a private key"],
];

/** Returns a human-readable reason if matched, or null. */
export function findDangerousCommandReason(command: string): string | null {
  const normalized = command.trim();
  if (!normalized) return null;
  for (const [pattern, reason] of DANGEROUS_PATTERNS) {
    if (pattern.test(normalized)) return reason;
  }
  return null;
}
