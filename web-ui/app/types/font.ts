// Font catalog entry. Keep in sync with FontEntry in pc-server/server.ts.
export interface FontWeightFile {
  fileName: string;
  weight: number; // CSS font-weight:100-900
  style: "normal" | "italic";
  format?: string;
}
export interface FontEntry {
  /** Unique catalog id: `builtin:<family>` / `custom:<file>` / `system:<name>` */
  id: string;
  /** Display name in dropdown */
  label: string;
  /** @font-face font-family name (builtin/custom) or system family name. Must match first item in family chain. */
  cssName: string;
  /** Full CSS font-family value including fallback chain (injected into CSS variable). */
  family: string;
  source: "builtin" | "custom" | "system";
  /** Font files for this family (multiple weights possible). Empty for system fonts. */
  weights: FontWeightFile[];
}

export interface FontCatalog {
  builtin: FontEntry[];
  custom: FontEntry[];
  system: FontEntry[];
}
