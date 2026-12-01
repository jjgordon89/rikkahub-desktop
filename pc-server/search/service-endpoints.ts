// search/service-endpoints.ts — Search service endpoint registry (shared frontend/backend source of truth)
//
// Any search service with a fixed HTTP endpoint supports a custom base URL (relay/proxy);
// empty = official base. bing_local (local HTML) and custom_js (URL in user script) are excluded.
//
// Semantics: swap origin, keep canonical path (matching chat provider baseUrl). If the user pastes
// a full endpoint ending in a canonical path (e.g. /search or legacy grok customUrl), strip and rejoin idempotently.
//
// Field strategy: unified `url` field; Android legacy fields (grok=customUrl, jina=searchUrl) are kept
// as fallbacks and UI bindings so PC<->Android backup round-trips remain intact.
//
// Discipline: zero imports, pure data and functions — web-ui imports this directly via @server.

/** Endpoint topology for a single search service. */
export interface SearchServiceEndpointSpec {
  /** Official base URL (origin only, no path). Empty = self-hosted, custom URL required. */
  readonly base: string;
  /** Canonical search path; empty = base URL itself is the endpoint (Jina/Tinyfish). */
  readonly search: string;
  /** Canonical scrape/fetch path; set only for services supporting scrape (Exa/Ollama/Tinyfish). */
  readonly fetch?: string;
  /** Official base URL when fetch uses a different host than search (Tinyfish only: api.fetch.* vs api.search.*). */
  readonly fetchBase?: string;
  /** Legacy Android custom URL field name: grok=customUrl, jina=searchUrl. */
  readonly legacyFields?: readonly string[];
}

/** Endpoint topologies for all configurable search services (ordered to match runSearchWeb). */
export const SEARCH_SERVICE_ENDPOINTS: Readonly<Record<string, SearchServiceEndpointSpec>> = {
  tavily: { base: "https://api.tavily.com", search: "/search" },
  rikkahub: { base: "https://api.rikka-ai.com", search: "/v1/search" },
  exa: { base: "https://api.exa.ai", search: "/search", fetch: "/contents" },
  serper: { base: "https://google.serper.dev", search: "/search" },
  brave: { base: "https://api.search.brave.com", search: "/res/v1/web/search" },
  searxng: { base: "", search: "/search" },
  tinyfish: { base: "https://api.search.tinyfish.ai", search: "", fetch: "", fetchBase: "https://api.fetch.tinyfish.ai" },
  perplexity: { base: "https://api.perplexity.ai", search: "/search" },
  linkup: { base: "https://api.linkup.so", search: "/v1/search" },
  ollama: { base: "https://ollama.com", search: "/api/web_search", fetch: "/api/web_fetch" },
  jina: { base: "https://s.jina.ai/", search: "", legacyFields: ["searchUrl"] },
  firecrawl: { base: "https://api.firecrawl.dev", search: "/v2/search" },
  grok: { base: "https://api.x.ai/v1", search: "/responses", legacyFields: ["customUrl"] },
};

type ServiceLike = Record<string, unknown>;

function entryOf(type: string | null | undefined): SearchServiceEndpointSpec | undefined {
  return SEARCH_SERVICE_ENDPOINTS[String(type ?? "").trim().toLowerCase()];
}

/** Whether this service type supports a custom endpoint URL (controls UI input and badge). */
export function hasServiceEndpoint(type: string | null | undefined): boolean {
  return entryOf(type) !== undefined;
}

/** Official base URL for UI placeholder. Returns empty string for self-hosted services (searxng). */
export function serviceEndpointBase(type: string | null | undefined): string {
  return entryOf(type)?.base ?? "";
}

/** Storage/UI field name for custom endpoint: `url` by default, legacy field for grok/jina. */
export function customUrlFieldOf(type: string | null | undefined): string {
  const legacy = entryOf(type)?.legacyFields;
  return legacy && legacy.length > 0 ? legacy[0] : "url";
}

/** Read custom base URL: prefers `url`, falls back to legacy Android fields (customUrl/searchUrl). */
function customBaseOf(service: ServiceLike, entry: SearchServiceEndpointSpec): string {
  for (const field of ["url", ...(entry.legacyFields ?? [])]) {
    const value = String(service[field] ?? "").trim();
    if (value) return value;
  }
  return "";
}

/** All canonical paths for this service type (used for suffix stripping). */
function canonicalPaths(entry: SearchServiceEndpointSpec): string[] {
  const paths = [entry.search, entry.fetch]
    .filter((path): path is string => typeof path === "string" && path !== "");
  return [...new Set(paths)];
}

/** Strip trailing canonical paths before rejoining. Only called when appending a non-empty path;
 *  pathless services (Jina) preserve the user's raw value verbatim. */
function stripCanonicalPaths(value: string, paths: string[]): string {
  let out = value.replace(/\/+$/, "");
  for (;;) {
    const hit = paths.find((path) => out.length > path.length && out.toLowerCase().endsWith(path.toLowerCase()));
    if (!hit) return out;
    out = out.slice(0, out.length - hit.length).replace(/\/+$/, "");
  }
}

/** Tinyfish uses a separate scrape host (api.fetch.* vs api.search.*): rewrite `search.` label
 *  to `fetch.` in custom bases; leave relays without that label unchanged. */
function swapSearchHostLabel(url: string): string {
  try {
    const parsed = new URL(url);
    if (!/(^|\.)search\./.test(parsed.hostname)) return url;
    parsed.hostname = parsed.hostname.replace(/(^|\.)search\./, "$1fetch.");
    return parsed.toString();
  } catch {
    return url; // Incomplete URL: pass through as-is for upstream error reporting
  }
}

/** Resolve the effective request endpoint, or null if unresolvable (unregistered type, empty searxng URL,
 *  or fetch requested on a search-only service). kind: 'search' | 'fetch'. */
export function resolveServiceEndpoint(service: ServiceLike, kind: "search" | "fetch" = "search"): string | null {
  const entry = entryOf(String(service.type ?? ""));
  if (!entry) return null;
  const custom = customBaseOf(service, entry);
  let base: string;
  let path: string;
  if (kind === "search") {
    base = custom || entry.base;
    path = entry.search;
  } else {
    if (entry.fetch === undefined && entry.fetchBase === undefined) return null;
    // Separate official fetch base (tinyfish); custom base rewrites search. -> fetch.
    base = custom ? (entry.fetchBase ? swapSearchHostLabel(custom) : custom) : (entry.fetchBase ?? entry.base);
    path = entry.fetch ?? "";
  }
  if (!base) return null;
  if (path === "") return base;
  return `${stripCanonicalPaths(base, canonicalPaths(entry))}${path}`;
}

/** Whether this entry uses an effective custom base (for UI badge): custom value resolves differently from official. */
export function hasCustomServiceEndpoint(service: ServiceLike): boolean {
  const entry = entryOf(String(service.type ?? ""));
  if (!entry) return false;
  if (!customBaseOf(service, entry)) return false;
  const blanked: ServiceLike = { ...service, url: "" };
  for (const field of entry.legacyFields ?? []) blanked[field] = "";
  return resolveServiceEndpoint(service) !== resolveServiceEndpoint(blanked);
}

/** Deterministic resolve for a known type branch; throws a descriptive error if unresolvable (e.g. empty searxng URL). */
export function requireServiceEndpoint(service: ServiceLike, kind: "search" | "fetch" = "search"): string {
  const endpoint = resolveServiceEndpoint(service, kind);
  if (endpoint) return endpoint;
  const type = String(service.type ?? "").trim() || "unknown";
  if (type === "searxng") throw new Error("SearXNG request URL is empty");
  throw new Error(`Search service "${type}" has no ${kind} endpoint`);
}
