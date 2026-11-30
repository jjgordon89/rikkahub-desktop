// Single source of truth for model display names (getModelDisplayName):
// Uses claimed displayName (official/upstream/user-edited); if unclaimed (empty or equal to modelId),
// applies heuristic formatting; falls back to raw id if both are empty.
// Shares the same "unclaimed" definition as display-names.ts. Always use this instead of `model.displayName || model.modelId`.
import { isUnclaimedModelDisplayName, prettifyModelId } from "@server/model-providers/model-name-heuristic";

export function getDisplayName(value: string | null | undefined, fallback: string): string {
  const normalized = value?.trim() ?? "";
  return normalized.length > 0 ? normalized : fallback;
}

export function getAssistantDisplayName(name: string | null | undefined): string {
  return getDisplayName(name, "Default Assistant");
}

export function getModelDisplayName(
  displayName: string | null | undefined,
  modelId: string | null | undefined,
): string {
  if (!isUnclaimedModelDisplayName(displayName, modelId)) {
    return displayName!.trim();
  }

  const id = modelId?.trim() ?? "";
  if (id.length > 0) return prettifyModelId(id);

  return "Unnamed Model";
}
