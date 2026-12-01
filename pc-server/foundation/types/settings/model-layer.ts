import type { Provider, Assistant, JsonValue } from "..";

export interface ModelLayerConfig {
  providers: Provider[];
  assistants: Assistant[];
  assistantTags: JsonValue[];
  /** Tombstone for deleted preset items (same as R1-12 search services): skips default backfill on load
   *  so deleted preset providers/assistants do not resurrect on restart. Written by delete endpoint,
   *  cleared on save/re-add; only blocks backfill, never removes explicitly present entries. */
  dismissedProviderIds: string[];
  dismissedAssistantIds: string[];
}
