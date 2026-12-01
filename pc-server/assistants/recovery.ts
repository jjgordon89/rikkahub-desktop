// assistants/recovery.ts — Recover missing assistants from conversation records (data recovery, matching APP b9c0d3b7)
//
// Scenario: deleting an assistant does not delete its conversations (conservative existing semantics),
// while list/pagination/search filter by current assistant — conversations referencing deleted assistants become unreachable.
// This module provides scanning (referenced assistant IDs missing from settings) and recovery (creating placeholder
// assistants so conversations become visible again). Recovered assistants only restore access; persona/model cannot be rebuilt.

import { getConversationsDb } from "../conversations";
import { countConversationsByAssistant } from "../conversations/read-queries";
import { state } from "../persistence/json-store";
import { updateSettings } from "../app-config";
import type { Assistant } from "../foundation/types";
import { defaultAssistant } from "./index";

export interface MissingAssistant {
  assistantId: string;
  conversationCount: number;
}

/** Scan: assistant IDs referenced by conversations but missing from settings (sorted by conversation count
 *  descending). Returns empty when the live DB is unavailable (existing fallback semantics). */
export function scanMissingAssistants(): MissingAssistant[] {
  const db = getConversationsDb();
  if (!db) return [];
  const existing = new Set(state.settings.assistants.map((assistant) => assistant.id));
  return countConversationsByAssistant(db)
    .filter((row) => !existing.has(row.assistantId))
    .map((row) => ({ assistantId: row.assistantId, conversationCount: row.count }));
}

/** Recover: create placeholder assistants for all missing IDs (numbered by conversation count descending).
 *  Recomputes the missing set on recovery (guards against concurrent edits); returns 0 idempotently if none.
 *  Placeholder assistants follow defaultAssistant shape with no extra fields and can be edited normally;
 *  saved via updateSettings so persistence, SSE broadcast, and cache invalidation match normal saves. */
export function recoverMissingAssistants(): number {
  const missing = scanMissingAssistants();
  if (missing.length === 0) return 0;
  const recovered: Assistant[] = missing.map((item, index) => ({
    ...defaultAssistant(),
    id: item.assistantId,
    name: `Recovered Assistant ${index + 1}`,
  }));
  updateSettings({ ...state.settings, assistants: [...state.settings.assistants, ...recovered] });
  return recovered.length;
}
