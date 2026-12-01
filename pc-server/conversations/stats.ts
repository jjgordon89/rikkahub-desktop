// conversations/stats.ts — Usage statistics aggregation (daily messages, tokens, model breakdown)

import type { DailyStat } from "../foundation/types";
import { dateKey, textFromParts } from "../foundation/utils";
import { state } from "../persistence/json-store";
import { flushConvDirtyNow, getConversationsDb, loadConversationNodesFromDb } from "./index";
import { listAllConversationMetas } from "./read-queries";

// 2-4: Yield every 50 conversations during async aggregation so large DBs do not block streams.
export async function computeStats() {
  const daily = new Map<string, DailyStat>();
  let userMessages = 0;
  let assistantMessages = 0;
  let characters = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  // Exclude locally estimated usage from cache-hit denominator so it does not dilute hit rate.
  let reportedInputTokens = 0;
  const models = new Map<string, { id: string; name: string; providerName: string; count: number }>();
  const requestGroups = new Map<string, { ok: number; failed: number }>();
  const providers = new Map<string, { ok: number; failed: number }>();
  const modelLookup = new Map<string, { name: string; providerName: string }>();
  for (const provider of state.settings.providers) {
    for (const modelItem of provider.models ?? []) {
      modelLookup.set(modelItem.id, {
        name: modelItem.displayName || modelItem.modelId,
        providerName: provider.name,
      });
    }
  }

  // Flush dirty nodes then stream-read from live DB per conversation without retaining in memory.
  flushConvDirtyNow();
  const statsDb = getConversationsDb();
  const statsMetas = statsDb ? listAllConversationMetas(statsDb) : [];
  let processed = 0;
  for (const conversation of statsMetas) {
    if (++processed % 50 === 0) await Bun.sleep(0);
    const conversationDate = dateKey(conversation.createAt);
    const row = daily.get(conversationDate) ?? { date: conversationDate, messages: 0, conversations: 0, characters: 0 };
    row.conversations += 1;
    daily.set(conversationDate, row);

    const nodes = statsDb ? loadConversationNodesFromDb(statsDb, conversation.id) : [];
    for (const node of nodes) {
      for (const msg of node.messages) {
        const msgDate = dateKey(msg.createdAt);
        const item = daily.get(msgDate) ?? { date: msgDate, messages: 0, conversations: 0, characters: 0 };
        const text = textFromParts(msg.parts);
        item.messages += 1;
        item.characters += text.length;
        daily.set(msgDate, item);
        characters += text.length;
        if (msg.role === "USER") userMessages += 1;
        if (msg.role === "ASSISTANT") assistantMessages += 1;
        if (msg.usage && typeof msg.usage === "object" && !Array.isArray(msg.usage)) {
          inputTokens += Number(msg.usage.promptTokens ?? msg.usage.inputTokens ?? 0);
          outputTokens += Number(msg.usage.completionTokens ?? msg.usage.outputTokens ?? 0);
          cachedTokens += Number(msg.usage.cachedTokens ?? 0);
          if (msg.usage.estimated !== true) {
            reportedInputTokens += Number(msg.usage.promptTokens ?? msg.usage.inputTokens ?? 0);
          }
        }
        if (msg.modelId) {
          const info = modelLookup.get(msg.modelId) ?? { name: msg.modelId, providerName: "" };
          const row = models.get(msg.modelId) ?? { id: msg.modelId, name: info.name, providerName: info.providerName, count: 0 };
          row.count += 1;
          models.set(msg.modelId, row);
        }
      }
    }
  }

  // Request counts come from persisted state.stats accumulator.
  for (const [name, value] of Object.entries(state.stats.byProvider)) providers.set(name, { ...value });
  for (const [name, value] of Object.entries(state.stats.byGroup)) requestGroups.set(name, { ...value });

  return {
    totals: {
      conversations: statsMetas.length,
      messages: userMessages + assistantMessages,
      userMessages,
      assistantMessages,
      characters,
      inputTokens,
      outputTokens,
      cachedTokens,
      reportedInputTokens,
      launchCount: state.launchCount,
      requests: state.stats.totalRequests,
      failedRequests: state.stats.failedRequests,
    },
    daily: [...daily.values()].sort((a, b) => a.date.localeCompare(b.date)),
    models: [...models.values()].sort((a, b) => b.count - a.count),
    requestGroups: [...requestGroups.entries()].map(([name, value]) => ({ name, ...value })).sort((a, b) => (b.ok + b.failed) - (a.ok + a.failed)),
    providers: [...providers.entries()].map(([name, value]) => ({ name, ...value })).sort((a, b) => (b.ok + b.failed) - (a.ok + a.failed)),
  };
}
