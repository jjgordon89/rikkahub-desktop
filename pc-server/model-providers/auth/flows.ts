// model-providers/auth/flows.ts — OAuth flow registry (plan §2.4).
// Sole host module touching pi-ai auth protocol (load/resolve and flow implementations);
// other files only consume this declarative metadata. Adding a subscription provider = add here + shaping/catalog.

import type { OAuthCredential } from "../../../pi/packages/ai/src/auth/types.ts";
import type { OAuthFlowId, Provider } from "../../foundation/types";

export type PiOAuthAuth = {
  name: string;
  login(interaction: any): Promise<OAuthCredential>;
  refresh(credential: OAuthCredential, signal: AbortSignal): Promise<OAuthCredential>;
  toAuth(credential: OAuthCredential): Promise<{ apiKey?: string; headers?: Record<string, string>; baseUrl?: string }>;
};

export interface OAuthFlowMeta {
  id: OAuthFlowId;
  /** Corresponding loader function name in pi-ai load.ts. */
  loader: "loadOpenAICodexOAuth" | "loadKimiCodingOAuth" | "loadGitHubCopilotOAuth" | "loadXaiOAuth" | "loadAnthropicOAuth";
  /** Login methods: null = direct flow (e.g. Kimi device code only); array = prompt user to select first. */
  loginMethods: ReadonlyArray<{ id: string; labelKey: string }> | null;
  /** Built-in pi-ai provider ID (used for resolveProviderAuth / built-in model catalog / pi engine identity). */
  piProviderId: string;
  /** Fixed UUID of the host preset subscription provider — immutable once released (referenced by state/backups).
   *  Sole reverse-lookup key between host provider row and flow when signed out (no oauth row yet):
   *  all lookups go through oauthFlowFor; do not duplicate this mapping elsewhere. */
  presetProviderId: string;
  /** Whether usable in the chat engine (default true). Claude Pro/Max credentials require full Claude Code
   *  spoofing (built into pi api/anthropic-messages.ts), so host chat engine blocks it at resolve,
   *  and frontend hides it from chat picker with a workspace-only notice.
   *  [Invariant] pi engine intentionally bypasses resolve.ts (uses createPiCredentialStore directly),
   *  so this gate only guards host paths; re-evaluate if either side changes.
   */
  chatCapable?: boolean;
  /** Whether device-code verificationUri is already a complete URL (RFC 8628 verification_uri_complete
   *  with user_code). pi has no separate field: kimi/xai fold it into verificationUri, whereas
   *  openai-codex/github-copilot use a bare URL requiring manual code entry. When true, login emits
   *  autoOpenUrl so frontend auto-opens the browser. */
  deviceCodeAutoOpen?: boolean;
}

export const OAUTH_FLOWS: Record<OAuthFlowId, OAuthFlowMeta> = {
  "openai-codex": {
    id: "openai-codex",
    loader: "loadOpenAICodexOAuth",
    loginMethods: [
      { id: "browser", labelKey: "settings:providers.oauth.method.browser" },
      { id: "device_code", labelKey: "settings:providers.oauth.method.device_code" },
    ],
    piProviderId: "openai-codex",
    presetProviderId: "98d0557b-0700-41e5-b1d6-ee875a53ae5a", // ChatGPT (Codex subscription)
  },
  "kimi-coding": {
    id: "kimi-coding",
    loader: "loadKimiCodingOAuth",
    loginMethods: null,
    piProviderId: "kimi-coding",
    presetProviderId: "f9622c8b-5037-4540-b875-3d301521367b", // Kimi Code
    deviceCodeAutoOpen: true,
  },
  "github-copilot": {
    id: "github-copilot",
    loader: "loadGitHubCopilotOAuth",
    loginMethods: null,
    piProviderId: "github-copilot",
    presetProviderId: "55bff930-76fb-47e4-a19c-6b48e201bf48", // P2
  },
  xai: {
    id: "xai",
    loader: "loadXaiOAuth",
    loginMethods: null,
    piProviderId: "xai",
    presetProviderId: "5ec4bda4-5511-4e86-9c3f-b08d37d23dc1", // xAI SuperGrok,P2
    deviceCodeAutoOpen: true, // falls back to bare URL + manual code entry if verificationUriComplete is absent
  },
  anthropic: {
    id: "anthropic",
    loader: "loadAnthropicOAuth",
    loginMethods: null,
    piProviderId: "anthropic",
    presetProviderId: "d4f86913-80d5-45e4-84ea-3e652ac63cda", // Claude Pro/Max, P3 (workspace only)
    chatCapable: false,
  },
};

/** Map host provider row -> OAuth flow. Signed-in rows use oauth.flow; signed-out preset
 *  subscription providers look up by fixed UUID. Non-subscription providers return undefined. */
export function oauthFlowFor(provider: Pick<Provider, "id" | "oauth">): OAuthFlowMeta | undefined {
  const byRow = provider.oauth?.flow ? OAUTH_FLOWS[provider.oauth.flow] : undefined;
  if (byRow) return byRow;
  if (provider.id === "7ce7e322-b995-4b0c-9d48-42e08dcfcdda") return OAUTH_FLOWS["openai-codex"];
  return Object.values(OAUTH_FLOWS).find((flow) => flow.presetProviderId === provider.id);
}

/** Whether id is a fixed UUID of a preset subscription provider. */
export function isPresetOAuthProviderId(providerId: string): boolean {
  return Object.values(OAUTH_FLOWS).some((flow) => flow.presetProviderId === providerId);
}

const cache = new Map<OAuthFlowId, Promise<PiOAuthAuth>>();

/** Test injection hook: override a flow's pi-ai implementation (e.g. offline toAuth). Test-only. */
export function overrideOAuthFlow(flowId: OAuthFlowId, impl: PiOAuthAuth): void {
  cache.set(flowId, Promise.resolve(impl));
}

/** Clear test overrides and restore lazy-loaded real implementations. Test-only. */
export function clearOAuthFlowOverride(flowId: OAuthFlowId): void {
  cache.delete(flowId);
}

// Statically import all loaders and implementations — bun --compile only bundles static imports.
// pi's load.ts exposes registerBundledOAuthFlowLoaders for standalone binaries.
import {
  loadOpenAICodexOAuth,
  loadKimiCodingOAuth,
  loadGitHubCopilotOAuth,
  loadXaiOAuth,
  loadAnthropicOAuth,
  registerBundledOAuthFlowLoaders,
} from "../../../pi/packages/ai/src/auth/oauth/load.ts";
import { openaiCodexOAuth } from "../../../pi/packages/ai/src/auth/oauth/openai-codex.ts";
import { kimiCodingOAuth } from "../../../pi/packages/ai/src/auth/oauth/kimi-coding.ts";
import { githubCopilotOAuth } from "../../../pi/packages/ai/src/auth/oauth/github-copilot.ts";
import { xaiOAuth } from "../../../pi/packages/ai/src/auth/oauth/xai.ts";
import { anthropicOAuth } from "../../../pi/packages/ai/src/auth/oauth/anthropic.ts";

// Register statically bundled OAuth implementations in Bun standalone mode, bypassing dynamic imports.
if (Bun.isStandaloneExecutable) {
  registerBundledOAuthFlowLoaders({
    openaiCodex: () => openaiCodexOAuth,
    kimiCoding: () => kimiCodingOAuth,
    githubCopilot: () => githubCopilotOAuth,
    xai: () => xaiOAuth,
    anthropic: () => anthropicOAuth,
    openrouter: () => {
      throw new Error("OpenRouter OAuth not implemented in this build");
    },
    radius: () => {
      throw new Error("Radius OAuth not implemented in this build");
    },
  });
}

const loaderRegistry = {
  loadOpenAICodexOAuth,
  loadKimiCodingOAuth,
  loadGitHubCopilotOAuth,
  loadXaiOAuth,
  loadAnthropicOAuth,
} as const;

/** Lazy-load a flow's pi-ai OAuthAuth implementation (executes loader once and caches result). */
export function loadOAuthFlow(flowId: OAuthFlowId): Promise<PiOAuthAuth> {
  let cached = cache.get(flowId);
  if (!cached) {
    const loaderName = OAUTH_FLOWS[flowId].loader;
    const loader = loaderRegistry[loaderName];
    if (!loader) throw new Error(`pi-ai OAuth loader missing: ${loaderName}`);
    // pi's toAuth returns a ModelAuth discriminated union; PiOAuthAuth is the minimal host-side view
    // (apiKey/headers/baseUrl) — structurally identical at runtime.
    cached = loader() as Promise<PiOAuthAuth>;
    cache.set(flowId, cached);
  }
  return cached;
}
