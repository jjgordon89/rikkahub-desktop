// Claude prompt caching contract tests (ported from Android ClaudeProviderPromptCacheTest).
import { describe, expect, test } from "bun:test";

import {
  claudeCacheControlEphemeral,
  claudeMessagesFromApiMessages,
  claudeSystemContent,
  claudeToolsFromOpenAiTools,
} from "./message-builder";
import type { ApiMessage, Provider } from "../foundation/types";

const cachingOff = { type: "claude", promptCaching: false } as unknown as Provider;
const cachingOn = { type: "claude", promptCaching: true } as unknown as Provider;
const cachingOn1h = { type: "claude", promptCaching: true, promptCacheTtl: "1h" } as unknown as Provider;

const tools = [
  { function: { name: "alpha", description: "a", parameters: { type: "object", properties: {} } } },
  { function: { name: "beta", description: "b", parameters: { type: "object", properties: {} } } },
];

function userMsg(text: string): ApiMessage {
  return { role: "user", content: text };
}

function assistantMsg(text: string): ApiMessage {
  return { role: "assistant", content: text };
}

function toolMsg(id: string): ApiMessage {
  return { role: "tool", tool_call_id: id, content: "result" };
}

function cacheMarks(blocks: any[]): any[] {
  return blocks.map((block) => block.cache_control ?? null);
}

describe("claudeCacheControlEphemeral", () => {
  test("omits ttl for default 5m and sends explicit ttl for 1h", () => {
    expect(claudeCacheControlEphemeral(cachingOn)).toEqual({ type: "ephemeral" });
    expect(claudeCacheControlEphemeral(cachingOn1h)).toEqual({ type: "ephemeral", ttl: "1h" });
  });
});

describe("promptCaching=false", () => {
  test("emits no cache_control when disabled", () => {
    const system = claudeSystemContent("sys", cachingOff) as any[];
    expect(cacheMarks(system)).toEqual([null]);
    const toolList = claudeToolsFromOpenAiTools(tools, cachingOff) as any[];
    expect(cacheMarks(toolList)).toEqual([null, null]);
    const messages = claudeMessagesFromApiMessages(
      [userMsg("q1"), assistantMsg("a1"), userMsg("q2")],
      cachingOff,
    );
    for (const message of messages) {
      expect(cacheMarks(message.content)).toEqual(message.content.map(() => null));
    }
  });
});

describe("promptCaching=true", () => {
  test("marks last system block and last tool with ephemeral (no ttl by default)", () => {
    const system = claudeSystemContent("sys", cachingOn) as any[];
    expect(system[system.length - 1].cache_control).toEqual({ type: "ephemeral" });
    const toolList = claudeToolsFromOpenAiTools(tools, cachingOn) as any[];
    expect(cacheMarks(toolList)).toEqual([null, { type: "ephemeral" }]);
  });

  test("returns undefined for empty system prompt without affecting tools breakpoint", () => {
    expect(claudeSystemContent("", cachingOn)).toBeUndefined();
    expect(claudeSystemContent("   ", cachingOn)).toBeUndefined();
    const toolList = claudeToolsFromOpenAiTools(tools, cachingOn) as any[];
    expect(toolList[toolList.length - 1].cache_control).toEqual({ type: "ephemeral" });
  });

  test("includes ttl on all three breakpoints when TTL is 1h", () => {
    const system = claudeSystemContent("sys", cachingOn1h) as any[];
    expect(system[system.length - 1].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    const toolList = claudeToolsFromOpenAiTools(tools, cachingOn1h) as any[];
    expect(toolList[toolList.length - 1].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    const messages = claudeMessagesFromApiMessages(
      [userMsg("q1"), assistantMsg("a1"), userMsg("q2")],
      cachingOn1h,
    );
    const first = messages[0];
    expect(first.content[first.content.length - 1].cache_control).toEqual({
      type: "ephemeral",
      ttl: "1h",
    });
  });

  test("places breakpoint on second-to-last real user message", () => {
    const messages = claudeMessagesFromApiMessages(
      [userMsg("q1"), assistantMsg("a1"), userMsg("q2"), assistantMsg("a2"), userMsg("q3")],
      cachingOn,
    );
    const userIndices = messages
      .map((m, i) => (m.role === "user" ? i : -1))
      .filter((i) => i >= 0);
    expect(userIndices.length).toBe(3);
    const target = messages[userIndices[1]];
    expect(target.content[target.content.length - 1].cache_control).toEqual({ type: "ephemeral" });
    for (const idx of [userIndices[0], userIndices[2]]) {
      expect(cacheMarks(messages[idx].content)).toEqual(messages[idx].content.map(() => null));
    }
  });

  test("places no message breakpoint when only one real user message exists", () => {
    const messages = claudeMessagesFromApiMessages([userMsg("q1")], cachingOn);
    expect(cacheMarks(messages[0].content)).toEqual([null]);
  });

  test("excludes tool_result messages from real user message count", () => {
    // q1 -> assistant(tool_use) -> tool_result -> q2: real users are q1/q2, breakpoint goes on q1
    const messages = claudeMessagesFromApiMessages(
      [userMsg("q1"), assistantMsg("a1"), toolMsg("call_1"), userMsg("q2")],
      cachingOn,
    );
    const toolResultMsg = messages.find(
      (m) => m.role === "user" && m.content.some((b: any) => b.type === "tool_result"),
    )!;
    expect(cacheMarks(toolResultMsg.content)).toEqual(toolResultMsg.content.map(() => null));
    const q1 = messages[0];
    expect(q1.content[q1.content.length - 1].cache_control).toEqual({ type: "ephemeral" });
  });
});
