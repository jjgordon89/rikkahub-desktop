// api/router.ts — API route dispatch table (domain handlers split under handlers/).
// Rule: preserve evaluation order; cross-domain matchers are disjoint.

import { JsonBodyError, error } from "./request";
import { handleCommandRoutes } from "./handlers/commands";
import { handleConversationRoutes } from "./handlers/conversations";
import { handleDataRoutes } from "./handlers/data";
import { handleErrorRoutes } from "./handlers/errors";
import { handleFileRoutes } from "./handlers/files";
import { handleMediaRoutes } from "./handlers/media";
import { handleMemoryRoutes } from "./handlers/memory";
import { handleSettingsRoutes } from "./handlers/settings";
import { handleSkillRoutes } from "./handlers/skills";
import { handleSystemRoutes } from "./handlers/system";
import { handleUpdateRoutes } from "./handlers/update";
import { handleWorkspaceRoutes } from "./handlers/workspaces";
import { handleSubAgentRoutes } from "./handlers/subagents";
import { handleAutomationRoutes } from "./handlers/automation";
import { handleRemoteRoutes } from "./handlers/remote";
import { handleBrowserRoutes } from "./handlers/browser";
import { handleProviderAccountRoutes } from "./handlers/provider-accounts";

const handlers = [
  handleProviderAccountRoutes,
  handleSystemRoutes,
  handleSettingsRoutes,
  handleMemoryRoutes,
  handleCommandRoutes,
  handleConversationRoutes,
  handleWorkspaceRoutes,
  handleSubAgentRoutes,
  handleAutomationRoutes,
  handleRemoteRoutes,
  handleBrowserRoutes,
  handleFileRoutes,
  handleSkillRoutes,
  handleDataRoutes,
  handleUpdateRoutes,
  handleMediaRoutes,
  handleErrorRoutes,
] as const;

export async function routeApi(request: Request, url: URL) {
  const path = url.pathname.replace(/^\/api\/?/, "");
  for (const handler of handlers) {
    let response: Response | null;
    try {
      response = await handler(request, url, path);
    } catch (err) {
      if (err instanceof JsonBodyError) return error("Malformed JSON body", 400);
      throw err;
    }
    if (response) return response;
  }
  console.warn(`[404] ${request.method} /api/${path}`);
  return error("Not found", 404);
}
