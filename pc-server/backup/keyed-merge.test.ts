// Regression tests for mergeKeyedCollectionById: when PC has a default keyless provider sharing
// an Android fixed UUID and APP has a configured apiKey, adopt the APP entry.
import { describe, expect, test } from "bun:test";

import { mergeKeyedCollectionById } from "./import";

const OPENAI_ID = "1eeea727-9ee5-4cae-93e6-6fb01a4d051e"; // Shared default provider UUID

describe("mergeKeyedCollectionById (layer 3 merge)", () => {
  test("fresh install: adopts APP entry when PC default has no key and APP has key", () => {
    const pc = [{ id: OPENAI_ID, name: "OpenAI", apiKey: "", enabled: false, models: [] as string[] }];
    const app = [{ id: OPENAI_ID, name: "OpenAI", apiKey: "sk-real", enabled: true, models: ["gpt-4o"] }];
    const merged = mergeKeyedCollectionById(pc, app);
    expect(merged).toHaveLength(1);
    expect(merged[0].apiKey).toBe("sk-real");
    expect(merged[0].enabled).toBe(true);
    expect(merged[0].models).toEqual(["gpt-4o"]);
  });

  test("keeps PC entry when PC already has a key", () => {
    const pc = [{ id: OPENAI_ID, apiKey: "sk-pc", baseUrl: "https://pc-proxy.example/v1" }];
    const app = [{ id: OPENAI_ID, apiKey: "sk-app", baseUrl: "https://api.openai.com/v1" }];
    const merged = mergeKeyedCollectionById(pc, app);
    expect(merged).toHaveLength(1);
    expect(merged[0].apiKey).toBe("sk-pc");
    expect(merged[0].baseUrl).toBe("https://pc-proxy.example/v1");
  });

  test("keeps PC entry when neither side has a key", () => {
    const pc = [{ id: "sys-tts", apiKey: "", voice: "pc-voice" }];
    const app = [{ id: "sys-tts", apiKey: "", voice: "android-voice" }];
    const merged = mergeKeyedCollectionById(pc, app);
    expect(merged[0].voice).toBe("pc-voice");
  });

  test("appends APP-only entries while preserving PC order", () => {
    const pc = [
      { id: "a", apiKey: "ka" },
      { id: "b", apiKey: "" },
    ];
    const app = [
      { id: "c", apiKey: "kc" },
      { id: "b", apiKey: "kb" },
    ];
    const merged = mergeKeyedCollectionById(pc, app);
    expect(merged.map((p) => p.id)).toEqual(["a", "b", "c"]);
    expect(merged[1].apiKey).toBe("kb"); // b: PC keyless, APP has key -> adopt APP
  });

  test("treats whitespace-only key as unconfigured", () => {
    const pc = [{ id: "x", apiKey: "   " }];
    const app = [{ id: "x", apiKey: "sk" }];
    expect(mergeKeyedCollectionById(pc, app)[0].apiKey).toBe("sk");
  });

  test("handles APP entry missing apiKey field safely and keeps PC", () => {
    const pc = [{ id: "x", apiKey: "sk-pc" }];
    const app = [{ id: "x" } as { id: string; apiKey?: string }];
    expect(mergeKeyedCollectionById(pc, app)[0].apiKey).toBe("sk-pc");
  });
});
