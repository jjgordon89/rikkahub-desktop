// model-providers/auth/catalog.ts — Bundled model catalog for subscription providers (§2.4).
// Statically imports pi builtin provider catalog so `bun build --compile` bundles it.

import type { Api, Model as PiModel } from "../../../pi/packages/ai/src/types.ts";
import { type BuiltinProvider, getBuiltinModels } from "../../../pi/packages/ai/src/providers/all.ts";
import type { Model, OAuthFlowId } from "../../foundation/types";
import { enrichModel, model } from "../index";
import { OAUTH_FLOWS } from "./flows";

function toHostModel(entry: PiModel<Api>, existingId?: string): Model {
  const base = model(entry.id, entry.name || entry.id);
  return enrichModel({
    ...base,
    // Preserve existing UUID for matching modelId so conversation/assistant refs stay valid.
    id: existingId ?? base.id,
    // Prefer pi catalog's explicit reasoning/input metadata over name-based inference.
    abilities: entry.reasoning ? ["REASONING"] : [],
    inputModalities: entry.input?.includes("image") ? ["TEXT", "IMAGE"] : ["TEXT"],
  });
}

/** Build bundled catalog in host Model shape for a flow, preserving existing ids and filtering
 *  by credential.availableModelIds when present. Returns [] if provider is absent from pi snapshot. */
export function bundledModelsFor(
  flowId: OAuthFlowId,
  existing: readonly Model[] = [],
  credential?: Record<string, unknown> | null,
): Model[] {
  const piProviderId = OAUTH_FLOWS[flowId].piProviderId as BuiltinProvider;
  const whitelist = Array.isArray(credential?.availableModelIds)
    ? (credential.availableModelIds as unknown[]).filter((id): id is string => typeof id === "string")
    : null;
  const existingIdByModelId = new Map(existing.map((m) => [m.modelId, m.id]));
  const seen = new Set<string>();
  const models: Model[] = [];
  for (const entry of getBuiltinModels(piProviderId) as PiModel<Api>[]) {
    if (seen.has(entry.id)) continue;
    if (whitelist && !whitelist.includes(entry.id)) continue;
    seen.add(entry.id);
    models.push(toHostModel(entry, existingIdByModelId.get(entry.id)));
  }
  return models;
}
