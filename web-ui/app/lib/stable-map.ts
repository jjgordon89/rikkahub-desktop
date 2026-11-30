import * as React from "react";

/** Check whether two Maps have identical keys and strictly equal (`===`) values. */
export function mapsShallowEqual<V>(a: Map<string, V>, b: Map<string, V>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [key, value] of a) {
    if (!b.has(key) || b.get(key) !== value) return false;
  }
  return true;
}

/**
 * Reuse the previous Map reference when entries are equal (value-equality escape hatch for useMemo).
 *
 * Prevents citation Map identity churn during text streaming from invalidating Markdown's
 * components.code memo and remounting code blocks on every frame.
 */
export function useStableMap<V>(next: Map<string, V>): Map<string, V> {
  const ref = React.useRef(next);
  const stable = mapsShallowEqual(ref.current, next) ? ref.current : next;
  ref.current = stable;
  return stable;
}
