// api/handlers/workspaces.ts — Workspace routes (agent mode, §5.4): CRUD, trust gate, files, AGENTS.md, terminal.

import type { Workspace } from "../../foundation/types";
import type { WorkspaceDto } from "../../foundation/types/dto";
import { createWorkspace, deleteWorkspace, getWorkspace, listWorkspaces, trustWorkspace, updateWorkspace, workspaceStatus } from "../../workspace";
import { deleteWorkspaceEntry, listWorkspaceDir, previewWorkspaceFile, readWorkspaceAgentsFile, renameWorkspaceEntry, revealWorkspaceEntry, writeWorkspaceAgentsFile } from "../../workspace/files";
import { mountedWorkspaceToolNames, refreshShellAvailability, shellAvailability } from "../../workspace/runtime";
import { error, json, readJson } from "../request";
import { getSandboxStatus } from "../../workspace/sandboxing/detect";
import { createSandboxedBashOperations } from "../../workspace/sandboxing/runners";

export function shellStatusPayload(): { available: boolean; error: string | null; mountedTools: string[] } {
  const shell = shellAvailability();
  return { available: shell.available, error: shell.error ?? null, mountedTools: [...mountedWorkspaceToolNames()] };
}

function toDto(workspace: Workspace): WorkspaceDto {
  return { ...workspace, status: workspaceStatus(workspace) };
}

export async function handleWorkspaceRoutes(request: Request, _url: URL, path: string): Promise<Response | null> {
  if (path === "workspaces" && request.method === "GET") {
    return json({ workspaces: listWorkspaces().map(toDto) });
  }

  if (path === "workspaces/sandbox-backends" && request.method === "GET") {
    return json(getSandboxStatus());
  }

  if (path === "workspaces" && request.method === "POST") {
    const body = await readJson<{ type?: string; name?: string; root?: string; sandboxBackend?: import("../../foundation/types").SandboxBackend; sandboxImage?: string }>(request);
    const type = String(body.type ?? "");
    if (type !== "managed" && type !== "folder") return error("type must be managed or folder", 400);
    try {
      return json({ workspace: toDto(createWorkspace({ type, name: body.name, root: body.root, sandboxBackend: body.sandboxBackend, sandboxImage: body.sandboxImage })) });
    } catch (err) {
      return error(err instanceof Error ? err.message : "Failed to create workspace", 400);
    }
  }

  // ---- Shell probe status (K3): must precede :id route so shell-status is not matched as an id ----
  if (path === "workspaces/shell-status" && request.method === "GET") {
    return json({ shell: shellStatusPayload() });
  }
  if (path === "workspaces/shell-status/refresh" && request.method === "POST") {
    refreshShellAvailability();
    return json({ shell: shellStatusPayload() });
  }

  const workspaceRoute = path.match(/^workspaces\/([^/]+)(?:\/(.*))?$/);
  if (!workspaceRoute) return null;
  const workspaceId = decodeURIComponent(workspaceRoute[1]);
  const sub = workspaceRoute[2] ?? "";

  if (!sub && request.method === "GET") {
    const workspace = getWorkspace(workspaceId);
    if (!workspace) return error("Workspace not found", 404);
    return json({ workspace: toDto(workspace) });
  }

  if (!sub && request.method === "PATCH") {
    // B6-1b: root can only be rebound for folder workspaces (validated in domain layer).
    const body = await readJson<{ name?: string; permissionPreset?: string; root?: string; sandboxBackend?: string; sandboxImage?: string }>(request);
    try {
      const updated = updateWorkspace(workspaceId, body);
      if (!updated) return error("Workspace not found", 404);
      return json({ workspace: toDto(updated) });
    } catch (err) {
      return error(err instanceof Error ? err.message : "Failed to update workspace", 400);
    }
  }

  // ---- File panel routes (M3-5, §4.4): path is relative to root, bounds checked in domain layer ----
  if (sub === "files" || sub.startsWith("files/")) {
    const workspace = getWorkspace(workspaceId);
    if (!workspace) return error("Workspace not found", 404);
    const relPath = _url.searchParams.get("path") ?? "";
    try {
      if (sub === "files" && request.method === "GET") {
        return json({ entries: listWorkspaceDir(workspace, relPath) });
      }
      if (sub === "files/content" && request.method === "GET") {
        return json({ preview: await previewWorkspaceFile(workspace, relPath) });
      }
      if (sub === "files/rename" && request.method === "POST") {
        const body = await readJson<{ path?: string; newName?: string }>(request);
        renameWorkspaceEntry(workspace, String(body.path ?? ""), String(body.newName ?? ""));
        return new Response(null, { status: 204 });
      }
      if (sub === "files" && request.method === "DELETE") {
        deleteWorkspaceEntry(workspace, relPath);
        return new Response(null, { status: 204 });
      }
      if (sub === "files/reveal" && request.method === "POST") {
        const body = await readJson<{ path?: string }>(request);
        revealWorkspaceEntry(workspace, String(body.path ?? ""));
        return new Response(null, { status: 204 });
      }
      return null;
    } catch (err) {
      return error(err instanceof Error ? err.message : "File operation failed", 400);
    }
  }

  // ---- AGENTS.md editor routes (P4, §3.3) ----
  if (sub === "agents-file") {
    const workspace = getWorkspace(workspaceId);
    if (!workspace) return error("Workspace not found", 404);
    try {
      if (request.method === "GET") {
        return json({ agentsFile: readWorkspaceAgentsFile(workspace) });
      }
      if (request.method === "PUT") {
        const body = await readJson<{ content?: string }>(request);
        return json({ agentsFile: writeWorkspaceAgentsFile(workspace, String(body.content ?? "")) });
      }
      return null;
    } catch (err) {
      return error(err instanceof Error ? err.message : "AGENTS.md operation failed", 400);
    }
  }

  // ---- Interactive terminal execution endpoint within workspace sandbox ----
  if (sub === "terminal/exec" && request.method === "POST") {
    const workspace = getWorkspace(workspaceId);
    if (!workspace) return error("Workspace not found", 404);
    const body = await readJson<{ command?: string; cwd?: string }>(request);
    const command = String(body.command ?? "").trim();
    if (!command) return error("Command cannot be empty", 400);

    const execCwd = body.cwd?.trim() || workspace.root;
    const ops = createSandboxedBashOperations(workspace.sandboxBackend || "local", {
      wslDistro: workspace.sandboxImage ?? undefined,
      dockerImage: workspace.sandboxImage ?? undefined,
    });

    let stdout = "";
    let stderr = "";
    try {
      const res = await ops.exec(command, execCwd, {
        onData: (chunk) => {
          stdout += chunk.toString("utf8");
        },
        timeout: 60,
      });
      return json({
        ok: (res.exitCode ?? 0) === 0,
        exitCode: res.exitCode ?? 0,
        stdout,
        stderr,
        cwd: execCwd,
      });
    } catch (err) {
      return json({
        ok: false,
        exitCode: -1,
        stdout,
        stderr: err instanceof Error ? err.message : String(err),
        cwd: execCwd,
      });
    }
  }

  if (sub === "trust" && request.method === "POST") {
    const trusted = trustWorkspace(workspaceId);
    if (!trusted) return error("Workspace not found", 404);
    return json({ workspace: toDto(trusted) });
  }

  if (!sub && request.method === "DELETE") {
    if (!deleteWorkspace(workspaceId)) return error("Workspace not found", 404);
    return new Response(null, { status: 204 });
  }

  return null;
}
