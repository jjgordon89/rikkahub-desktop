// model-providers/checks.ts — Provider connectivity checks, model listing, and balance fetching.
// Rule: pure move from server.ts (phase 5.3a), behavior unchanged. No reverse dependency on ../server.

import { updateSettings } from "../app-config";
import { fetchWithTimeout, readWithIdleTimeout } from "../foundation/net";
import { evaluateJsonExpr, ParseError } from "../foundation/json-expression";
import type { Assistant, Model, Provider } from "../foundation/types";
import { state } from "../persistence/json-store";
import { addLog } from "../api/logs";
import { findAssistant } from "../assistants";
import { applyCustomBody, jsonBody, modelsEndpointFor, normalizeFetchedModels, applyRequestHeaders, providerCustomHeaderRecords, providerTestCorePassed, providerTestModel, textBody } from "./index";
import { applyShaping, bundledModelsFor, isOAuthProvider, oauthFlowFor, resolveProviderAuthForProvider } from "./auth";
import { hostOfProvider } from "../inference-engine/message-builder";
import { deltaReasoningContent, deltaTextContent, modelsDevCache, parseSseChunks, responseEventToDelta, upstreamHttpError } from "../inference-engine/providers";
import { internalOutputCap } from "./model-limits";
import { isUnclaimedDisplayName, officialDisplayNameFor } from "./display-names";
import { geminiAccountRepository, antigravityHeaders } from "./gemini-oauth/repository";
import { codexAccountRepository, CODEX_BASE_URL } from "./codex-oauth/repository";

/** Output token budget for connectivity probes (clamped via internalOutputCap). */
const PROVIDER_TEST_OUTPUT_TOKENS = 4096;

/** Message endpoint URL. baseUrlOverride relays credential-derived baseUrl for subscription providers (e.g. Copilot). */
export function endpointFor(providerItem: Provider, baseUrlOverride?: string) {
  const base = (baseUrlOverride?.trim() || providerItem.baseUrl).replace(/\/+$/, "");
  if (providerItem.type === "openai") {
    // Empty responsesPath falls back to /responses (matches Android §2.3).
    return providerItem.useResponseApi
      ? `${base}${providerItem.responsesPath?.trim() || "/responses"}`
      : `${base}${providerItem.chatCompletionsPath || "/chat/completions"}`;
  }
  // Normalize Claude URL: strip trailing /v1 and append /v1/messages (matches piBaseUrlFor and settings endpointPreview).
  if (providerItem.type === "claude") return `${base.replace(/\/v1$/, "")}/v1/messages`;
  return `${base}/models/{model}:generateContent`;
}

/** Resolve provider headers: OAuth uses resolveProviderAuthForProvider, API key uses providerHeaders.
 *  Merges provider-level customHeaders (#1952) for models/balance requests. */
async function headersForProvider(providerItem: Provider): Promise<Record<string, string>> {
  const resolved = await resolveProviderAuthForProvider(providerItem);
  const headers: Record<string, string> = { ...resolved.headers };
  for (const header of providerCustomHeaderRecords(providerItem)) {
    const name = String(header.name ?? header.key ?? "").trim();
    if (name) headers[name] = String(header.value ?? "");
  }
  return headers;
}

/** Populate official display names from models.dev for unclaimed rows (displayName === modelId). */
function applyOfficialDisplayNames(providerItem: Provider, models: Model[]): Model[] {
  if (!modelsDevCache) return models;
  const host = hostOfProvider(providerItem);
  return models.map((modelItem) =>
    isUnclaimedDisplayName(modelItem)
      ? { ...modelItem, displayName: officialDisplayNameFor(modelsDevCache, host, modelItem.modelId) ?? modelItem.displayName }
      : modelItem,
  );
}

export async function fetchProviderModels(providerItem: Provider) {
  // Subscription providers: bundled model catalog (Codex/Kimi lack usable /models endpoints).
  // 1. Google Gemini OAuth: fetch available models dynamically for signed-in accounts.
  if (
    providerItem.id === "google-gemini-oauth" ||
    providerItem.id === "2b6c1f84-73ad-4e35-b0c7-1a9e4d5f8c21" ||
    providerItem.name.toLowerCase().includes("gemini oauth") ||
    providerItem.oauth?.flow === ("gemini-oauth" as any)
  ) {
    if (geminiAccountRepository.listAccounts().length === 0) {
      throw new Error("Please click \"+ Add Google / Gemini Account\" above to sign in before fetching models.");
    }
    const acc = await geminiAccountRepository.acquireAccount();
    const endpoints = [
      "https://daily-cloudcode-pa.googleapis.com",
      "https://daily-cloudcode-pa.sandbox.googleapis.com",
      "https://cloudaicompanion.googleapis.com",
    ];
    let lastError: Error | null = null;
    for (const ep of endpoints) {
      try {
        const endpoint = `${ep}/v1internal:fetchAvailableModels`;
        const res = await fetchWithTimeout(endpoint, {
          method: "POST",
          headers: antigravityHeaders(acc.accessToken),
          body: JSON.stringify({}),
        });
        if (res.ok) {
          const raw = (await res.json()) as Record<string, any>;
          const modelsObj = raw?.models || {};
          const models: Model[] = [];
          for (const [modelId, details] of Object.entries<any>(modelsObj)) {
            if (details?.isInternal) continue;
            if (modelId === "gemini-3.1-pro-high") continue;
            if (modelId.startsWith("chat_") || modelId.startsWith("tab_")) continue;
            const existing = providerItem.models?.find((m) => m.modelId === modelId);
            const supportsImages = details?.supportsImages === true;
            const supportsThinking = details?.supportsThinking === true && !modelId.toLowerCase().includes("gpt-oss");
            models.push({
              id: existing?.id || crypto.randomUUID(),
              modelId,
              displayName: details?.displayName || modelId,
              type: "CHAT",
              inputModalities: supportsImages ? ["TEXT", "IMAGE"] : ["TEXT"],
              outputModalities: ["TEXT"],
              abilities: supportsThinking ? ["TOOL", "REASONING"] : ["TOOL"],
              tools: [],
            });
          }
          if (models.length > 0) {
            return {
              endpoint,
              models: applyOfficialDisplayNames(providerItem, models),
              preview: JSON.stringify(raw, null, 2),
            };
          }
        }
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
      }
    }
    throw lastError || new Error("Failed to fetch Gemini models: upstream request failed.");
  }

  // 2. ChatGPT (Codex) OAuth: fetch available models dynamically from upstream /models.
  if (
    providerItem.id === "7ce7e322-b995-4b0c-9d48-42e08dcfcdda" ||
    providerItem.name.toLowerCase() === "codex" ||
    providerItem.oauth?.flow === "openai-codex"
  ) {
    if (codexAccountRepository.listAccounts().length === 0) {
      throw new Error("Please click \"+ Add ChatGPT Account\" above to sign in before fetching models.");
    }
    const acc = await codexAccountRepository.acquireAccount();
    const endpoint = `${CODEX_BASE_URL}/codex/models?client_version=0.163.0`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${acc.accessToken}`,
      originator: "codex_cli_rs",
      "User-Agent": "codex_cli_rs/0.144.5 (Windows; x64)",
      Accept: "application/json",
    };
    if (acc.chatgptAccountId) {
      headers["ChatGPT-Account-Id"] = acc.chatgptAccountId;
    }
    const res = await fetchWithTimeout(endpoint, { headers });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Failed to fetch Codex models (${res.status}): ${text}`);
    }
    const raw = (await res.json()) as Record<string, any>;
    const rawList = Array.isArray(raw?.models) ? raw.models : [];
    const visible = rawList.filter((m) => m.visibility === "list").length > 0
      ? rawList.filter((m) => m.visibility === "list")
      : rawList;
    const models: Model[] = [];
    for (const m of visible) {
      const slug = String(m.slug || m.id || "").trim();
      if (!slug) continue;
      const existing = providerItem.models?.find((mod) => mod.modelId === slug);
      const reasoning = Array.isArray(m.supported_reasoning_levels) && m.supported_reasoning_levels.length > 0;
      models.push({
        id: existing?.id || crypto.randomUUID(),
        modelId: slug,
        displayName: m.display_name || slug,
        type: "CHAT",
        inputModalities: ["TEXT", "IMAGE"],
        outputModalities: ["TEXT"],
        abilities: reasoning ? ["TOOL", "REASONING"] : ["TOOL"],
        tools: [],
      });
    }
    if (models.length > 0) {
      return {
        endpoint,
        models: applyOfficialDisplayNames(providerItem, models),
        preview: JSON.stringify(raw, null, 2),
      };
    }
    throw new Error("Codex upstream returned no available models.");
  }

  if (isOAuthProvider(providerItem)) {
    const flow = oauthFlowFor(providerItem);
    const models = flow ? bundledModelsFor(flow.id, providerItem.models, providerItem.oauth?.credential) : (providerItem.models ?? []);
    return {
      endpoint: `bundled-catalog://${flow?.piProviderId ?? providerItem.name}`,
      models,
      preview: `Subscription provider model catalog is bundled with the app (${models.length} models), not fetched from upstream.`,
    };
  }
  const endpoint = modelsEndpointFor(providerItem);
  const started = Date.now();
  const headers = await headersForProvider(providerItem);
  let response: Response;
  try {
    response = await fetchWithTimeout(endpoint, { headers });
  } catch (err) {
    const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    addLog({
      providerId: providerItem.id,
      providerName: providerItem.name,
      url: endpoint,
      ok: false,
      status: 0,
      kind: "provider:models",
      durationMs: Date.now() - started,
      method: "GET",
      requestHeaders: headers,
      error: detail,
    });
    throw new Error(`Failed to fetch models: request could not reach provider.\n${detail}\n\nPlease check Base URL, API Key, proxy, firewall, or provider status.`);
  }
  const text = await response.text();
  let raw: any = {};
  try {
    raw = text ? JSON.parse(text) : {};
  } catch {
    raw = { text };
  }
  addLog({
    providerId: providerItem.id,
    providerName: providerItem.name,
    url: endpoint,
    ok: response.ok,
    status: response.status,
    kind: "provider:models",
    durationMs: Date.now() - started,
    method: "GET",
    requestHeaders: headers,
    responseHeaders: Object.fromEntries(response.headers.entries()),
    responseBody: textBody(text),
    error: response.ok ? undefined : textBody(text),
  });
  if (!response.ok) {
    if (response.status === 404 && providerItem.models.length > 0) {
      return {
        endpoint,
        models: providerItem.models,
        preview: `The provider did not expose a model-list endpoint at ${endpoint}; using the configured local model templates.`,
      };
    }
    // B: include final URL in 404 diagnostics (common Base URL misconfiguration signal).
    throw upstreamHttpError(providerItem, endpoint, response.status, text || response.statusText);
  }
  return { endpoint, models: applyOfficialDisplayNames(providerItem, normalizeFetchedModels(providerItem, raw)), preview: textBody(text) };
}

export async function fetchProviderBalance(providerItem: Provider) {
  const option = providerItem.balanceOption ?? { enabled: false, apiPath: "", resultPath: "" };
  if (!option.enabled) throw new Error("Balance query is not enabled");
  if (providerItem.type !== "openai") throw new Error("Balance query is only supported for OpenAI-compatible providers");
  const apiPath = String(option.apiPath ?? "").trim();
  if (!apiPath) throw new Error("Balance API Path is empty");
  const endpoint = /^https?:\/\//i.test(apiPath) ? apiPath : `${providerItem.baseUrl.replace(/\/+$/, "")}${apiPath.startsWith("/") ? apiPath : `/${apiPath}`}`;
  const started = Date.now();
  const headers = await headersForProvider(providerItem);
  let response: Response;
  try {
    response = await fetchWithTimeout(endpoint, { headers });
  } catch (err) {
    const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    addLog({
      providerId: providerItem.id,
      providerName: providerItem.name,
      url: endpoint,
      ok: false,
      status: 0,
      kind: "provider:balance",
      durationMs: Date.now() - started,
      method: "GET",
      requestHeaders: headers,
      error: detail,
    });
    throw new Error(`Balance query request failed: ${detail}`);
  }
  const text = await response.text();
  let raw: any = {};
  try {
    raw = text ? JSON.parse(text) : {};
  } catch {
    raw = { text };
  }
  addLog({
    providerId: providerItem.id,
    providerName: providerItem.name,
    url: endpoint,
    ok: response.ok,
    status: response.status,
    kind: "provider:balance",
    durationMs: Date.now() - started,
    method: "GET",
    requestHeaders: headers,
    responseHeaders: Object.fromEntries(response.headers.entries()),
    responseBody: textBody(text),
    error: response.ok ? undefined : textBody(text),
  });
  if (!response.ok) throw new Error(`Balance query failed: ${response.status} ${text.slice(0, 500) || response.statusText}`);
  // Evaluate balance via expression DSL (matches Android JsonExpression, e.g. `data.total_credits - data.total_usage`).
  const resultPath = String(option.resultPath ?? "").trim();
  let value: string;
  try {
    value = evaluateJsonExpr(resultPath, raw);
  } catch (err) {
    if (err instanceof ParseError) throw new Error(`Invalid balance result path expression: ${resultPath || "(empty)"} (${err.message})`);
    throw err;
  }
  // Format numbers to 2 decimal places; empty result means path did not match.
  const numeric = Number(value);
  const formatted = value.trim() !== "" && Number.isFinite(numeric) ? numeric.toFixed(2) : value.trim();
  if (!formatted) throw new Error(`Balance result path returned no value: ${resultPath || "(root)"}`);
  return { status: "ok", endpoint, value: formatted, preview: textBody(text) };
}

function providerTestAssistant(modelItem?: Model): Assistant {
  return {
    ...findAssistant(state.settings.assistants, state.settings.assistantId),
    systemPrompt: "",
    temperature: null,
    topP: null,
    maxTokens: null,
    reasoningLevel: "off",
    customHeaders: [],
    customBodies: [],
    chatModelId: modelItem?.id ?? null,
  } as Assistant;
}

function providerTestPayload(providerItem: Provider, mode: "non_stream" | "stream" | "tools", selectedModel: string, baseUrlOverride?: string) {
  if (providerItem.type === "google") {
    const body: any = {
      contents: [{ role: "user", parts: [{ text: mode === "tools" ? "Use the get_current_time tool." : "hello" }] }],
      systemInstruction: { parts: [{ text: "You are a helpful assistant" }] },
    };
    if (mode === "tools") {
      body.tools = [{ functionDeclarations: [{ name: "get_current_time", description: "Get the current date and time.", parameters: { type: "object", properties: {} } }] }];
    }
    const suffix = mode === "stream" ? "streamGenerateContent?alt=sse" : "generateContent";
    return { url: `${(baseUrlOverride?.trim() || providerItem.baseUrl).replace(/\/+$/, "")}/models/${selectedModel}:${suffix}`, body };
  }
  if (providerItem.type === "claude") {
    const body: any = {
      model: selectedModel,
      // Anthropic requires max_tokens; clamp 4096 probe budget via internalOutputCap for models with lower limits.
      max_tokens: internalOutputCap(modelsDevCache, providerItem, selectedModel, PROVIDER_TEST_OUTPUT_TOKENS),
      stream: mode === "stream",
      system: "You are a helpful assistant",
      messages: [{ role: "user", content: mode === "tools" ? "Use the get_current_time tool." : "hello" }],
    };
    if (mode === "tools") {
      body.tools = [{ name: "get_current_time", description: "Get the current date and time.", input_schema: { type: "object", properties: {} } }];
      body.tool_choice = { type: "tool", name: "get_current_time" };
    }
    return { url: endpointFor(providerItem, baseUrlOverride), body };
  }
  if (providerItem.useResponseApi) {
    const body: any = {
      model: selectedModel,
      input: [
        { role: "system", content: "You are a helpful assistant" },
        { role: "user", content: mode === "tools" ? "Use the get_current_time tool." : "hello" },
      ],
      stream: mode === "stream",
      store: false,
    };
    if (mode === "tools") {
      body.tools = [{ type: "function", name: "get_current_time", description: "Get the current date and time.", parameters: { type: "object", properties: {} } }];
      body.tool_choice = { type: "function", name: "get_current_time" };
    }
    return { url: endpointFor(providerItem, baseUrlOverride), body };
  }
  const body: any = {
    model: selectedModel,
    messages: [
      { role: "system", content: "You are a helpful assistant" },
      { role: "user", content: mode === "tools" ? "Use the get_current_time tool." : "hello" },
    ],
    stream: mode === "stream",
  };
  if (mode === "stream" && hostOfProvider(providerItem) !== "api.mistral.ai") body.stream_options = { include_usage: true };
  if (mode === "tools") {
    body.tools = [{ type: "function", function: { name: "get_current_time", description: "Get the current date and time.", parameters: { type: "object", properties: {} } } }];
    // Use `"auto"` to match the live request path (conversations/orchestrator.ts) and the Android client
    // (which never sets tool_choice at all — same as auto by default). The previous shape
    // `{ type: "function", function: { name: ... } }` is the OpenAI "force this specific
    // function" format; Deepseek's API doesn't reliably emit standard tool_calls deltas
    // for that form when streaming, so the test would falsely fail. The user prompt
    // ("Use the get_current_time tool.") is explicit enough that any well-behaved model
    // will call the tool under "auto" mode.
    body.tool_choice = "auto";
  }
  return { url: endpointFor(providerItem, baseUrlOverride), body };
}

async function readProviderTestStream(response: Response, providerItem: Provider) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let buffer = "";
  let preview = "";
  let sawEvent = false;
  const appendPreview = (text: string) => {
    if (!text) return;
    preview += text;
    if (preview.length > 6000) preview = `${preview.slice(0, 6000)}...`;
  };
  // 120s between upstream chunks before declaring the connection dead. Was 10 minutes;
  // dropped to 2 minutes so a half-open TCP / Cloudflare hiccup releases the connection
  // (and its slot in the frontend's 6-per-host pool) much faster. Reasoning models can
  // pause 30+s mid-thought but rarely 2 min — well within tolerance.
  // Topic 7: use shared idle-timeout wrapper from foundation/net.
  const readChunk = () =>
    readWithIdleTimeout(() => reader.read(), 120_000, "Streaming test timed out: no SSE data received from provider within 2 minutes");
  const consumePayload = (payload: string) => {
    if (!payload || payload === "[DONE]") return;
    sawEvent = true;
    try {
      const raw = JSON.parse(payload);
      if (providerItem.type === "google") {
        appendPreview(String(raw.candidates?.[0]?.content?.parts?.[0]?.text ?? ""));
        return;
      }
      if (providerItem.type === "claude") {
        appendPreview(String(raw.delta?.text ?? raw.content_block?.text ?? raw.message?.content?.[0]?.text ?? ""));
        return;
      }
      const delta = raw.choices?.[0]?.delta ?? raw.choices?.[0]?.message ?? responseEventToDelta(raw) ?? {};
      const text = deltaTextContent(delta);
      const reasoning = deltaReasoningContent(delta);
      if (text) appendPreview(text);
      else if (reasoning) appendPreview(`[reasoning] ${reasoning}`);
      else if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
        const names = delta.tool_calls
          .map((call: any) => String(call?.function?.name ?? "").trim())
          .filter(Boolean)
          .join(", ");
        appendPreview(names ? `[tool_calls] ${names}` : "[tool_calls]");
      } else if (raw.usage) {
        appendPreview("[usage]");
      }
    } catch {
      appendPreview(payload);
    }
  };
  try {
    for (;;) {
      const { done, value } = await readChunk();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split(/\n\n+/);
      buffer = parts.pop() ?? "";
      for (const part of parts) {
        for (const payload of parseSseChunks(part)) consumePayload(payload);
      }
      if (sawEvent) break;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // The stream may already be closed by the provider.
    }
  }
  for (const payload of parseSseChunks(buffer)) consumePayload(payload);
  return preview.trim() || (sawEvent ? "Streaming events received" : "Streaming connection established, but provider returned no parseable content");
}

export async function runProviderCheck(providerItem: Provider, mode: "non_stream" | "stream" | "tools", selectedModel: string, fetchedModels: Model[] = []) {
  const modelItem = providerTestModel(providerItem, selectedModel, fetchedModels);
  const assistant = providerTestAssistant(modelItem);
  const started = Date.now();
  // Resolve credentials before building URL (subscription baseUrl may be derived from credentials).
  const resolved = await resolveProviderAuthForProvider(providerItem);
  const { url, body: rawBody } = providerTestPayload(providerItem, mode, selectedModel, resolved.baseUrl);
  const body = applyCustomBody(rawBody, assistant, modelItem);
  const credentialHeaders = resolved.headers;
  const headers = applyRequestHeaders(
    {
      "Content-Type": "application/json",
      ...(mode === "stream" ? { Accept: "text/event-stream" } : {}),
      ...credentialHeaders,
    },
    assistant,
    providerItem,
    modelItem,
  );
  // Apply subscription provider shaping after body is finalized (§13.3).
  if (providerItem.authMode === "oauth" && providerItem.oauth) {
    applyShaping(providerItem.oauth.flow, headers, body, providerItem.oauth.credential);
  }
  let response: Response;
  try {
    response = await fetchWithTimeout(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      // Allow up to 300s total for streaming tests (120s idle timeout applies); 60s for non-streaming/tool tests.
      timeoutMs: mode === "stream" ? 300_000 : 60_000,
    });
  } catch (err) {
    const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    addLog({
      providerId: providerItem.id,
      providerName: providerItem.name,
      url,
      ok: false,
      status: 0,
      kind: `provider:test:${mode}`,
      durationMs: Date.now() - started,
      method: "POST",
      requestHeaders: headers,
      requestBody: jsonBody(body),
      responseBody: "",
      error: detail,
    });
    return {
      mode,
      ok: false,
      status: 0,
      endpoint: url,
      preview: `Request could not reach provider.\n${detail}\n\nPlease check Base URL, API path, proxy, firewall, certificates, or provider status.`,
    };
  }
  let text = "";
  try {
    text = mode === "stream" && response.ok ? await readProviderTestStream(response, providerItem) : await response.text();
  } catch (err) {
    const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    addLog({
      providerId: providerItem.id,
      providerName: providerItem.name,
      url,
      ok: false,
      status: response.status,
      kind: `provider:test:${mode}`,
      durationMs: Date.now() - started,
      method: "POST",
      requestHeaders: headers,
      responseHeaders: Object.fromEntries(response.headers.entries()),
      requestBody: jsonBody(body),
      responseBody: textBody(text),
      error: detail,
    });
    return {
      mode,
      ok: false,
      status: response.status,
      endpoint: url,
      preview: `Connected to provider, but streaming read failed.\n${detail}`,
    };
  }
  addLog({
    providerId: providerItem.id,
    providerName: providerItem.name,
    url,
    ok: response.ok,
    status: response.status,
    kind: `provider:test:${mode}`,
    durationMs: Date.now() - started,
    method: "POST",
    requestHeaders: headers,
    responseHeaders: Object.fromEntries(response.headers.entries()),
    requestBody: jsonBody(body),
    responseBody: textBody(text),
    error: response.ok ? undefined : textBody(text),
  });
  return {
    mode,
    ok: response.ok,
    status: response.status,
    endpoint: url,
    preview: textBody(text || (mode === "stream" && response.ok ? "Streaming test received events" : "")),
  };
}

/** Audit R5-3: check whether credential/endpoint fields changed (invalidating prior testPassed).
 *  For OAuth, sign-out or refresh rotation counts as changed; initial sign-in does not. */
export function providerAuthChanged(prev: Provider, next: Provider): boolean {
  const fields = ["type", "apiKey", "baseUrl", "chatCompletionsPath"] as const;
  if (fields.some((key) => String(prev[key] ?? "") !== String(next[key] ?? ""))) return true;
  if ((prev.useResponseApi === true) !== (next.useResponseApi === true)) return true;
  // Provider custom headers affect real requests (#1952); shallow compare flat {name, value} entries.
  const headerKey = (list: unknown) => JSON.stringify(Array.isArray(list) ? list : []);
  if (headerKey(prev.customHeaders) !== headerKey(next.customHeaders)) return true;
  // OAuth diff: sign-out or refresh rotation counts as changed; initial sign-in does not.
  const prevRefresh = prev.oauth?.credential?.refresh;
  const nextRefresh = next.oauth?.credential?.refresh;
  const prevHas = prev.oauth != null;
  const nextHas = next.oauth != null;
  if (prevHas && !nextHas) return true;
  if (prevHas && nextHas && prevRefresh !== nextRefresh) return true;
  return false;
}

export function markProviderTestResult(providerItem: Provider, checks: Array<{ mode: string; ok: boolean }>) {
  if (!providerTestCorePassed(checks)) return;
  updateSettings({
    ...state.settings,
    providers: state.settings.providers.map((item) =>
      // R5-3: skip stamping if credentials/endpoint changed while test was in flight.
      item.id === providerItem.id && !providerAuthChanged(item, providerItem)
        ? { ...item, testPassed: true, testPassedAt: Date.now() }
        : item,
    ),
  });
}
