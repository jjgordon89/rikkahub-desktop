import type { JsonValue } from "..";

export interface SearchConfig {
  enableWebSearch: boolean;
  searchServices: JsonValue[];
  searchCommonOptions: Record<string, JsonValue>;
  searchServiceSelected: number;
  /** R1-12: tombstones (lowercase) for user-deleted built-in search service types.
   *  Exempt from state-load backfill, round-trips with backups, cleared on manual re-add. */
  dismissedSearchServiceTypes: string[];
}
