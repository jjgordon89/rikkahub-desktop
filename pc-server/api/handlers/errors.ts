// api/handlers/errors.ts — App error channel routes (P2-1 batch 2): errors/recent, errors/clear (push via /api/events).
// Rule: channel I/O only; error creation and merging semantics live in observability/app-errors.ts.

import { clearAppErrors, recentAppErrors } from "../../observability/app-errors";
import { json } from "../request";

// Error snapshots/deltas are multiplexed into /api/events (app_errors_snapshot / app_error events).
export async function handleErrorRoutes(request: Request, _url: URL, path: string): Promise<Response | null> {
  if (path === "errors/recent" && request.method === "GET") {
    return json({ errors: recentAppErrors() });
  }
  if (path === "errors/clear" && request.method === "POST") {
    clearAppErrors();
    return json({ status: "ok" });
  }
  return null;
}
