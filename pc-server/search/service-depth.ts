// search/service-depth.ts — Search depth parameter registry (single source for frontend & backend)
//
// Only three services actually consume depth: registered = show depth selector, unregistered = hide (the other 13 + custom_js ignore it,
// so showing a dropdown would be a no-op). Options and defaults match Android Options (SearchService.kt defaults +
// SettingSearchDetailPage.kt segmented options, verified 2026-10-04) for cross-platform backup round-trip parity:
//   - tavily:   basic | advanced, default advanced (TavilySearchService.kt `depth.ifEmpty { "advanced" }`).
//               Vendor docs (docs.tavily.com search_depth, 2026-10-04) also list fast/ultra-fast; not exposed on Android, not registered.
//   - linkup:   standard | deep, default standard. Vendor docs (docs.linkup.so, 2026-10-04) also list flash/fast, same as above.
//   - rikkahub: standard | deep, default standard.
// Out-of-range legacy values (old settings page offered the union basic/standard/advanced for all types) fall back to default
// so unrecognized values are never sent to vendors.
//
// Rule: zero imports, pure data & functions — web-ui imports directly via `@server` (same pattern as service-endpoints).

export interface SearchDepthSpec {
  readonly values: readonly string[];
  readonly fallback: string;
}

export const SEARCH_DEPTH_OPTIONS: Readonly<Record<string, SearchDepthSpec>> = {
  tavily: { values: ["basic", "advanced"], fallback: "advanced" },
  linkup: { values: ["standard", "deep"], fallback: "standard" },
  rikkahub: { values: ["standard", "deep"], fallback: "standard" },
};

/** Depth registry entry for this type (unregistered = service does not consume depth, hidden in UI). */
export function searchDepthSpecOf(type: string | null | undefined): SearchDepthSpec | undefined {
  return SEARCH_DEPTH_OPTIONS[String(type ?? "").trim().toLowerCase()];
}

/** Effective depth value to send: user value if in range, otherwise default. Returns undefined for unregistered types. Same logic used by frontend display. */
export function resolveSearchDepth(service: Record<string, unknown>): string | undefined {
  const spec = searchDepthSpecOf(String(service.type ?? ""));
  if (!spec) return undefined;
  const value = String(service.depth ?? "").trim();
  return spec.values.includes(value) ? value : spec.fallback;
}
