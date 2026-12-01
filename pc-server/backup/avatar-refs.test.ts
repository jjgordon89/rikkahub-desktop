// issue4 regression: bidirectional cross-platform avatar ref rewriting (fix for "missing avatar" on WebDAV restore, Topic 3 H-1).
// End-to-end (createSettingsBackupZipToPath / applyAndroidZipBackupFromPath) was manually verified with isolated data dirs;
// touches global state and disk so excluded from unit tests. Here we lock the pure function layer:
//   PC->APP: FQN-ize avatar.type + rewrite /api/files/<id>/content to Android upload URI
//   APP->PC: shorten FQN + rewrite file:///.../upload/<name> to /api/files/<id>/content
import { describe, expect, test } from "bun:test";

import { rewriteAndroidFileUrlsDeep } from "./file-refs";
import {
  ANDROID_AVATAR_TYPE_TO_PC,
  PC_AVATAR_TYPE_TO_ANDROID,
  rewriteAvatarsInSettings,
  rewritePcUrlsToAndroidUpload,
} from "./export";

const IMAGE_FQN = "me.rerere.rikkahub.data.model.Avatar.Image";

describe("PC->APP: export-side avatar rewriting", () => {
  test("assistant and user avatars: FQN-izes type and rewrites url to Android upload URI", () => {
    const settings = {
      assistants: [{ id: "a1", avatar: { type: "url", url: "/api/files/7/content" } }],
      displaySetting: { userAvatar: { type: "url", url: "/api/files/7/content" } },
    };
    const typed = rewriteAvatarsInSettings(settings, PC_AVATAR_TYPE_TO_ANDROID);
    const rewritten = JSON.parse(
      rewritePcUrlsToAndroidUpload(JSON.stringify(typed), new Map([[7, "avatar.png"]])),
    );
    const expected = {
      type: IMAGE_FQN,
      url: "file:///data/user/0/me.rerere.rikkahub/files/upload/avatar.png",
    };
    expect(rewritten.assistants[0].avatar).toEqual(expected);
    expect(rewritten.displaySetting.userAvatar).toEqual(expected);
  });

  test("keeps ids not found in backupNameById unchanged (missing attachment does not emit dangling file:// ref)", () => {
    const out = rewritePcUrlsToAndroidUpload(
      JSON.stringify({ url: "/api/files/99/content" }),
      new Map([[7, "avatar.png"]]),
    );
    expect(JSON.parse(out).url).toBe("/api/files/99/content");
  });
});

describe("APP->PC: import-side avatar rewriting", () => {
  test("shortens FQN and rewrites file:// upload URI to /api/files/<id>/content", () => {
    const settings = {
      assistants: [{
        id: "a1",
        avatar: { type: IMAGE_FQN, url: "file:///data/user/0/me.rerere.rikkahub/files/upload/abc-123.png" },
      }],
      displaySetting: {
        userAvatar: { type: IMAGE_FQN, url: "file:///data/user/0/me.rerere.rikkahub/files/upload/abc-123.png" },
      },
    };
    const typed = rewriteAvatarsInSettings(settings, ANDROID_AVATAR_TYPE_TO_PC, "to-pc");
    const rewritten = rewriteAndroidFileUrlsDeep(
      typed,
      new Map([["abc-123.png", 3]]),
      { fileSchemeOnly: true },
    ) as typeof settings;
    const expected = { type: "url", url: "/api/files/3/content" };
    expect(rewritten.assistants[0].avatar).toEqual(expected);
    expect(rewritten.displaySetting.userAvatar).toEqual(expected);
  });

  test("fileSchemeOnly: does not mistakenly rewrite upload/<name> in plain text", () => {
    const out = rewriteAndroidFileUrlsDeep(
      { systemPrompt: "see upload/abc-123.png for details" },
      new Map([["abc-123.png", 3]]),
      { fileSchemeOnly: true },
    ) as { systemPrompt: string };
    expect(out.systemPrompt).toBe("see upload/abc-123.png for details");
  });

  test("also matches /data/data prefix (direct filesDir path on some ROMs)", () => {
    const out = rewriteAndroidFileUrlsDeep(
      { url: "file:///data/data/me.rerere.rikkahub/files/upload/abc-123.png" },
      new Map([["abc-123.png", 3]]),
      { fileSchemeOnly: true },
    ) as { url: string };
    expect(out.url).toBe("/api/files/3/content");
  });
});

describe("PC->APP: strips subscription provider OAuth credentials (spec §3 decision #4)", () => {
  test("to-android strips authMode/oauth while keeping provider row; refresh token excluded from mobile zip", () => {
    const settings = {
      providers: [
        {
          id: "p-codex",
          name: "ChatGPT",
          authMode: "oauth",
          oauth: {
            flow: "openai-codex",
            signedInAt: 1,
            credential: { type: "oauth", access: "acc", refresh: "ref-secret", expires: 9999999999000 },
          },
        },
        { id: "p-plain", name: "OpenAI", apiKey: "sk-x" }, // No oauth -> unchanged
      ],
      chatModelId: "p-codex", // Reference remains resolvable (row kept)
    };
    const out = rewriteAvatarsInSettings(settings, PC_AVATAR_TYPE_TO_ANDROID, "to-android");
    const codex = out.providers.find((p: any) => p.id === "p-codex");
    // Both authMode and oauth are stripped (APP treats as missing key); row and other fields preserved
    expect(codex.authMode).toBeUndefined();
    expect(codex.oauth).toBeUndefined();
    expect(codex.name).toBe("ChatGPT");
    const text = JSON.stringify(out);
    expect(text).not.toContain("ref-secret");
    // Reference not dangling
    expect(out.chatModelId).toBe("p-codex");
    // Provider row without oauth unchanged
    expect(out.providers.find((p: any) => p.id === "p-plain")).toEqual({ id: "p-plain", name: "OpenAI", apiKey: "sk-x" });
  });

  test("to-pc does not strip (PC->PC cross-machine restore keeps credentials like apiKey)", () => {
    const settings = {
      providers: [
        {
          id: "p-codex",
          authMode: "oauth",
          oauth: { flow: "openai-codex", signedInAt: 1, credential: { type: "oauth", access: "acc", refresh: "ref-secret", expires: 1 } },
        },
      ],
    };
    const out = rewriteAvatarsInSettings(settings, ANDROID_AVATAR_TYPE_TO_PC, "to-pc");
    expect(out.providers[0].oauth.credential.refresh).toBe("ref-secret");
  });
});
