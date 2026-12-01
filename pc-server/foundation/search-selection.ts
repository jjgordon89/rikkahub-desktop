// Compute next selected search service index after deleting an item.
// Shared by frontend (via @server) and backend (zero Bun/Node deps) so optimistic UI matches persisted state.
// Rules: keep tracking current item if still present; if deleted, pick next (or previous if last); empty -> 0.
export function searchSelectionAfterDelete(
  services: ReadonlyArray<{ id?: unknown }>,
  selected: number,
  removedId: string,
): number {
  const removedIndex = services.findIndex((item) => String(item.id) === removedId);
  const remaining = services.length - (removedIndex >= 0 ? 1 : 0);
  if (remaining <= 0) return 0;
  const current = Math.min(Math.max(0, selected), services.length - 1);
  if (removedIndex < 0) return Math.min(current, remaining - 1);
  if (removedIndex < current) return current - 1;
  return Math.min(current, remaining - 1);
}
