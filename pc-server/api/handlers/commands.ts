// api/handlers/commands.ts — Slash command availability manifest
//
// GET /api/commands?conversationId=xxx
// Server is the single source of truth for availability (engine routing data lives server-side; spec §3.3): frontend only consumes
// the manifest for autocomplete/highlighting/blocking and must not decide on its own. Non-existent conversations (unsaved/deleted) return an empty
// manifest — without a conversation there is no target, so the command surface is closed ("disabled means absent").

import { getConversation } from "../../conversations";
import { resolveEngineForConversation } from "../../conversations/orchestrator";
import { resolveAvailableCommands } from "../../commands/registry";
import { json } from "../request";

export async function handleCommandRoutes(request: Request, url: URL, path: string): Promise<Response | null> {
  if (path === "commands" && request.method === "GET") {
    const conversationId = url.searchParams.get("conversationId") ?? "";
    const conversation = conversationId ? getConversation(conversationId) : null;
    if (!conversation) return json({ commands: [] });
    const engineKind = resolveEngineForConversation(conversation).kind;
    return json({ commands: resolveAvailableCommands(engineKind) });
  }
  return null;
}
