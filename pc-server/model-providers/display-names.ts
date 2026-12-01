// model-providers/display-names.ts — Official models.dev display name resolution and persistence.
//
// Pairs with model-name-heuristic.ts: silently persists official models.dev names for unclaimed rows
// (displayName empty or equal to modelId) only when the official name adds real value over typographic variants.
// Lookup follows model-limits.ts endpoint identity, using exact id match only and first-match across host keys.

import type { Model, Provider } from "../foundation/types";
import { updateSettings } from "../app-config";
import { state } from "../persistence/json-store";
import { hostOfProvider } from "../inference-engine/message-builder";
import type { ModelCatalog } from "./model-limits";
import { resolveCatalogKeys } from "./model-limits";
import { isTypographicVariant, isUnclaimedModelDisplayName } from "./model-name-heuristic";

/** Strip noisy "(latest)" suffix from official catalog names while keeping meaningful tags like (preview)/(free). */
const CATALOG_NOISE_SUFFIX = /\s*\((latest)\)\s*$/i;

/** Look up official display name by endpoint identity; returns null if absent or typographically equivalent to modelId. */
export function officialDisplayNameFor(catalog: ModelCatalog | null, host: string, modelId: string): string | null {
  if (!catalog || !modelId) return null;
  for (const key of resolveCatalogKeys(catalog, host)) {
    const name = catalog[key]?.models?.[modelId]?.name;
    if (typeof name !== "string" || !name.trim()) continue;
    const official = name.replace(CATALOG_NOISE_SUFFIX, "").trim();
    if (isTypographicVariant(official, modelId)) continue; // typographic variant: skip
    return official;
  }
  return null;
}

/** Whether a model row is unclaimed (empty or equal to modelId); shared gate with rendering layer. */
export function isUnclaimedDisplayName(model: Model): boolean {
  return isUnclaimedModelDisplayName(model.displayName, model.modelId);
}

/** Batch-backfill official display names for all unclaimed model rows (idempotent, single updateSettings write). */
export function backfillModelDisplayNames(catalog: ModelCatalog | null): void {
  if (!catalog) return;
  let changed = false;
  const nextProviders = state.settings.providers.map((providerItem: Provider) => {
    let providerChanged = false;
    const models = (providerItem.models ?? []).map((modelItem: Model) => {
      if (!isUnclaimedDisplayName(modelItem)) return modelItem;
      const host = hostOfProvider(providerItem);
      const official = officialDisplayNameFor(catalog, host, modelItem.modelId);
      if (!official || official === modelItem.displayName) return modelItem;
      providerChanged = true;
      return { ...modelItem, displayName: official };
    });
    if (!providerChanged) return providerItem;
    changed = true;
    return { ...providerItem, models };
  });
  if (!changed) return;
  updateSettings({ ...state.settings, providers: nextProviders });
}
