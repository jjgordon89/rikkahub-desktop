// service-endpoints.test.ts — Behavioral lock for the search endpoint registry.
// Core invariants: swap-origin-keep-path base semantics, idempotent full-endpoint/legacy normalization,
// Android legacy field names preserved, unregistered types / empty self-hosted URLs return null.

import { describe, expect, test } from "bun:test";

import {
  SEARCH_SERVICE_ENDPOINTS,
  customUrlFieldOf,
  hasCustomServiceEndpoint,
  hasServiceEndpoint,
  requireServiceEndpoint,
  resolveServiceEndpoint,
  serviceEndpointBase,
} from "./service-endpoints";

const svc = (type: string, fields: Record<string, unknown> = {}) => ({ type, ...fields });

describe("registry coverage", () => {
  test("matches configurable search services: bing_local/custom_js unregistered", () => {
    expect(hasServiceEndpoint("tavily")).toBe(true);
    expect(hasServiceEndpoint("grok")).toBe(true);
    expect(hasServiceEndpoint("jina")).toBe(true);
    expect(hasServiceEndpoint("searxng")).toBe(true);
    expect(hasServiceEndpoint("bing_local")).toBe(false);
    expect(hasServiceEndpoint("custom_js")).toBe(false);
    expect(hasServiceEndpoint("unknown_type")).toBe(false);
    for (const type of ["zhipu", "doubao", "metaso", "bocha"]) expect(hasServiceEndpoint(type)).toBe(false);
    // Every fixed-endpoint type in runSearchWeb must be registered (13 total)
    expect(Object.keys(SEARCH_SERVICE_ENDPOINTS).length).toBe(13);
  });

  test("official base single source of truth matches real service URLs", () => {
    expect(serviceEndpointBase("tavily")).toBe("https://api.tavily.com");
    expect(serviceEndpointBase("exa")).toBe("https://api.exa.ai");
    expect(serviceEndpointBase("rikkahub")).toBe("https://api.rikka-ai.com");
    expect(serviceEndpointBase("searxng")).toBe(""); // Self-hosted instance has no official base URL
  });
});

describe("resolveServiceEndpoint: base semantics", () => {
  test("default = official base + canonical path", () => {
    expect(resolveServiceEndpoint(svc("tavily"))).toBe("https://api.tavily.com/search");
    expect(resolveServiceEndpoint(svc("exa"))).toBe("https://api.exa.ai/search");
    expect(resolveServiceEndpoint(svc("exa"), "fetch")).toBe("https://api.exa.ai/contents");
    expect(resolveServiceEndpoint(svc("ollama"), "fetch")).toBe("https://ollama.com/api/web_fetch");
    expect(resolveServiceEndpoint(svc("grok"))).toBe("https://api.x.ai/v1/responses");
    expect(resolveServiceEndpoint(svc("firecrawl"))).toBe("https://api.firecrawl.dev/v2/search");
  });

  test("custom base: swaps origin and keeps path", () => {
    expect(resolveServiceEndpoint(svc("tavily", { url: "https://relay.example.com" }))).toBe("https://relay.example.com/search");
    expect(resolveServiceEndpoint(svc("tavily", { url: "https://relay.example.com/" }))).toBe("https://relay.example.com/search");
    expect(resolveServiceEndpoint(svc("exa", { url: "https://relay.example.com" }), "fetch")).toBe("https://relay.example.com/contents");
  });

  test("pasting full endpoint is idempotent without duplicating /search/search", () => {
    expect(resolveServiceEndpoint(svc("tavily", { url: "https://api.tavily.com/search" }))).toBe("https://api.tavily.com/search");
    expect(resolveServiceEndpoint(svc("exa", { url: "https://api.exa.ai/search" }))).toBe("https://api.exa.ai/search");
    expect(resolveServiceEndpoint(svc("exa", { url: "https://api.exa.ai/contents" }), "fetch")).toBe("https://api.exa.ai/contents");
    // Relay full endpoint: strips suffix and rejoins cleanly
    expect(resolveServiceEndpoint(svc("tavily", { url: "https://relay.example.com/search" }))).toBe("https://relay.example.com/search");
  });

  test("legacy grok entry: preset full official customUrl normalizes idempotently", () => {
    expect(resolveServiceEndpoint(svc("grok", { customUrl: "https://api.x.ai/v1/responses" }))).toBe("https://api.x.ai/v1/responses");
    expect(resolveServiceEndpoint(svc("grok", { customUrl: "https://relay.example.com/v1/responses" }))).toBe("https://relay.example.com/v1/responses");
    // url takes precedence over legacy
    expect(resolveServiceEndpoint(svc("grok", { url: "https://relay.example.com", customUrl: "https://api.x.ai/v1/responses" }))).toBe("https://relay.example.com/responses");
  });

  test("jina: endpoint is the value itself (trailing slash), falls back to legacy searchUrl", () => {
    expect(resolveServiceEndpoint(svc("jina"))).toBe("https://s.jina.ai/");
    expect(resolveServiceEndpoint(svc("jina", { searchUrl: "https://relay.example.com/s/" }))).toBe("https://relay.example.com/s/");
    expect(resolveServiceEndpoint(svc("jina", { url: "https://relay.example.com/j/" }))).toBe("https://relay.example.com/j/");
  });

  test("tinyfish: different official hosts for search/fetch; custom base rewrites search.->fetch.", () => {
    expect(resolveServiceEndpoint(svc("tinyfish"))).toBe("https://api.search.tinyfish.ai");
    expect(resolveServiceEndpoint(svc("tinyfish"), "fetch")).toBe("https://api.fetch.tinyfish.ai");
    expect(resolveServiceEndpoint(svc("tinyfish", { url: "https://relay.example.com" }))).toBe("https://relay.example.com");
    expect(resolveServiceEndpoint(svc("tinyfish", { url: "https://relay.example.com" }), "fetch")).toBe("https://relay.example.com");
    expect(resolveServiceEndpoint(svc("tinyfish", { url: "https://relay.search.example.com" }), "fetch")).toBe("https://relay.fetch.example.com/");
  });

  test("services without fetch support return null for fetch", () => {
    expect(resolveServiceEndpoint(svc("tavily"), "fetch")).toBeNull();
    expect(resolveServiceEndpoint(svc("brave"), "fetch")).toBeNull();
  });

  test("searxng: requires self-hosted URL, empty -> null, appends /search", () => {
    expect(resolveServiceEndpoint(svc("searxng"))).toBeNull();
    expect(resolveServiceEndpoint(svc("searxng", { url: "https://search.example.com" }))).toBe("https://search.example.com/search");
    expect(resolveServiceEndpoint(svc("searxng", { url: "https://search.example.com/" }))).toBe("https://search.example.com/search");
  });

  test("unregistered type returns null", () => {
    expect(resolveServiceEndpoint(svc("custom_js", { searchScript: "…" }))).toBeNull();
    expect(resolveServiceEndpoint({})).toBeNull();
  });
});

describe("requireServiceEndpoint: deterministic behavior", () => {
  test("matches resolve when resolvable", () => {
    expect(requireServiceEndpoint(svc("tavily", { url: "https://relay.example.com" }))).toBe("https://relay.example.com/search");
  });

  test("throws clear error when searxng URL is empty", () => {
    expect(() => requireServiceEndpoint(svc("searxng"))).toThrow(/SearXNG/);
  });
});

describe("custom endpoint flag and UI field mapping", () => {
  test("hasCustomServiceEndpoint: true only when origin actually differs", () => {
    expect(hasCustomServiceEndpoint(svc("tavily"))).toBe(false);
    expect(hasCustomServiceEndpoint(svc("tavily", { url: "https://relay.example.com" }))).toBe(true);
    // Pasting official full endpoint counts as default
    expect(hasCustomServiceEndpoint(svc("tavily", { url: "https://api.tavily.com/search" }))).toBe(false);
    // Legacy grok preset official customUrl counts as default
    expect(hasCustomServiceEndpoint(svc("grok", { customUrl: "https://api.x.ai/v1/responses" }))).toBe(false);
    expect(hasCustomServiceEndpoint(svc("grok", { customUrl: "https://relay.example.com/v1/responses" }))).toBe(true);
    // Unregistered type returns false
    expect(hasCustomServiceEndpoint(svc("bing_local"))).toBe(false);
  });

  test("customUrlFieldOf: grok/jina use Android legacy field names, others use url", () => {
    expect(customUrlFieldOf("grok")).toBe("customUrl");
    expect(customUrlFieldOf("jina")).toBe("searchUrl");
    expect(customUrlFieldOf("tavily")).toBe("url");
    expect(customUrlFieldOf("searxng")).toBe("url");
    expect(customUrlFieldOf("exa")).toBe("url");
  });
});
