// model-providers/auth/credential-store.test.ts — Tests pi CredentialStore invariants on host state:
//   1. Serialized modify per provider; 2. CAS on refresh token; 3. delete strips oauth only; 4. read/list read-only.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createPiCredentialStore } from "./credential-store";
import { setState, state } from "../../persistence/json-store";
import { updateSettings } from "../../app-config";
import { defaultSettings } from "../../app-config/defaults";
import type { Provider } from "../../foundation/types";

function seedProvider(id: string, refresh: string): void {
  const provider: Provider = {
    id,
    type: "openai",
    enabled: true,
    name: id,
    builtIn: false,
    shortDescription: "",
    description: "",
    apiKey: "",
    authMode: "oauth",
    oauth: { flow: "openai-codex", credential: { type: "oauth", access: "a", refresh, expires: Date.now() + 60000 }, signedInAt: 1 },
    baseUrl: "",
    models: [],
    balanceOption: { enabled: false, apiPath: "", resultPath: "" },
  };
  // Use setState directly so normalizeState doesn't backfill preset providers.
  setState({ ...state, settings: { ...state.settings, providers: [...state.settings.providers, provider] } } as any);
}

function currentRefresh(id: string): string | undefined {
  return state.settings.providers.find((p) => p.id === id)?.oauth?.credential?.refresh as string | undefined;
}

describe("pi credential store", () => {
  beforeEach(() => {
    setState({ settings: structuredClone(defaultSettings()) } as any);
    seedProvider("p1", "r0");
  });
  afterEach(() => setState({ ...state, settings: { ...state.settings, providers: [] } } as any));

  test("read returns the stored credential", async () => {
    const store = createPiCredentialStore();
    const cred = await store.read("p1");
    expect(cred?.refresh).toBe("r0");
  });

  test("modify serializes concurrent mutations", async () => {
    const store = createPiCredentialStore();
    const order: string[] = [];
    const [a, b] = await Promise.all([
      store.modify("p1", async (cur) => {
        order.push(`a-enter:${cur?.refresh}`);
        await new Promise((r) => setTimeout(r, 30));
        return { type: "oauth", access: "a1", refresh: "r1", expires: Date.now() + 60000 };
      }),
      store.modify("p1", async (cur) => {
        order.push(`b-enter:${cur?.refresh}`);
        return { type: "oauth", access: "a2", refresh: "r2", expires: Date.now() + 60000 };
      }),
    ]);
    // Serialization: b sees r1 written by a, not r0.
    expect(order).toEqual(["a-enter:r0", "b-enter:r1"]);
    expect(currentRefresh("p1")).toBe("r2");
    expect(a?.refresh).toBe("r1");
    expect(b?.refresh).toBe("r2");
  });

  test("modify CAS: concurrent refresh change discards the write", async () => {
    const store = createPiCredentialStore();
    // External refresh change to rX during mutate -> CAS discards this write.
    const result = await store.modify("p1", async () => {
      updateSettings({
        ...state.settings,
        providers: state.settings.providers.map((p) =>
          p.id === "p1" ? { ...p, oauth: { ...p.oauth!, credential: { type: "oauth", access: "ax", refresh: "rX", expires: 1 } } } : p,
        ),
      });
      return { type: "oauth", access: "a1", refresh: "r1", expires: Date.now() + 60000 };
    });
    // Returns actual current credential (rX), not discarded r1.
    expect(result?.refresh).toBe("rX");
    expect(currentRefresh("p1")).toBe("rX");
  });

  test("delete strips oauth but keeps the subscription shape (authMode=oauth)", async () => {
    const store = createPiCredentialStore();
    await store.delete("p1");
    const provider = state.settings.providers.find((p) => p.id === "p1");
    expect(provider?.oauth).toBeUndefined();
    // Same as logoutProvider: logout does not switch authMode to API key.
    expect(provider?.authMode).toBe("oauth");
    expect(provider?.enabled).toBe(true); // delete leaves enabled untouched
  });

  test("list enumerates oauth providers under their pi provider id (same key space as read/modify)", async () => {
    seedProvider("p2", "r2");
    const store = createPiCredentialStore();
    const list = await store.list();
    // Both seeded rows use openai-codex flow -> reported under pi id.
    expect(list.map((e) => e.providerId)).toEqual(["openai-codex", "openai-codex"]);
    expect(list.every((e) => e.type === "oauth")).toBe(true);
  });

  test("read on missing provider resolves undefined", async () => {
    const store = createPiCredentialStore();
    expect(await store.read("nonexistent")).toBeUndefined();
  });

  test("pi provider id reverse lookup writes refresh back to host row", async () => {
    // Preset subscription providers use host UUIDs while pi keys by builtin id ("openai-codex").
    const HOST_UUID = "98d0557b-0700-41e5-b1d6-ee875a53ae5a";
    // Reset to only this single host row.
    setState({ ...state, settings: { ...state.settings, providers: [] } } as any);
    seedProvider(HOST_UUID, "r-old");
    const store = createPiCredentialStore();
    // Read-modify-write keyed by pi builtin id.
    const next = await store.modify("openai-codex", async (cur) => {
      expect(cur?.refresh).toBe("r-old"); // reverse lookup read old credential
      return { type: "oauth", access: "a-new", refresh: "r-new", expires: 9999999999000 };
    });
    expect(next?.refresh).toBe("r-new");
    // Assert host row credential was actually updated in state.
    expect(currentRefresh(HOST_UUID)).toBe("r-new");
    // Reading again by pi id returns the updated credential.
    expect((await store.read("openai-codex"))?.refresh).toBe("r-new");
  });
});
