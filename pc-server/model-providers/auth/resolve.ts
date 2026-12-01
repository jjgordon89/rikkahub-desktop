// model-providers/auth/resolve.ts — Unified credential resolution for engine and auxiliary calls.
// Dual track:
//   apiKey providers -> providerHeaders() unchanged;
//   oauth providers  -> pi-ai resolveProviderAuth (locked refresh) + toAuth -> { headers, baseUrl }.
// Only core refreshes tokens; engines receive short-lived access tokens.

import { defaultProviderAuthContext } from "../../../pi/packages/ai/src/auth/context.ts";
import { resolveProviderAuth } from "../../../pi/packages/ai/src/auth/resolve.ts";
import type { Provider } from "../../foundation/types";
import { providerHeaders } from "../index";
import { createPiCredentialStore } from "./credential-store";
import { OAUTH_FLOWS, loadOAuthFlow, oauthFlowFor } from "./flows";
import { geminiAccountRepository, antigravityHeaders, GEMINI_CODE_ASSIST_ENDPOINT } from "../gemini-oauth/repository";
import { codexAccountRepository, CODEX_BASE_URL } from "../codex-oauth/repository";

export interface ResolvedProviderAuth {
  /** Flat headers for engine injection (providerHeaders() for apiKey; normalized toAuth for oauth). */
  headers: Record<string, string>;
  /** Optional per-credential baseUrl from toAuth (e.g. Copilot; oauth track only). */
  baseUrl?: string;
  /** Account identifier (e.g. Codex chatgpt_account_id) for shaping and logging. */
  accountId?: string;
}

// Reuse pi defaultProviderAuthContext() for env/file probing to avoid drift.
const ambientEnv = defaultProviderAuthContext();

export async function resolveProviderAuthForProvider(
  provider: Provider,
  opts?: { signal?: AbortSignal; minOAuthValidityMs?: number },
): Promise<ResolvedProviderAuth> {
  // 1. Google Gemini OAuth Multi-Account Round-Robin
  if (
    provider.id === "google-gemini-oauth" ||
    provider.id === "2b6c1f84-73ad-4e35-b0c7-1a9e4d5f8c21" ||
    (provider.name ?? "").toLowerCase().includes("gemini oauth") ||
    provider.oauth?.flow === ("gemini-oauth" as any)
  ) {
    const acc = await geminiAccountRepository.acquireAccount();
    return {
      headers: antigravityHeaders(acc.accessToken),
      baseUrl: GEMINI_CODE_ASSIST_ENDPOINT,
      accountId: acc.id,
    };
  }

  // 2. ChatGPT (Codex) OAuth Multi-Account Round-Robin
  if (
    provider.id === "7ce7e322-b995-4b0c-9d48-42e08dcfcdda" ||
    (provider.name ?? "").toLowerCase() === "codex" ||
    ((provider.id === "98d0557b-0700-41e5-b1d6-ee875a53ae5a" || provider.oauth?.flow === "openai-codex") &&
    codexAccountRepository.listAccounts().length > 0)
  ) {
    const acc = await codexAccountRepository.acquireAccount();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${acc.accessToken}`,
      originator: "codex_cli_rs",
      "User-Agent": "codex_cli_rs/0.144.5 (Windows; x64)",
    };
    if (acc.chatgptAccountId) {
      headers["ChatGPT-Account-Id"] = acc.chatgptAccountId;
    }
    return {
      headers,
      baseUrl: CODEX_BASE_URL,
      accountId: acc.id,
    };
  }

  if (provider.authMode !== "oauth" || !provider.oauth) {
    // Logged-out subscription provider selected on host path: fail fast instead of falling back
    // to providerHeaders() with an empty Bearer token.
    if (provider.authMode === "oauth" && oauthFlowFor(provider)) {
      throw new Error(`OAuth credential unavailable for ${provider.id}`);
    }
    return { headers: providerHeaders(provider) };
  }

  const flow = OAUTH_FLOWS[provider.oauth.flow];
  if (!flow) throw new Error(`OAuth flow not registered: ${provider.oauth.flow}`);
  // Workspace-only subscriptions (chatCapable:false, e.g. Claude Pro/Max) are blocked on host paths;
  // the pi engine reads credentials via createPiCredentialStore directly.
  if (flow.chatCapable === false) {
    throw new Error("Claude subscription (Claude Pro/Max) is only available in workspace mode, not chat mode. Please use this provider in a workspace task.");
  }
  const oauth = await loadOAuthFlow(flow.id);

  const result = await resolveProviderAuth(
    { id: flow.piProviderId, auth: { oauth } },
    createPiCredentialStore(),
    ambientEnv,
    { signal: opts?.signal, minOAuthValidityMs: opts?.minOAuthValidityMs },
  );

  if (!result) throw new Error(`OAuth credential unavailable for ${provider.id}`);
  const headers: Record<string, string> = {};
  if (result.auth.headers) {
    for (const [key, value] of Object.entries(result.auth.headers)) {
      if (typeof value === "string") headers[key] = value;
    }
  }
  if (result.auth.apiKey && !headers.Authorization) headers.Authorization = `Bearer ${result.auth.apiKey}`;
  return {
    headers,
    baseUrl: result.auth.baseUrl,
    accountId: typeof (result as { accountId?: unknown }).accountId === "string" ? (result as { accountId?: string }).accountId : undefined,
  };
}
