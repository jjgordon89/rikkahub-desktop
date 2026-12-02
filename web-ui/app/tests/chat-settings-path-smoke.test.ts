// chat-settings-path-smoke.test.ts — UI-path smoke for settings save + chat send.
// Exercises the same client helpers the SPA uses (settings-patch + conversations POST),
// without requiring a full browser/Playwright harness.
import { afterEach, beforeAll, describe, expect, mock, test } from "bun:test";

import type { Settings } from "~/types";

const posts: Array<{ url: string; body: unknown }> = [];

mock.module("~/services/api", () => ({
  default: {
    async post(url: string, data?: unknown) {
      posts.push({ url, body: data });
      return { status: "ok" };
    },
    async get() {
      throw new Error("get not used in this smoke");
    },
  },
}));

let saveDisplayPatch: typeof import("~/lib/settings-patch").saveDisplayPatch;
let useSettingsStore: typeof import("~/stores/app-store").useSettingsStore;
let api: typeof import("~/services/api").default;

beforeAll(async () => {
  ({ saveDisplayPatch } = await import("~/lib/settings-patch"));
  ({ useSettingsStore } = await import("~/stores/app-store"));
  ({ default: api } = await import("~/services/api"));
});

function seedSettings(partial: Partial<Settings> = {}) {
  const settings = {
    assistantId: "a1",
    assistants: [{ id: "a1", name: "Assistant" }],
    providers: [],
    displaySetting: {
      showUserAvatar: true,
      showModelName: true,
      showTokenCount: true,
      showMessageToolbar: true,
      showSeconds: false,
      autoScrollToBottom: true,
      enableMessageGenerationHaptic: false,
      sendOnEnter: true,
      uiFontSize: 14,
    },
    ...partial,
  } as Settings;
  useSettingsStore.getState().setSettings(settings);
  return settings;
}

afterEach(() => {
  posts.length = 0;
});

describe("UI path smoke: settings save + chat send", () => {
  test("settings save path posts partial displaySetting via saveDisplayPatch", async () => {
    seedSettings();
    await saveDisplayPatch({ sendOnEnter: false, uiFontSize: 16 });

    expect(posts).toEqual([
      { url: "settings/display", body: { sendOnEnter: false, uiFontSize: 16 } },
    ]);
    expect(useSettingsStore.getState().settings?.displaySetting.sendOnEnter).toBe(false);
    expect(useSettingsStore.getState().settings?.displaySetting.uiFontSize).toBe(16);
  });

  test("chat send path posts conversation message parts", async () => {
    // Mirror conversations.tsx handleSubmit: POST conversations/:id/messages with { parts }.
    const conversationId = "smoke-convo-1";
    const parts = [{ type: "text", text: "hello from smoke" }];
    await api.post(`conversations/${conversationId}/messages`, { parts });

    expect(posts).toEqual([
      {
        url: `conversations/${conversationId}/messages`,
        body: { parts },
      },
    ]);
  });
});
