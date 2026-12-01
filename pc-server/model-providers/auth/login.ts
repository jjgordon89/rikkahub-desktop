// model-providers/auth/login.ts — OAuth login orchestration (§2.4, §4.3).
// Manages startLogin / cancelLogin / logout and translates pi-ai AuthInteraction into
// host SSE events (provider_auth). Enforces single attempt per provider, 10-min timeout,
// atomic commit on success, clean rollback on cancel/error, and zero credential leakage.

import type { OAuthCredential, ProviderAuthInteraction } from "../../../pi/packages/ai/src/auth/types.ts";
import { updateSettings } from "../../app-config";
import type { OAuthFlowId, Provider } from "../../foundation/types";
import { reportError } from "../../observability/app-errors";
import { state } from "../../persistence/json-store";
import { bundledModelsFor } from "./catalog";
import { OAUTH_FLOWS, loadOAuthFlow, oauthFlowFor } from "./flows";
import { shapingFor } from "./shaping";

export type LoginPhase =
  | "select_method"
  | "waiting_input"
  | "waiting_browser"
  | "waiting_device_code"
  | "exchanging"
  | "success"
  | "error"
  | "cancelled";

export interface ProviderAuthEvent {
  providerId: string;
  flow: string;
  phase: LoginPhase;
  /** Selectable login methods during select_method (id + i18n labelKey). */
  methods?: ReadonlyArray<{ id: string; labelKey: string }>;
  /** Authorization URL during waiting_browser. */
  authUrl?: string;
  /** Device code details during waiting_device_code; autoOpenUrl is set when deviceCodeAutoOpen is enabled. */
  deviceCode?: { userCode: string; verificationUri: string; expiresInSeconds?: number; autoOpenUrl?: string };
  message?: string;
  /** Input placeholder during waiting_input (e.g. Copilot enterprise domain). */
  placeholder?: string;
}

type AttemptState = {
  controller: AbortController;
  timeout: ReturnType<typeof setTimeout>;
  /** Pending prompt resolver (rejected on cancellation). */
  pendingPrompt?: { reject: (err: Error) => void };
  /** Most recently broadcast event. */
  lastEvent?: ProviderAuthEvent;
};

// providerId -> active login attempt (in-memory only).
const attempts = new Map<string, AttemptState>();

let broadcast: (event: ProviderAuthEvent) => void = () => {};
/** Injected by api/sse.ts to push login progress to frontend. */
export function initProviderAuthBroadcast(fn: (event: ProviderAuthEvent) => void): void {
  broadcast = fn;
}

function emit(event: ProviderAuthEvent, attempt?: AttemptState): void {
  if (attempt) attempt.lastEvent = event;
  try {
    broadcast(event);
  } catch (error) {
    reportError("provider", "warn", "provider_auth broadcast failed", error, "oauth_broadcast_failed");
  }
}

const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;

function cleanup(providerId: string): void {
  const attempt = attempts.get(providerId);
  if (!attempt) return;
  clearTimeout(attempt.timeout);
  attempts.delete(providerId);
}

/** Terminalize attempt: broadcast and clean up only if owner still matches the active attempt. */
function finish(providerId: string, event: ProviderAuthEvent, owner?: AttemptState): void {
  const current = attempts.get(providerId);
  if (owner && current !== owner) {
    emit(event);
    return;
  }
  emit(event, current);
  cleanup(providerId);
}

/** Persist successful login: write oauth + authMode=oauth, set enabled via shapingFor(flowId).autoEnable,
 *  and populate bundled models if none exist. */
function commitLogin(providerId: string, flowId: OAuthFlowId, credential: OAuthCredential): boolean {
  const provider = state.settings.providers.find((p) => p.id === providerId);
  if (!provider) return false;
  // Populate bundled catalog only when no models exist yet.
  const bundled = provider.models.length > 0 ? provider.models : bundledModelsFor(flowId, [], credential as unknown as Record<string, unknown>);
  const autoEnable = shapingFor(flowId).autoEnable ?? true;
  const providers = state.settings.providers.map((p): Provider =>
    p.id === providerId
      ? {
          ...p,
          authMode: "oauth" as const,
          enabled: autoEnable,
          models: bundled,
          oauth: {
            flow: flowId,
            credential: credential as unknown as Record<string, import("../../foundation/types").JsonValue>,
            signedInAt: Date.now(),
          },
        }
      : p,
  );
  updateSettings({ ...state.settings, providers });
  return true;
}

/** Sign out: strip oauth and set enabled=false while keeping authMode="oauth" (subscription providers are OAuth-only).
 *  Also strips any stale derived oauthStatus persisted by legacy settings/provider POST. */
export function logoutProvider(providerId: string): boolean {
  const provider = state.settings.providers.find((p) => p.id === providerId);
  if (!provider) return false;
  const staleStatus = (provider as Provider & { oauthStatus?: unknown }).oauthStatus != null;
  if (!provider.oauth && !staleStatus) return false;
  // Cancel any in-progress login attempt first.
  cancelLogin(providerId);
  const providers = state.settings.providers.map((p): Provider => {
    if (p.id !== providerId) return p;
    const { oauth: _oauth, oauthStatus: _stale, ...rest } = p as Provider & { oauthStatus?: unknown };
    return { ...rest, enabled: false };
  });
  updateSettings({ ...state.settings, providers });
  return true;
}

export function cancelLogin(providerId: string): void {
  const attempt = attempts.get(providerId);
  if (!attempt) return;
  attempt.pendingPrompt?.reject(new Error("Login cancelled"));
  attempt.controller.abort();
  finish(providerId, { providerId, flow: flowOf(providerId), phase: "cancelled", message: "Login cancelled" });
}

function flowOf(providerId: string): string {
  return state.settings.providers.find((p) => p.id === providerId)?.oauth?.flow ?? "";
}

/** AuthInteraction adapter translating pi prompt/notify callbacks into SSE events. */
function makeInteraction(providerId: string, flow: string, attempt: AttemptState): ProviderAuthInteraction {
  return {
    signal: attempt.controller.signal,
    notify(event) {
      const base = { providerId, flow };
      if (event.type === "auth_url") {
        emit({ ...base, phase: "waiting_browser", authUrl: event.url, message: event.instructions }, attempt);
      } else if (event.type === "device_code") {
        const meta = OAUTH_FLOWS[flow as keyof typeof OAUTH_FLOWS];
        emit(
          {
            ...base,
            phase: "waiting_device_code",
            deviceCode: {
              userCode: event.userCode,
              verificationUri: event.verificationUri,
              expiresInSeconds: event.expiresInSeconds,
              autoOpenUrl: meta?.deviceCodeAutoOpen ? event.verificationUri : undefined,
            },
          },
          attempt,
        );
      } else if (event.type === "progress" || event.type === "info") {
        emit({ ...base, phase: "exchanging", message: event.message }, attempt);
      }
    },
    prompt(prompt) {
      if (attempt.controller.signal.aborted) return Promise.reject(new Error("Login cancelled"));
      if (prompt.type === "select") {
        // select: broadcast login method options and await id via manual-code endpoint.
        const meta = OAUTH_FLOWS[flow as keyof typeof OAUTH_FLOWS];
        emit(
          {
            providerId,
            flow,
            phase: "select_method",
            methods: meta?.loginMethods ?? prompt.options.map((o) => ({ id: o.id, labelKey: o.label })),
            message: prompt.message,
          },
          attempt,
        );
      } else if (prompt.type === "manual_code") {
        // Preserve lastAuthUrl so the browser-link/copy/manual-code UI stays visible when prompt follows notify.
        emit(
          { providerId, flow, phase: "waiting_browser", authUrl: attempt.lastEvent?.authUrl, message: prompt.message },
          attempt,
        );
      } else if (prompt.type === "text" || prompt.type === "secret") {
        // Text input (e.g. Copilot enterprise domain, empty = github.com), submitted via manual-code endpoint.
        emit(
          { providerId, flow, phase: "waiting_input", message: prompt.message, placeholder: prompt.placeholder },
          attempt,
        );
      }
      return new Promise<string>((resolve, reject) => {
        attempt.pendingPrompt = { reject };
        // manual-code endpoint calls resumePrompt to deliver user input.
        pendingPromptResolvers.set(providerId, resolve);
        prompt.signal?.addEventListener("abort", () => {
          pendingPromptResolvers.delete(providerId);
          reject(new Error("Login cancelled"));
        });
      });
    },
  };
}

// Channel for manual-code endpoint to deliver user input: providerId -> prompt resolver.
const pendingPromptResolvers = new Map<string, (value: string) => void>();

/** Deliver login method selection or manually pasted auth code/redirect URL from frontend. */
export function resumePrompt(providerId: string, input: string): boolean {
  const resolve = pendingPromptResolvers.get(providerId);
  if (!resolve) return false;
  pendingPromptResolvers.delete(providerId);
  resolve(input);
  return true;
}

export type LoginOutcome = { ok: true } | { ok: false; error: string };

/** Start login. Returns once the attempt is registered and flow module loaded; the actual OAuth flow
 *  runs in the background and streams progress via SSE provider_auth. `completion` resolves on finish. */
export async function startLogin(
  providerId: string,
): Promise<{ ok: true; completion: Promise<LoginOutcome> } | { ok: false; error: string }> {
  const provider = state.settings.providers.find((p) => p.id === providerId);
  if (!provider) return { ok: false, error: "provider not found" };
  if (provider.authMode !== "oauth") return { ok: false, error: "provider is not an OAuth provider" };
  if (attempts.has(providerId)) return { ok: false, error: "login already in progress" };

  // Resolve flow: use stored oauth.flow if present, otherwise look up preset UUID via oauthFlowFor.
  const flowId = oauthFlowFor(provider)?.id;
  if (!flowId) return { ok: false, error: "unknown OAuth flow" };

  const controller = new AbortController();
  const attempt: AttemptState = {
    controller,
    timeout: setTimeout(() => {
      cancelLogin(providerId);
    }, LOGIN_TIMEOUT_MS),
  };
  attempts.set(providerId, attempt);
  // Emit an initial 'exchanging' frame immediately so page refresh before first notify can still restore/cancel.
  emit({ providerId, flow: flowId, phase: "exchanging", message: "Preparing login..." }, attempt);

  let oauth: Awaited<ReturnType<typeof loadOAuthFlow>>;
  try {
    oauth = await loadOAuthFlow(flowId);
  } catch (error) {
    // Module load failure is synchronous; surface directly to HTTP caller.
    const message = error instanceof Error ? error.message : String(error);
    reportError("provider", "warn", `OAuth flow load failed for ${providerId}`, error, "oauth_login_failed", { providerId, flow: flowId });
    finish(providerId, { providerId, flow: flowId, phase: "error", message }, attempt);
    return { ok: false, error: message };
  }
  // Cancelled while loading; cancelLogin already broadcast and cleaned up.
  if (controller.signal.aborted) return { ok: false, error: "cancelled" };

  return { ok: true, completion: runLogin(providerId, flowId, oauth, attempt) };
}

async function runLogin(
  providerId: string,
  flowId: OAuthFlowId,
  oauth: Awaited<ReturnType<typeof loadOAuthFlow>>,
  attempt: AttemptState,
): Promise<LoginOutcome> {
  const { controller } = attempt;
  try {
    const credential = await oauth.login(makeInteraction(providerId, flowId, attempt));
    if (controller.signal.aborted) return { ok: false, error: "cancelled" };
    const ok = commitLogin(providerId, flowId, credential);
    if (!ok) {
      finish(providerId, { providerId, flow: flowId, phase: "error", message: "Login succeeded but failed to save credentials, please retry" }, attempt);
      return { ok: false, error: "commit failed" };
    }
    finish(providerId, { providerId, flow: flowId, phase: "success", message: "Login successful" }, attempt);
    return { ok: true };
  } catch (error) {
    const cancelled = controller.signal.aborted || (error instanceof Error && /cancelled/i.test(error.message));
    const message = cancelled ? "Login cancelled" : error instanceof Error ? error.message : String(error);
    if (!cancelled) {
      reportError("provider", "warn", `OAuth login failed for ${providerId}`, error, "oauth_login_failed", { providerId, flow: flowId });
    }
    // Skip duplicate broadcast if cancelled via cancelLogin; otherwise finalize normally.
    if (!cancelled || attempts.get(providerId) === attempt) {
      finish(providerId, { providerId, flow: flowId, phase: cancelled ? "cancelled" : "error", message }, attempt);
    }
    return { ok: false, error: message };
  }
}

/** Check whether a login attempt is currently in progress. */
export function loginInProgress(providerId: string): boolean {
  return attempts.has(providerId);
}

/** Latest event frame for an active attempt (allows frontend panel to restore state after refresh). */
export function currentLoginEvent(providerId: string): ProviderAuthEvent | null {
  return attempts.get(providerId)?.lastEvent ?? null;
}

/** Latest event frames for all active attempts, included in /api/events initial snapshot on SSE reconnect. */
export function activeLoginEvents(): ProviderAuthEvent[] {
  const frames: ProviderAuthEvent[] = [];
  for (const attempt of attempts.values()) {
    if (attempt.lastEvent) frames.push(attempt.lastEvent);
  }
  return frames;
}
