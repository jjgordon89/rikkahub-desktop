// search/helpers.ts — Shared search result shaping and service selection helpers.

import type { JsonValue } from "../foundation/types";
import { domainOfUrl, faviconForUrl } from "../foundation/utils";
import { state } from "../persistence/json-store";

export function selectedSearchService() {
  return (state.settings.searchServices[state.settings.searchServiceSelected] ??
    state.settings.searchServices[0] ??
    { type: "bing_local", name: "Bing" }) as Record<string, JsonValue>;
}

export function nameOfSearchService(service: Record<string, JsonValue>) {
  return String(service.name ?? service.type ?? "Search");
}

export function searchResultSize(service: Record<string, JsonValue>) {
  // Mirror Android: each *.SearchService.kt directly uses `commonOptions.resultSize` (default 10
  // in SearchService.kt:94) with no upper clamp — Tavily/Perplexity/Brave/Exa/etc. all forward
  // the raw value to the upstream API. The earlier PC code had a hard-coded `Math.min(10, …)`
  // that silently capped requests at 10 even when the user had configured 15+ in settings;
  // that cap was invented, not ported, and contradicted the user-visible result-count input which
  // has no max attribute. PC keeps the per-service `service.resultSize` field for backward
  // compat with the UI, falling back to the Android-equivalent global `searchCommonOptions.resultSize`.
  const serviceSize = Number(service.resultSize ?? 0);
  const commonSize = Number(state.settings.searchCommonOptions?.resultSize ?? 10);
  // Lower bound 1 prevents nonsensical zero/negative requests. No upper bound — match Android.
  return Math.max(1, serviceSize || commonSize || 10);
}

export function searchResult(index: number, item: { title?: unknown; url?: unknown; text?: unknown }) {
  const url = String(item.url ?? "");
  return {
    id: `${index + 1}`,
    title: String(item.title ?? url),
    url,
    domain: domainOfUrl(url),
    icon: faviconForUrl(url),
    text: String(item.text ?? ""),
  };
}

export async function parseJsonResponse(response: Response) {
  const text = await response.text();
  try {
    return { text, raw: text ? JSON.parse(text) : {} };
  } catch {
    return { text, raw: { text } };
  }
}
