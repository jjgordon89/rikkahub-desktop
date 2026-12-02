import type { JsonValue } from "..";

export interface SearchConfig {
  enableWebSearch: boolean;
  /**
   * PC-only security opt-in: allow custom_js search/scrape scripts to execute.
   * Default false. When enabled, scripts run in an ephemeral subprocess with timeout
   * (not a full OS sandbox — see search/custom-js.ts residual-risk comments).
   */
  enableCustomJsExecution: boolean;
  searchServices: JsonValue[];
  searchCommonOptions: Record<string, JsonValue>;
  searchServiceSelected: number;
  /** R1-12: tombstones (lowercase) for user-deleted built-in search service types.
   *  Exempt from state-load backfill, round-trips with backups, cleared on manual re-add. */
  dismissedSearchServiceTypes: string[];
}
