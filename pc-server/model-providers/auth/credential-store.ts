// model-providers/auth/credential-store.ts — Host state implementation of pi-ai CredentialStore (§2.4).
// Serializes per-provider read-modify-write refreshes, persists atomically via updateSettings,
// and bridges pi built-in provider IDs to host preset UUIDs via findProvider.

import type { OAuthCredential } from "../../../pi/packages/ai/src/auth/types.ts";
import { updateSettings } from "../../app-config";
import type { Provider } from "../../foundation/types";
import { reportError } from "../../observability/app-errors";
import { state } from "../../persistence/json-store";
import { OAUTH_FLOWS } from "./flows";

export type Credential = OAuthCredential;

export interface CredentialStore {
  read(providerId: string, options?: { signal?: AbortSignal }): Promise<Credential | undefined>;
  list(): Promise<Array<{ providerId: string; type: "oauth" }>>;
  modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: { signal?: AbortSignal },
  ): Promise<Credential | undefined>;
  delete(providerId: string, options?: { signal?: AbortSignal }): Promise<void>;
}

// Per-provider FIFO async lock queue keyed by providerId.
const tails = new Map<string, Promise<void>>();

function enqueue<T>(providerId: string, run: () => Promise<T>): Promise<T> {
  const prev = tails.get(providerId) ?? Promise.resolve();
  const next = prev.then(run, run); // prior failure does not block next
  tails.set(
    providerId,
    next.then(
      () => undefined,
      () => undefined,
    ),
  );
  return next;
}

function findProvider(providerId: string): Provider | undefined {
  // Safe fallback if state is not initialized (e.g. unit tests).
  const providers = state?.settings?.providers;
  if (!providers) return undefined;
  // Direct lookup by host provider id.
  const direct = providers.find((p) => p.id === providerId);
  if (direct) return direct;
  // Reverse lookup: pi built-in provider id -> flow registry -> signed-in row.
  const flowEntry = Object.values(OAUTH_FLOWS).find((f) => f.piProviderId === providerId);
  if (!flowEntry) return undefined;
  return providers.find((p) => p.oauth?.flow === flowEntry.id);
}

function readCredential(providerId: string): Credential | undefined {
  const provider = findProvider(providerId);
  if (!provider?.oauth) return undefined;
  return provider.oauth.credential as unknown as Credential;
}

/** CAS commit: verify refresh fingerprint before persisting so concurrent writes are not clobbered. */
function commitCredential(providerId: string, expectRefresh: string | undefined, next: Credential | undefined): boolean {
  const target = findProvider(providerId);
  if (!target) return false;
  const currentRefresh = target.oauth?.credential?.refresh;
  if (currentRefresh !== expectRefresh) return false;
  const providers = state.settings.providers.map((p): Provider => {
    if (p.id !== target.id) return p;
    if (next === undefined) {
      // Clearing credentials keeps authMode="oauth" (subscription providers are OAuth-only).
      const rest = { ...p };
      delete rest.oauth;
      return rest;
    }
    return {
      ...p,
      authMode: "oauth" as const,
      enabled: true,
      oauth: {
        // flow is already on the row; only replace credentials.
        flow: p.oauth?.flow ?? target.oauth?.flow ?? "openai-codex",
        credential: next as unknown as Record<string, import("../../foundation/types").JsonValue>,
        signedInAt: p.oauth?.signedInAt ?? Date.now(),
      },
    };
  });
  updateSettings({ ...state.settings, providers });
  return true;
}

export function createPiCredentialStore(): CredentialStore {
  return {
    async read(providerId, options) {
      options?.signal?.throwIfAborted();
      return readCredential(providerId);
    },

    async list() {
      // Key by pi built-in provider id to match read/modify.
      return (state?.settings?.providers ?? [])
        .filter((p) => p.oauth != null)
        .map((p) => ({ providerId: OAUTH_FLOWS[p.oauth!.flow]?.piProviderId ?? p.id, type: "oauth" as const }));
    },

    async modify(providerId, fn, options) {
      options?.signal?.throwIfAborted();
      return enqueue(providerId, async () => {
        options?.signal?.throwIfAborted();
        const before = readCredential(providerId);
        const expectRefresh = before?.refresh;
        let next: Credential | undefined;
        try {
          next = await fn(before);
        } catch (error) {
          reportError("provider", "warn", `OAuth credential modify failed for ${providerId}`, error, "oauth_modify_failed", { providerId });
          throw error;
        }
        // Callback returned undefined -> no change; return current.
        if (next === undefined) return readCredential(providerId);
        const ok = commitCredential(providerId, expectRefresh, next);
        if (!ok) {
          // CAS failed due to concurrent write; return current credentials.
          return readCredential(providerId);
        }
        return next;
      });
    },

    async delete(providerId, options) {
      options?.signal?.throwIfAborted();
      return enqueue(providerId, async () => {
        commitCredential(providerId, readCredential(providerId)?.refresh, undefined);
      });
    },
  };
}
