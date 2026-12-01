// tools/mcp-headers.ts — Single source of truth for MCP custom request header shapes (commonOptions.headers).
//
// Cross-platform contract: Android McpCommonOptions.headers is List<Pair<String,String>>, serialized by
// kotlinx as `[{"first": name, "second": value}]` — the only storage shape the mobile app can decode.
// Historically PC settings showed `[["name","value"]]` tuple examples and some hand-written `{key/name, value}`.
// Reads accept all three shapes; writes always normalize to {first, second}.
//
// Discipline: zero Bun/Node imports — web-ui reuses this module directly via @server.

export interface McpHeaderPair {
  first: string;
  second: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Read any legacy shape into an ordered {name, value} list. Rows with empty names are preserved for in-progress edits; callers skip them. */
export function readMcpHeaders(raw: unknown): Array<{ name: string; value: string }> {
  if (!Array.isArray(raw)) return [];
  const result: Array<{ name: string; value: string }> = [];
  for (const header of raw) {
    if (Array.isArray(header)) {
      result.push({ name: String(header[0] ?? ""), value: String(header[1] ?? "") });
    } else if (isRecord(header)) {
      result.push({
        name: String(header.first ?? header.key ?? header.name ?? ""),
        value: String(header.second ?? header.value ?? ""),
      });
    }
  }
  return result;
}

/** Storage shape: matches Android Pair serialization verbatim. */
export function toMcpHeaderPairs(items: ReadonlyArray<{ name: string; value: string }>): McpHeaderPair[] {
  return items.map((item) => ({ first: item.name, second: item.value }));
}

/** Convert any shape to storage shape (shared by writes and cross-platform export). */
export function normalizeMcpHeaders(raw: unknown): McpHeaderPair[] {
  return toMcpHeaderPairs(readMcpHeaders(raw));
}
