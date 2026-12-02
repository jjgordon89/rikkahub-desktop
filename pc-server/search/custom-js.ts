// search/custom-js.ts — In-process custom_js search/scrape execution helpers.
// NOTE: scripts run via AsyncFunction in the server process (unsandboxed by design today).

import type { JsonValue } from "../foundation/types";
import { fetchWithTimeout } from "../foundation/net";
import { isRecord } from "../foundation/utils";
import { nameOfSearchService, searchResult } from "./helpers";

export async function customJsHttpRequest(
  url: string,
  method = "GET",
  headersValue: unknown = {},
  bodyValue: unknown = null,
) {
  const headers = isRecord(headersValue) ? Object.fromEntries(Object.entries(headersValue).map(([key, value]) => [key, String(value)])) : {};
  const body = bodyValue == null || String(method).toUpperCase() === "GET" || String(method).toUpperCase() === "HEAD"
    ? undefined
    : (typeof bodyValue === "string" ? bodyValue : JSON.stringify(bodyValue));
  const response = await fetchWithTimeout(url, {
    method: String(method || "GET").toUpperCase(),
    headers,
    body,
  });
  const text = await response.text();
  return {
    status: response.status,
    ok: response.ok,
    statusText: response.statusText,
    url: response.url,
    body: text,
  };
}

export async function runCustomJsFunction(script: string, invocation: string, args: JsonValue[]) {
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const userFetch = async (targetUrl: string, options: Record<string, JsonValue> = {}) => {
    const response = await customJsHttpRequest(
      targetUrl,
      String(options.method ?? "GET"),
      options.headers,
      options.body,
    );
    return {
      status: response.status,
      ok: response.ok,
      statusText: response.statusText,
      url: response.url,
      text: async () => response.body,
      json: async () => JSON.parse(response.body),
    };
  };
  const fn = new AsyncFunction("fetch", "args", `"use strict";\n${script}\nconst result = ${invocation}.apply(null, args);\nreturn await result;`);
  return await fn(userFetch, args);
}

export async function runCustomJsSearch(service: Record<string, JsonValue>, query: string, maxResults: number) {
  const script = String(service.searchScript ?? "").trim();
  if (!script) throw new Error("Custom JS search script is empty");
  const raw = await runCustomJsFunction(script, "search", [query, maxResults]);
  const items = Array.isArray(raw?.items) ? raw.items : [];
  return {
    query,
    service: nameOfSearchService(service),
    answer: raw?.answer,
    items: items.slice(0, maxResults).map((item: any, index: number) =>
      searchResult(index, { title: item.title, url: item.url, text: item.text ?? item.content ?? item.snippet }),
    ),
  };
}

export async function runCustomJsScrape(service: Record<string, JsonValue>, target: string) {
  const script = String(service.scrapeScript ?? "").trim();
  if (!script) throw new Error("Custom JS scrape script is empty");
  const raw = await runCustomJsFunction(script, "scrape", [[target]]);
  const item = Array.isArray(raw?.urls) ? raw.urls[0] : raw;
  return {
    url: String(item?.url ?? target),
    title: item?.metadata?.title ?? item?.title,
    description: item?.metadata?.description ?? item?.description,
    language: item?.metadata?.language ?? item?.language,
    text: String(item?.content ?? item?.text ?? "").slice(0, 12000),
  };
}
