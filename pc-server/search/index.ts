// search/index.ts — Search services (15 backends, connectivity tests, multi-key failover, custom_js execution).

import type { JsonValue, SearchService } from "../foundation/types";
import { fetchWithTimeout } from "../foundation/net";
import { isRecord, stripHtml } from "../foundation/utils";
import { state } from "../persistence/json-store";
import { jsonBody, textBody } from "../model-providers";
import { addLog } from "../api/logs";
import { resolveSearchDepth } from "./service-depth";
import { requireServiceEndpoint } from "./service-endpoints";
import {
  runCustomJsScrape,
  runCustomJsSearch,
} from "./custom-js";
import {
  buildExaEvidenceParams,
  buildExaSearchBody,
  EXA_MAX_EVIDENCE_TEXT,
} from "./exa";
import {
  nameOfSearchService,
  parseJsonResponse,
  searchResult,
  searchResultSize,
  selectedSearchService,
} from "./helpers";
import {
  runSearchKeyTestResult,
  splitSearchApiKeys,
  throwSearchStatus,
  withSearchKeyFailover,
} from "./key-failover";

export function buildSearchContext() {
  if (!state.settings.enableWebSearch) return "";
  const service = state.settings.searchServices[state.settings.searchServiceSelected] as Record<string, JsonValue> | undefined;
  const serviceName = String(service?.name ?? service?.type ?? "Search");
  return `
Available tools: search_web, scrape_web
Use search_web when the user needs current, external, or verifiable information. The selected service is ${serviceName}. The tool returns source ids as plain numbers. After using search information, cite sources in the format [citation,domain](1), [citation,domain](2). If snippets are not enough, call scrape_web for a specific result URL.
`.trim();
}

export async function runSearchWeb(params: Record<string, JsonValue>) {
  const started = Date.now();
  const service = selectedSearchService();
  const type = String(service.type ?? "bing_local").toLowerCase();
  const query = String(params.query ?? params.q ?? "").trim();
  if (!query) throw new Error("search_web requires query");
  // User's configured `resultSize` takes precedence over whatever the LLM passes — most
  // models default to emitting `max_results: 5` for safety, which silently overrode the
  // user-configured count of 10. Match Android: the per-service setting wins, with no
  // additional upstream-side clamp (Android forwards the value verbatim).
  const maxResults = Math.max(1, Number(searchResultSize(service)));

  if (type === "tavily") {
    return await withSearchKeyFailover(String(service.apiKey ?? ""), async (apiKey) => {
      const endpoint = requireServiceEndpoint(service);
      const requestHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` };
      // include_images matches Android (TavilySearchService.kt:96) so Tavily returns top-level images.
      const response = await fetchWithTimeout(endpoint, {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify({ query, max_results: maxResults, search_depth: resolveSearchDepth(service), include_images: true }),
      });
      const raw = await response.json();
      addLog({
        providerId: String(service.id ?? "search"),
        providerName: nameOfSearchService(service),
        url: endpoint,
        ok: response.ok,
        status: response.status,
        kind: "tool:search_web",
        toolName: "search_web",
        durationMs: Date.now() - started,
        method: "POST",
        requestHeaders,
        responseHeaders: Object.fromEntries(response.headers.entries()),
        requestBody: jsonBody({ query, maxResults }),
        responseBody: jsonBody(raw),
        error: response.ok ? undefined : jsonBody(raw),
      });
      if (!response.ok) throwSearchStatus(response.status, JSON.stringify(raw).slice(0, 500));
      const images = (Array.isArray(raw.images) ? raw.images : [])
        .map((url: any) => String(url ?? "").trim())
        .filter((url: string) => url.length > 0);
      return {
        query,
        service: "Tavily",
        images,
        items: (raw.results ?? []).slice(0, maxResults).map((item: any, index: number) =>
          searchResult(index, { title: item.title, url: item.url, text: item.content ?? item.raw_content }),
        ),
      };
    });
  }

  if (type === "rikkahub") {
    const exec = async (apiKey: string) => {
      const endpoint = requireServiceEndpoint(service);
      const requestBody = { q: query, depth: resolveSearchDepth(service), outputType: "sourcedAnswer", includeImages: false };
      const requestHeaders = { "Content-Type": "application/json", ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) };
      const response = await fetchWithTimeout(endpoint, {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify(requestBody),
      });
      const { text, raw } = await parseJsonResponse(response);
      addLog({
        providerId: String(service.id ?? "search"),
        providerName: nameOfSearchService(service),
        url: endpoint,
        ok: response.ok,
        status: response.status,
        kind: "tool:search_web",
        toolName: "search_web",
        durationMs: Date.now() - started,
        method: "POST",
        requestHeaders,
        responseHeaders: Object.fromEntries(response.headers.entries()),
        requestBody: jsonBody(requestBody),
        responseBody: textBody(text),
        error: response.ok ? undefined : textBody(text),
      });
      if (!response.ok) throwSearchStatus(response.status, `RikkaHub search failed with code ${response.status}: ${text.slice(0, 500)}`);
      return {
        query,
        service: "RikkaHub",
        answer: raw.answer,
        items: (raw.sources ?? []).slice(0, maxResults).map((item: any, index: number) =>
          searchResult(index, { title: item.name, url: item.url, text: item.snippet }),
        ),
      };
    };
    const rawKey = String(service.apiKey ?? "");
    return rawKey.trim() ? withSearchKeyFailover(rawKey, exec) : exec("");
  }

  // Exa (ExaSearchService.kt): search with type + contents + optional freshness/domain filters; Bearer auth.
  if (type === "exa") {
    return await withSearchKeyFailover(String(service.apiKey ?? ""), async (apiKey) => {
      const endpoint = requireServiceEndpoint(service);
      const evidenceParams = buildExaEvidenceParams(params);
      const requestBody = buildExaSearchBody(params, maxResults, evidenceParams);
      const requestHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` };
      const response = await fetchWithTimeout(endpoint, {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify(requestBody),
      });
      const { text, raw } = await parseJsonResponse(response);
      addLog({
        providerId: String(service.id ?? "search"),
        providerName: nameOfSearchService(service),
        url: endpoint,
        ok: response.ok,
        status: response.status,
        kind: "tool:search_web",
        toolName: "search_web",
        durationMs: Date.now() - started,
        method: "POST",
        requestHeaders,
        responseHeaders: Object.fromEntries(response.headers.entries()),
        requestBody: jsonBody(requestBody),
        responseBody: textBody(text),
        error: response.ok ? undefined : textBody(text),
      });
      if (!response.ok) throwSearchStatus(response.status, `Exa search failed with code ${response.status}: ${text.slice(0, 500)}`);
      const results = Array.isArray(raw.results) ? raw.results : [];
      const images = results
        .map((item: any) => String(item?.image ?? "").trim())
        .filter((url: string) => url.length > 0);
      return {
        query,
        service: "Exa",
        answer: typeof raw.output?.content === "string" ? raw.output.content : undefined,
        images,
        items: results.slice(0, maxResults).map((item: any, index: number) =>
          searchResult(index, {
            title: item.title,
            url: item.url,
            text: item.text ?? item.summary ?? (Array.isArray(item.highlights) ? item.highlights.join("\n") : ""),
          }),
        ),
      };
    });
  }

  // Serper (google.serper.dev): Google results API.
  if (type === "serper") {
    return await withSearchKeyFailover(String(service.apiKey ?? ""), async (apiKey) => {
      const endpoint = requireServiceEndpoint(service);
      const requestBody = { q: query, num: maxResults };
      const requestHeaders = { "Content-Type": "application/json", "X-API-KEY": apiKey };
      const response = await fetchWithTimeout(endpoint, {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify(requestBody),
      });
      const { text, raw } = await parseJsonResponse(response);
      addLog({
        providerId: String(service.id ?? "search"),
        providerName: nameOfSearchService(service),
        url: endpoint,
        ok: response.ok,
        status: response.status,
        kind: "tool:search_web",
        toolName: "search_web",
        durationMs: Date.now() - started,
        method: "POST",
        requestHeaders,
        responseHeaders: Object.fromEntries(response.headers.entries()),
        requestBody: jsonBody(requestBody),
        responseBody: textBody(text),
        error: response.ok ? undefined : textBody(text),
      });
      if (!response.ok) throwSearchStatus(response.status, `Serper search failed with code ${response.status}: ${text.slice(0, 500)}`);
      const answer =
        (typeof raw.answerBox?.answer === "string" && raw.answerBox.answer) ||
        (typeof raw.answerBox?.snippet === "string" && raw.answerBox.snippet) ||
        (typeof raw.knowledgeGraph?.description === "string" ? raw.knowledgeGraph.description : undefined);
      return {
        query,
        service: "Serper",
        answer,
        items: (raw.organic ?? []).slice(0, maxResults).map((item: any, index: number) =>
          searchResult(index, { title: item.title, url: item.link, text: item.snippet }),
        ),
      };
    });
  }

  if (type === "brave") {
    return await withSearchKeyFailover(String(service.apiKey ?? ""), async (apiKey) => {
      const endpoint = `${requireServiceEndpoint(service)}?q=${encodeURIComponent(query)}&count=${maxResults}`;
      const requestHeaders = { Accept: "application/json", "X-Subscription-Token": apiKey };
      const response = await fetchWithTimeout(endpoint, { headers: requestHeaders });
      const { text, raw } = await parseJsonResponse(response);
      addLog({
        providerId: String(service.id ?? "search"),
        providerName: nameOfSearchService(service),
        url: endpoint,
        ok: response.ok,
        status: response.status,
        kind: "tool:search_web",
        toolName: "search_web",
        durationMs: Date.now() - started,
        method: "GET",
        requestHeaders,
        responseHeaders: Object.fromEntries(response.headers.entries()),
        requestBody: jsonBody({ query, maxResults }),
        responseBody: textBody(text),
        error: response.ok ? undefined : textBody(text),
      });
      if (!response.ok) throwSearchStatus(response.status, `Brave search failed with code ${response.status}: ${text.slice(0, 500)}`);
      return {
        query,
        service: "Brave",
        items: (raw.web?.results ?? []).slice(0, maxResults).map((item: any, index: number) =>
          searchResult(index, { title: item.title, url: item.url, text: item.description }),
        ),
      };
    });
  }

  if (type === "searxng") {
    // Endpoint resolved via requireServiceEndpoint.
    const endpoint = new URL(requireServiceEndpoint(service));
    endpoint.searchParams.set("q", query);
    endpoint.searchParams.set("format", "json");
    const engines = String(service.engines ?? "").trim();
    const language = String(service.language ?? "").trim();
    if (engines) endpoint.searchParams.set("engines", engines);
    if (language) endpoint.searchParams.set("language", language);
    const headers: Record<string, string> = { Accept: "application/json" };
    const username = String(service.username ?? "");
    const password = String(service.password ?? "");
    if (username && password) {
      headers.Authorization = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
    }
    const response = await fetchWithTimeout(endpoint, { headers });
    const text = await response.text();
    addLog({
      providerId: String(service.id ?? "search"),
      providerName: nameOfSearchService(service),
      url: endpoint.toString(),
      ok: response.ok,
      status: response.status,
      kind: "tool:search_web",
      toolName: "search_web",
      durationMs: Date.now() - started,
      method: "GET",
      requestHeaders: headers,
      responseHeaders: Object.fromEntries(response.headers.entries()),
      requestBody: jsonBody({ query, maxResults, engines, language }),
      responseBody: textBody(text),
      error: response.ok ? undefined : textBody(text),
    });
    if (!response.ok) throw new Error(`SearXNG ${response.status}: ${text.slice(0, 500)}`);
    let searxngRaw: { results?: any[] };
    try {
      searxngRaw = JSON.parse(text);
    } catch {
      throw new Error("SearXNG returned a non-JSON response — confirm the URL points to a SearXNG instance with format=json support");
    }
    return {
      query,
      service: "SearXNG",
      items: (Array.isArray(searxngRaw.results) ? searxngRaw.results : [])
        .slice(0, maxResults)
        .map((item: any, index: number) =>
          searchResult(index, { title: item.title, url: item.url, text: item.content ?? item.snippet ?? item.description }),
        ),
    };
  }

  if (type === "tinyfish") {
    return await withSearchKeyFailover(String(service.apiKey ?? ""), async (apiKey) => {
      const endpoint = `${requireServiceEndpoint(service)}?query=${encodeURIComponent(query)}`;
      const requestHeaders = { "X-API-Key": apiKey };
      const response = await fetchWithTimeout(endpoint, {
        headers: requestHeaders,
      });
      const { text, raw } = await parseJsonResponse(response);
      addLog({
        providerId: String(service.id ?? "search"),
        providerName: nameOfSearchService(service),
        url: endpoint,
        ok: response.ok,
        status: response.status,
        kind: "tool:search_web",
        toolName: "search_web",
        durationMs: Date.now() - started,
        method: "GET",
        requestHeaders,
        responseHeaders: Object.fromEntries(response.headers.entries()),
        requestBody: jsonBody({ query, maxResults }),
        responseBody: textBody(text),
        error: response.ok ? undefined : textBody(text),
      });
      if (!response.ok) throwSearchStatus(response.status, `Tinyfish search failed with code ${response.status}: ${text.slice(0, 500)}`);
      return {
        query,
        service: "Tinyfish",
        items: (raw.results ?? []).slice(0, maxResults).map((item: any, index: number) =>
          searchResult(index, { title: item.title, url: item.url, text: item.snippet }),
        ),
      };
    });
  }

  if (type === "perplexity") {
    return await withSearchKeyFailover(String(service.apiKey ?? ""), async (apiKey) => {
      const endpoint = requireServiceEndpoint(service);
      const body: Record<string, JsonValue> = { query, max_results: maxResults };
      const requestHeaders = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
      const response = await fetchWithTimeout(endpoint, {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify(body),
      });
      const { text, raw } = await parseJsonResponse(response);
      addLog({
        providerId: String(service.id ?? "search"), providerName: nameOfSearchService(service),
        url: endpoint, ok: response.ok, status: response.status, kind: "search:perplexity",
        method: "POST",
        requestHeaders,
        responseHeaders: Object.fromEntries(response.headers.entries()),
        durationMs: Date.now() - started, requestBody: jsonBody(body), responseBody: textBody(text),
        toolName: "search_web", error: response.ok ? undefined : textBody(text),
      });
      if (!response.ok) throwSearchStatus(response.status, `Perplexity search failed: ${response.status} ${text.slice(0, 300)}`);
      const results = Array.isArray(raw.results) ? raw.results : [];
      return {
        answer: typeof raw.answer === "string" ? raw.answer : "",
        items: results.filter((r: any) => r?.title && r?.url).slice(0, maxResults).map((r: any, index: number) =>
          searchResult(index, { title: String(r.title ?? ""), url: String(r.url ?? ""), text: String(r.snippet ?? r.text ?? "") }),
        ),
      };
    });
  }

  if (type === "linkup") {
    return await withSearchKeyFailover(String(service.apiKey ?? ""), async (apiKey) => {
      const endpoint = requireServiceEndpoint(service);
      const depth = resolveSearchDepth(service) ?? "standard";
      const body: Record<string, JsonValue> = { q: query, depth, outputType: "sourcedAnswer", includeImages: "false" };
      const requestHeaders = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
      const response = await fetchWithTimeout(endpoint, {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify(body),
      });
      const { text, raw } = await parseJsonResponse(response);
      addLog({
        providerId: String(service.id ?? "search"), providerName: nameOfSearchService(service),
        url: endpoint, ok: response.ok, status: response.status, kind: "search:linkup",
        method: "POST",
        requestHeaders,
        responseHeaders: Object.fromEntries(response.headers.entries()),
        durationMs: Date.now() - started, requestBody: jsonBody(body), responseBody: textBody(text),
        toolName: "search_web", error: response.ok ? undefined : textBody(text),
      });
      if (!response.ok) throwSearchStatus(response.status, `LinkUp search failed: ${response.status} ${text.slice(0, 300)}`);
      const sources = Array.isArray(raw.sources) ? raw.sources : [];
      return {
        answer: typeof raw.answer === "string" ? raw.answer : "",
        items: sources.slice(0, maxResults).map((s: any, index: number) =>
          searchResult(index, { title: String(s.name ?? ""), url: String(s.url ?? ""), text: String(s.snippet ?? "") }),
        ),
      };
    });
  }

  if (type === "ollama") {
    return await withSearchKeyFailover(String(service.apiKey ?? ""), async (apiKey) => {
      const endpoint = requireServiceEndpoint(service);
      // OllamaSearchService.kt: clamp max_results to [5, 10].
      const clamped = Math.max(5, Math.min(10, maxResults));
      const body: Record<string, JsonValue> = { query, max_results: clamped };
      const requestHeaders = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
      const response = await fetchWithTimeout(endpoint, {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify(body),
      });
      const { text, raw } = await parseJsonResponse(response);
      addLog({
        providerId: String(service.id ?? "search"), providerName: nameOfSearchService(service),
        url: endpoint, ok: response.ok, status: response.status, kind: "search:ollama",
        method: "POST",
        requestHeaders,
        responseHeaders: Object.fromEntries(response.headers.entries()),
        durationMs: Date.now() - started, requestBody: jsonBody(body), responseBody: textBody(text),
        toolName: "search_web", error: response.ok ? undefined : textBody(text),
      });
      if (!response.ok) throwSearchStatus(response.status, `Ollama search failed: ${response.status} ${text.slice(0, 300)}`);
      const results = Array.isArray(raw.results) ? raw.results : [];
      return {
        answer: "",
        items: results.slice(0, maxResults).map((r: any, index: number) =>
          searchResult(index, { title: String(r.title ?? ""), url: String(r.url ?? ""), text: String(r.content ?? "") }),
        ),
      };
    });
  }

  if (type === "jina") {
    return await withSearchKeyFailover(String(service.apiKey ?? ""), async (apiKey) => {
      const searchUrl = requireServiceEndpoint(service);
      const body: Record<string, JsonValue> = { q: query };
      const requestHeaders = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", Accept: "application/json" };
      const response = await fetchWithTimeout(searchUrl, {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify(body),
      });
      const { text, raw } = await parseJsonResponse(response);
      addLog({
        providerId: String(service.id ?? "search"), providerName: nameOfSearchService(service),
        url: searchUrl, ok: response.ok, status: response.status, kind: "search:jina",
        method: "POST",
        requestHeaders,
        responseHeaders: Object.fromEntries(response.headers.entries()),
        durationMs: Date.now() - started, requestBody: jsonBody(body), responseBody: textBody(text),
        toolName: "search_web", error: response.ok ? undefined : textBody(text),
      });
      if (!response.ok) throwSearchStatus(response.status, `Jina search failed: ${response.status} ${text.slice(0, 300)}`);
      const data = Array.isArray(raw.data) ? raw.data : [];
      return {
        answer: "",
        items: data.slice(0, maxResults).map((r: any, index: number) =>
          searchResult(index, { title: String(r.title ?? ""), url: String(r.url ?? ""), text: String(r.description ?? "") }),
        ),
      };
    });
  }

  if (type === "firecrawl") {
    return await withSearchKeyFailover(String(service.apiKey ?? ""), async (apiKey) => {
      const endpoint = requireServiceEndpoint(service);
      const body: Record<string, JsonValue> = { query, limit: maxResults };
      const requestHeaders = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
      const response = await fetchWithTimeout(endpoint, {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify(body),
      });
      const { text, raw } = await parseJsonResponse(response);
      addLog({
        providerId: String(service.id ?? "search"), providerName: nameOfSearchService(service),
        url: endpoint, ok: response.ok, status: response.status, kind: "search:firecrawl",
        method: "POST",
        requestHeaders,
        responseHeaders: Object.fromEntries(response.headers.entries()),
        durationMs: Date.now() - started, requestBody: jsonBody(body), responseBody: textBody(text),
        toolName: "search_web", error: response.ok ? undefined : textBody(text),
      });
      if (!response.ok) throwSearchStatus(response.status, `Firecrawl search failed: ${response.status} ${text.slice(0, 300)}`);
      const data = isRecord(raw.data) ? (raw.data as Record<string, JsonValue>) : {};
      const web = Array.isArray(data.web) ? data.web : [];
      const news = Array.isArray(data.news) ? data.news : [];
      const items: ReturnType<typeof searchResult>[] = [];
      for (const item of web) {
        items.push(searchResult(items.length, {
          title: String((item as Record<string, JsonValue>).title ?? ""),
          url: String((item as Record<string, JsonValue>).url ?? ""),
          text: String((item as Record<string, JsonValue>).description ?? ""),
        }));
      }
      for (const item of news) {
        const record = item as Record<string, JsonValue>;
        items.push(searchResult(items.length, {
          title: String(record.title ?? ""),
          url: String(record.url ?? ""),
          text: `${String(record.snippet ?? "")}\n${String(record.date ?? "")}`.trim(),
        }));
      }
      return { answer: "", items: items.slice(0, maxResults) };
    });
  }

  if (type === "grok") {
    return await withSearchKeyFailover(String(service.apiKey ?? ""), async (apiKey) => {
      const endpoint = requireServiceEndpoint(service);
      const model = String(service.model ?? "").trim() || "grok-4-fast";
      const systemPrompt = String(service.systemPrompt ?? "").trim()
        || "You are a helpful assistant that searches the web for the user. Respond with a concise answer and cite sources via web_search/x_search tools.";
      const body: Record<string, JsonValue> = {
        model,
        input: [
          { role: "system", content: systemPrompt },
          { role: "user", content: query },
        ],
        tools: [{ type: "web_search" }, { type: "x_search" }],
        store: false,
      };
      const requestHeaders = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
      const response = await fetchWithTimeout(endpoint, {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify(body),
      });
      const { text, raw } = await parseJsonResponse(response);
      addLog({
        providerId: String(service.id ?? "search"), providerName: nameOfSearchService(service),
        url: endpoint, ok: response.ok, status: response.status, kind: "search:grok",
        method: "POST",
        requestHeaders,
        responseHeaders: Object.fromEntries(response.headers.entries()),
        durationMs: Date.now() - started, requestBody: jsonBody(body), responseBody: textBody(text),
        toolName: "search_web", error: response.ok ? undefined : textBody(text),
      });
      if (!response.ok) throwSearchStatus(response.status, `Grok search failed: ${response.status} ${text.slice(0, 300)}`);
      const output = Array.isArray(raw.output) ? raw.output : [];
      const messageOutput = output.find((entry: any) => entry?.type === "message" && entry?.role === "assistant");
      const contentArr = Array.isArray(messageOutput?.content) ? messageOutput.content : [];
      const textContent = contentArr.find((entry: any) => entry?.type === "output_text");
      const answer = textContent?.text ? String(textContent.text) : "";
      const annotations = Array.isArray(textContent?.annotations) ? textContent.annotations : [];
      const seen = new Set<string>();
      const items: ReturnType<typeof searchResult>[] = [];
      for (const annotation of annotations) {
        if (!annotation || annotation.type !== "url_citation") continue;
        const url = String(annotation.url ?? "");
        if (!url || seen.has(url)) continue;
        seen.add(url);
        items.push(searchResult(items.length, {
          title: String(annotation.title ?? url),
          url,
          text: "",
        }));
        if (items.length >= maxResults) break;
      }
      return { answer, items };
    });
  }

  if (type === "custom_js") {
    const result = await runCustomJsSearch(service, query, maxResults);
    addLog({
      providerId: String(service.id ?? "search"),
      providerName: nameOfSearchService(service),
      url: "custom_js:search",
      ok: true,
      status: 0,
      kind: "tool:search_web",
      toolName: "search_web",
      durationMs: Date.now() - started,
      requestBody: jsonBody({ query, maxResults }),
      responseBody: jsonBody(result),
    });
    return result;
  }

  const requestHeaders = { "User-Agent": "Mozilla/5.0 RikkaHubPC/1.0" };
  const response = await fetchWithTimeout(`https://www.bing.com/search?q=${encodeURIComponent(query)}&count=${maxResults}`, {
    headers: requestHeaders,
  });
  const html = await response.text();
  addLog({
    providerId: String(service.id ?? "search"),
    providerName: nameOfSearchService(service),
    url: response.url,
    ok: response.ok,
    status: response.status,
    kind: "tool:search_web",
    toolName: "search_web",
    durationMs: Date.now() - started,
    method: "GET",
    requestHeaders,
    responseHeaders: Object.fromEntries(response.headers.entries()),
    requestBody: jsonBody({ query, maxResults }),
    responseBody: textBody(stripHtml(html)),
    error: response.ok ? undefined : textBody(html),
  });
  if (!response.ok) throw new Error(`Bing ${response.status}: ${html.slice(0, 300)}`);
  const items: Array<{ id: string; title: string; url: string; domain: string; icon: string; text: string }> = [];
  const blocks = html.match(/<li class="b_algo"[\s\S]*?<\/li>/gi) ?? [];
  for (const block of blocks.slice(0, maxResults)) {
    const link = block.match(/<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    const snippet = block.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    if (!link) continue;
    items.push(searchResult(items.length, {
      title: stripHtml(link[2]),
      url: link[1].replace(/&amp;/g, "&"),
      text: snippet ? stripHtml(snippet[1]) : "",
    }));
  }
  return { query, service: "Bing", items };
}

export async function runScrapeWeb(params: Record<string, JsonValue>) {
  const started = Date.now();
  const target = String(params.url ?? "").trim();
  if (!target || !/^https?:\/\//i.test(target)) throw new Error("scrape_web requires an http(s) url");
  const service = selectedSearchService();
  const type = String(service.type ?? "bing_local").toLowerCase();
  if (type === "custom_js" && String(service.scrapeScript ?? "").trim()) {
    const result = await runCustomJsScrape(service, target);
    addLog({
      providerId: String(service.id ?? "search"),
      providerName: nameOfSearchService(service),
      url: "custom_js:scrape",
      ok: true,
      status: 0,
      kind: "tool:scrape_web",
      toolName: "scrape_web",
      durationMs: Date.now() - started,
      requestBody: jsonBody({ url: target }),
      responseBody: jsonBody(result),
    });
    return result;
  }
  if (type === "exa") {
    // Exa scrape: api.exa.ai/contents, returns first result's text + title.
    return await withSearchKeyFailover(String(service.apiKey ?? ""), async (apiKey) => {
      const endpoint = requireServiceEndpoint(service, "fetch");
      const evidence = buildExaEvidenceParams(params);
      const requestBody: Record<string, JsonValue> = { urls: [target], text: { maxCharacters: EXA_MAX_EVIDENCE_TEXT } };
      if (evidence.maxAgeHours != null) requestBody.maxAgeHours = evidence.maxAgeHours;
      const requestHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` };
      const response = await fetchWithTimeout(endpoint, {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify(requestBody),
      });
      const { text, raw } = await parseJsonResponse(response);
      addLog({
        providerId: String(service.id ?? "search"),
        providerName: nameOfSearchService(service),
        url: endpoint,
        ok: response.ok,
        status: response.status,
        kind: "tool:scrape_web",
        toolName: "scrape_web",
        durationMs: Date.now() - started,
        method: "POST",
        requestHeaders,
        responseHeaders: Object.fromEntries(response.headers.entries()),
        requestBody: jsonBody(requestBody),
        responseBody: textBody(text),
        error: response.ok ? undefined : textBody(text),
      });
      if (!response.ok) throwSearchStatus(response.status, `Exa scrape failed with code ${response.status}: ${text.slice(0, 500)}`);
      const item = Array.isArray(raw.results) ? raw.results[0] : null;
      return {
        url: String(item?.url ?? target),
        title: item?.title,
        description: undefined,
        language: undefined,
        text: String(item?.text ?? "").slice(0, 12000),
      };
    });
  }
  if (type === "ollama") {
    // Ollama scrape: ollama.com/api/web_fetch, returns { title, content }.
    return await withSearchKeyFailover(String(service.apiKey ?? ""), async (apiKey) => {
      const endpoint = requireServiceEndpoint(service, "fetch");
      const requestBody = { url: target };
      const requestHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` };
      const response = await fetchWithTimeout(endpoint, {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify(requestBody),
      });
      const { text, raw } = await parseJsonResponse(response);
      addLog({
        providerId: String(service.id ?? "search"),
        providerName: nameOfSearchService(service),
        url: endpoint,
        ok: response.ok,
        status: response.status,
        kind: "tool:scrape_web",
        toolName: "scrape_web",
        durationMs: Date.now() - started,
        method: "POST",
        requestHeaders,
        responseHeaders: Object.fromEntries(response.headers.entries()),
        requestBody: jsonBody(requestBody),
        responseBody: textBody(text),
        error: response.ok ? undefined : textBody(text),
      });
      if (!response.ok) throwSearchStatus(response.status, `Ollama fetch failed for ${target} with code ${response.status}: ${text.slice(0, 500)}`);
      return {
        url: target,
        title: raw?.title,
        description: undefined,
        language: undefined,
        text: String(raw?.content ?? "").slice(0, 12000),
      };
    });
  }
  if (type === "tinyfish") {
    return await withSearchKeyFailover(String(service.apiKey ?? ""), async (apiKey) => {
      const endpoint = requireServiceEndpoint(service, "fetch");
      const requestBody = { urls: [target], format: "markdown" };
      const requestHeaders = { "Content-Type": "application/json", "X-API-Key": apiKey };
      const response = await fetchWithTimeout(endpoint, {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify(requestBody),
      });
      const { text, raw } = await parseJsonResponse(response);
      addLog({
        providerId: String(service.id ?? "search"),
        providerName: nameOfSearchService(service),
        url: endpoint,
        ok: response.ok,
        status: response.status,
        kind: "tool:scrape_web",
        toolName: "scrape_web",
        durationMs: Date.now() - started,
        method: "POST",
        requestHeaders,
        responseHeaders: Object.fromEntries(response.headers.entries()),
        requestBody: jsonBody(requestBody),
        responseBody: textBody(text),
        error: response.ok ? undefined : textBody(text),
      });
      if (!response.ok) throwSearchStatus(response.status, `Tinyfish fetch failed with code ${response.status}: ${text.slice(0, 500)}`);
      const item = Array.isArray(raw.results) ? raw.results[0] : null;
      const fetchError = Array.isArray(raw.errors) ? raw.errors[0]?.error : "";
      if (!item && fetchError) throw new Error(String(fetchError));
      return {
        url: String(item?.final_url ?? item?.url ?? target),
        title: item?.title,
        description: item?.description,
        language: item?.language,
        text: String(item?.text ?? "").slice(0, 12000),
      };
    });
  }
  const requestHeaders = { "User-Agent": "Mozilla/5.0 RikkaHubPC/1.0" };
  const response = await fetchWithTimeout(target, { headers: requestHeaders });
  const text = await response.text();
  addLog({
    providerId: "scrape_web",
    providerName: "Scrape Web",
    url: target,
    ok: response.ok,
    status: response.status,
    kind: "tool:scrape_web",
    toolName: "scrape_web",
    durationMs: Date.now() - started,
    method: "GET",
    requestHeaders,
    responseHeaders: Object.fromEntries(response.headers.entries()),
    requestBody: jsonBody({ url: target }),
    responseBody: textBody(stripHtml(text)),
    error: response.ok ? undefined : textBody(text),
  });
  if (!response.ok) throw new Error(`${response.status}: ${text.slice(0, 300)}`);
  return {
    url: target,
    text: stripHtml(text).slice(0, 12000),
  };
}

export async function testSearchService(service: SearchService) {
  const type = String(service.type ?? "");
  const name = String(service.name ?? (type || "Search"));
  const apiKey = String(service.apiKey ?? "");
  if (type === "bing_local" || type === "rikkahub") {
    if (type === "bing_local") {
      return { status: "ok", name, endpoint: type, preview: "Built-in Bing local search is available without API key." };
    }
  }
  // custom_js, searxng, and rikkahub do not require a top-level apiKey.
  if (type !== "searxng" && type !== "rikkahub" && type !== "custom_js" && splitSearchApiKeys(apiKey).length === 0) {
    throw new Error(`${name} API Key is empty`);
  }
  if (type === "rikkahub") {
    const endpoint = requireServiceEndpoint(service);
    const exec = async (k: string): Promise<string> => {
      const response = await fetchWithTimeout(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(k ? { Authorization: `Bearer ${k}` } : {}) },
        body: JSON.stringify({ q: "RikkaHub", depth: resolveSearchDepth(service), outputType: "sourcedAnswer", includeImages: false }),
      });
      const text = await response.text();
      if (!response.ok) throwSearchStatus(response.status, `${response.status}: ${text.slice(0, 500)}`);
      return text;
    };
    if (apiKey.trim()) return runSearchKeyTestResult(name, endpoint, apiKey, exec);
    const text = await exec("");
    return { status: "ok", name, endpoint, preview: textBody(text) };
  }
  if (type === "tavily") {
    const endpoint = requireServiceEndpoint(service);
    return runSearchKeyTestResult(name, endpoint, apiKey, async (k) => {
      const response = await fetchWithTimeout(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${k}` },
        body: JSON.stringify({ query: "RikkaHub", max_results: 1 }),
      });
      const text = await response.text();
      if (!response.ok) throwSearchStatus(response.status, `${response.status}: ${text.slice(0, 500)}`);
      return text;
    });
  }
  if (type === "exa") {
    const endpoint = requireServiceEndpoint(service);
    return runSearchKeyTestResult(name, endpoint, apiKey, async (k) => {
      const response = await fetchWithTimeout(endpoint, {
        method: "POST",
        // Matches runSearchWeb: Bearer auth, minimal numResults.
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${k}` },
        body: JSON.stringify({ query: "RikkaHub", numResults: 1 }),
      });
      const text = await response.text();
      if (!response.ok) throwSearchStatus(response.status, `${response.status}: ${text.slice(0, 500)}`);
      return text;
    });
  }
  if (type === "serper") {
    const endpoint = requireServiceEndpoint(service);
    return runSearchKeyTestResult(name, endpoint, apiKey, async (k) => {
      const response = await fetchWithTimeout(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-API-KEY": k },
        body: JSON.stringify({ q: "RikkaHub", num: 1 }),
      });
      const text = await response.text();
      if (!response.ok) throwSearchStatus(response.status, `${response.status}: ${text.slice(0, 500)}`);
      return text;
    });
  }
  if (type === "tinyfish") {
    const endpoint = `${requireServiceEndpoint(service)}?query=RikkaHub`;
    return runSearchKeyTestResult(name, endpoint, apiKey, async (k) => {
      const response = await fetchWithTimeout(endpoint, {
        headers: { "X-API-Key": k },
      });
      const text = await response.text();
      if (!response.ok) throwSearchStatus(response.status, `Tinyfish search failed with code ${response.status}: ${text.slice(0, 500)}`);
      return text;
    });
  }
  if (type === "brave") {
    const endpoint = `${requireServiceEndpoint(service)}?q=RikkaHub&count=1`;
    return runSearchKeyTestResult(name, endpoint, apiKey, async (k) => {
      const response = await fetchWithTimeout(endpoint, { headers: { Accept: "application/json", "X-Subscription-Token": k } });
      const text = await response.text();
      if (!response.ok) throwSearchStatus(response.status, `${response.status}: ${text.slice(0, 500)}`);
      return text;
    });
  }
  if (type === "searxng") {
    // Matches runSearchWeb searxng branch: include engines/language.
    const url = new URL(requireServiceEndpoint(service));
    const searchParams = url.searchParams;
    searchParams.set("q", "RikkaHub");
    searchParams.set("format", "json");
    const engines = String(service.engines ?? "").trim();
    if (engines) searchParams.set("engines", engines);
    const language = String(service.language ?? "").trim();
    if (language) searchParams.set("language", language);
    const endpoint = url.toString();
    const headers: Record<string, string> = { Accept: "application/json" };
    const username = String(service.username ?? "");
    const password = String(service.password ?? "");
    if (username && password) headers.Authorization = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
    const response = await fetchWithTimeout(endpoint, { headers });
    const text = await response.text();
    if (!response.ok) throw new Error(`${response.status}: ${text.slice(0, 500)}`);
    return { status: "ok", name, endpoint, preview: textBody(text) };
  }
  if (type === "custom_js") {
    const searchScript = String(service.searchScript ?? "").trim();
    if (!searchScript) throw new Error("Custom JS search script is empty");
    const result = await runCustomJsSearch(service, "RikkaHub", 1);
    return { status: "ok", name, endpoint: "custom_js", preview: jsonBody(result) };
  }
  if (type === "firecrawl") {
    const endpoint = requireServiceEndpoint(service);
    return runSearchKeyTestResult(name, endpoint, apiKey, async (k) => {
      const response = await fetchWithTimeout(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${k}` },
        body: JSON.stringify({ query: "RikkaHub", limit: 1 }),
      });
      const text = await response.text();
      if (!response.ok) throwSearchStatus(response.status, `${response.status}: ${text.slice(0, 500)}`);
      return text;
    });
  }
  if (type === "grok") {
    const endpoint = requireServiceEndpoint(service);
    const model = String(service.model ?? "").trim() || "grok-4-fast";
    return runSearchKeyTestResult(name, endpoint, apiKey, async (k) => {
      const response = await fetchWithTimeout(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${k}` },
        body: JSON.stringify({
          model,
          input: [
            { role: "system", content: "You are a helpful search assistant." },
            { role: "user", content: "RikkaHub" },
          ],
          tools: [{ type: "web_search" }, { type: "x_search" }],
          store: false,
        }),
      });
      const text = await response.text();
      if (!response.ok) throwSearchStatus(response.status, `${response.status}: ${text.slice(0, 500)}`);
      return text;
    });
  }
  // perplexity/linkup/ollama/jina: minimal test request to verify key validity.
  if (type === "perplexity") {
    const endpoint = requireServiceEndpoint(service);
    return runSearchKeyTestResult(name, endpoint, apiKey, async (k) => {
      const response = await fetchWithTimeout(endpoint, {
        method: "POST",
        headers: { Authorization: `Bearer ${k}`, "Content-Type": "application/json" },
        body: JSON.stringify({ query: "RikkaHub", max_results: 1 }),
      });
      const text = await response.text();
      if (!response.ok) throwSearchStatus(response.status, `${response.status}: ${text.slice(0, 500)}`);
      return text;
    });
  }
  if (type === "linkup") {
    const endpoint = requireServiceEndpoint(service);
    return runSearchKeyTestResult(name, endpoint, apiKey, async (k) => {
      const response = await fetchWithTimeout(endpoint, {
        method: "POST",
        headers: { Authorization: `Bearer ${k}`, "Content-Type": "application/json" },
        body: JSON.stringify({ q: "RikkaHub", depth: resolveSearchDepth(service), outputType: "sourcedAnswer", includeImages: "false" }),
      });
      const text = await response.text();
      if (!response.ok) throwSearchStatus(response.status, `${response.status}: ${text.slice(0, 500)}`);
      return text;
    });
  }
  if (type === "ollama") {
    const endpoint = requireServiceEndpoint(service);
    // Use lower bound 5 (matches runSearchService clamp [5, 10]).
    return runSearchKeyTestResult(name, endpoint, apiKey, async (k) => {
      const response = await fetchWithTimeout(endpoint, {
        method: "POST",
        headers: { Authorization: `Bearer ${k}`, "Content-Type": "application/json" },
        body: JSON.stringify({ query: "RikkaHub", max_results: 5 }),
      });
      const text = await response.text();
      if (!response.ok) throwSearchStatus(response.status, `${response.status}: ${text.slice(0, 500)}`);
      return text;
    });
  }
  if (type === "jina") {
    const searchUrl = requireServiceEndpoint(service);
    return runSearchKeyTestResult(name, searchUrl, apiKey, async (k) => {
      const response = await fetchWithTimeout(searchUrl, {
        method: "POST",
        headers: { Authorization: `Bearer ${k}`, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ q: "RikkaHub" }),
      });
      const text = await response.text();
      if (!response.ok) throwSearchStatus(response.status, `${response.status}: ${text.slice(0, 500)}`);
      return text;
    });
  }
  throw new Error(`${name} search type '${type}' is not supported`);
}
