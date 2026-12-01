// model-providers/auth/shaping.test.ts — Declarative request shaping tests.

import { describe, expect, test } from "bun:test";
import { applyShaping, OAUTH_PROVIDER_SHAPING, shapingFor } from "./shaping";

describe("OAUTH_PROVIDER_SHAPING declarations", () => {
  test("all five flows are registered with autoEnable enabled", () => {
    for (const flowId of ["openai-codex", "kimi-coding", "github-copilot", "xai", "anthropic"]) {
      expect(OAUTH_PROVIDER_SHAPING[flowId]?.autoEnable).toBe(true);
    }
  });

  test("shapingFor falls back to {} for unknown/empty flowId", () => {
    // commitLogin reads shapingFor(flowId).autoEnable ?? true; empty fallback keeps default true.
    expect(shapingFor("does-not-exist").autoEnable ?? true).toBe(true);
  });

  test("Codex declares experimental Responses headers, encrypted reasoning include, and drops max_output_tokens", () => {
    const s = OAUTH_PROVIDER_SHAPING["openai-codex"];
    expect(s.ensureHeaders?.["OpenAI-Beta"]).toBe("responses=experimental");
    expect(s.dropBodyFields).toContain("max_output_tokens");
    expect(s.mergeBody?.include).toContain("reasoning.encrypted_content");
  });

  test("streamingOnly is declared only for Codex", () => {
    expect(OAUTH_PROVIDER_SHAPING["openai-codex"]?.streamingOnly).toBe(true);
    for (const flowId of ["kimi-coding", "github-copilot", "xai", "anthropic"]) {
      expect(OAUTH_PROVIDER_SHAPING[flowId]?.streamingOnly ?? false).toBe(false);
    }
  });

  test("Copilot static identity headers match pi vendor constants", () => {
    // Lock copied values of pi's private COPILOT_HEADERS/COPILOT_API_VERSION; verify when upgrading pi.
    const s = OAUTH_PROVIDER_SHAPING["github-copilot"];
    expect(s.ensureHeaders).toEqual({
      "User-Agent": "GitHubCopilotChat/0.35.0",
      "Editor-Version": "vscode/1.107.0",
      "Editor-Plugin-Version": "copilot-chat/0.35.0",
      "Copilot-Integration-Id": "vscode-chat",
      "X-GitHub-Api-Version": "2026-06-01",
    });
  });

  test("Copilot dynamic headers match pi buildCopilotDynamicHeaders", () => {
    const { buildCopilotDynamicHeaders } = require("../../../pi/packages/ai/src/api/github-copilot-headers.ts");
    const cases: Array<{ role: string; hasImages: boolean }> = [
      { role: "user", hasImages: false },
      { role: "assistant", hasImages: false },
      { role: "user", hasImages: true },
      { role: "assistant", hasImages: true },
    ];
    for (const { role, hasImages } of cases) {
      const piHeaders = buildCopilotDynamicHeaders({
        messages: [{ role, content: hasImages ? [{ type: "image" }] : "hi" }] as never,
        hasImages,
      });
      const ours: Record<string, string> = {};
      applyShaping("github-copilot", ours, {}, null, { lastMessageRole: role, hasImages });
      // Compare the three dynamic headers field-by-field against pi's helper.
      expect(ours["X-Initiator"]).toBe(piHeaders["X-Initiator"]);
      expect(ours["Openai-Intent"]).toBe(piHeaders["Openai-Intent"]);
      expect(ours["Copilot-Vision-Request"]).toBe(piHeaders["Copilot-Vision-Request"]);
      expect("Copilot-Vision-Request" in piHeaders).toBe(hasImages);
    }
  });
});

describe("applyShaping interpreter", () => {
  test("ensureHeaders uses ??= semantics without overwriting explicit values", () => {
    const headers: Record<string, string> = { originator: "custom-app" };
    applyShaping("openai-codex", headers, {});
    expect(headers["OpenAI-Beta"]).toBe("responses=experimental"); // filled when unset
    expect(headers["originator"]).toBe("custom-app"); // preserved when set
  });

  test("credentialHeaders derives chatgpt-account-id for Codex without overwriting explicit header", () => {
    const headers: Record<string, string> = {};
    applyShaping("openai-codex", headers, {}, { type: "oauth", access: "a", refresh: "r", expires: 1, accountId: "acct_42" });
    expect(headers["chatgpt-account-id"]).toBe("acct_42");
    // Omit header if credential has no accountId
    const bare: Record<string, string> = {};
    applyShaping("openai-codex", bare, {}, { type: "oauth", access: "a", refresh: "r", expires: 1 });
    expect("chatgpt-account-id" in bare).toBe(false);
    // Preserve explicit user header
    const custom: Record<string, string> = { "chatgpt-account-id": "mine" };
    applyShaping("openai-codex", custom, {}, { accountId: "acct_42" });
    expect(custom["chatgpt-account-id"]).toBe("mine");
  });

  test("dropBodyFields removes disallowed body fields", () => {
    const body: Record<string, unknown> = { max_output_tokens: 4096, model: "gpt-5" };
    applyShaping("openai-codex", {}, body);
    expect("max_output_tokens" in body).toBe(false);
    expect(body.model).toBe("gpt-5"); // other fields untouched
  });

  test("mergeBody deduplicates and merges array fields like include", () => {
    const body: Record<string, unknown> = { include: ["reasoning.encrypted_content", "other"] };
    applyShaping("openai-codex", {}, body);
    // Deduplicate while preserving existing entries
    expect(body.include).toEqual(["reasoning.encrypted_content", "other"]);
  });

  test("mergeBody fills missing fields via ??= without overwriting existing values", () => {
    const body: Record<string, unknown> = { include: undefined };
    applyShaping("openai-codex", {}, body);
    // Fill default when include is undefined
    expect(body.include).toEqual(["reasoning.encrypted_content"]);
  });

  test("unknown flow leaves headers and body untouched", () => {
    const headers: Record<string, string> = { Authorization: "Bearer x" };
    const body: Record<string, unknown> = { model: "m", max_output_tokens: 100 };
    applyShaping("nonexistent-flow", headers, body);
    expect(headers).toEqual({ Authorization: "Bearer x" });
    expect(body).toEqual({ model: "m", max_output_tokens: 100 });
    expect(shapingFor("nonexistent-flow")).toEqual({});
  });

  test("kimi-coding only sets autoEnable without mutating headers or body", () => {
    const headers: Record<string, string> = {};
    const body: Record<string, unknown> = { model: "kimi" };
    applyShaping("kimi-coding", headers, body);
    expect(headers).toEqual({}); // no headers injected
    expect(body).toEqual({ model: "kimi" }); // body untouched
  });

  test("Copilot dynamic headers default to user-initiated without images and respect explicit headers", () => {
    const aux: Record<string, string> = {};
    applyShaping("github-copilot", aux, {}, null);
    expect(aux["X-Initiator"]).toBe("user");
    expect(aux["Openai-Intent"]).toBe("conversation-edits");
    expect("Copilot-Vision-Request" in aux).toBe(false);
    // Explicit user headers take precedence.
    const custom: Record<string, string> = { "Openai-Intent": "custom-intent" };
    applyShaping("github-copilot", custom, {}, null, { lastMessageRole: "user" });
    expect(custom["Openai-Intent"]).toBe("custom-intent");
  });
});
