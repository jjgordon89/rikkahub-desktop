// tools/schema-inline.ts — Inline $ref expansion for MCP tool inputSchemas (single sanitization layer)
//
// Why: open-source MCP tool schemas increasingly use $defs/$ref. While OpenAI/Claude accept
// full schemas ($defs+$ref), Google's native API (functionDeclarations.parameters, an OpenAPI
// subset) rejects $ref with 400 (Android #1974). Expanding at the single source (openAiMcpTools)
// means all chat providers, pi engine (general-tools/workspace-tools), and future engines inherit it.
//
//
//
// Expansion rules (mirroring Android McpToolSchema.kt cf79246b):
//   - Only traverse sub-schema keywords; literal data like enum/const/default/examples
//     are kept verbatim even if they contain "$ref" (not schemas).
//   - Sibling keywords alongside $ref (description/default, etc.) override referenced keys.
//   - Circular references break at self-reference, keeping only the referenced type.
//   - Unresolvable refs (external URLs / missing pointers) drop $ref and degrade to unconstrained
//     (dangling refs always 400; a looser schema only drops a constraint).
//   - Drop $defs after expansion (no longer referenced).

import type { JsonValue } from "../foundation/types";

/** Keywords whose values are sub-schemas (or arrays thereof) — traversed recursively. */
const SCHEMA_KEYWORDS = new Set([
  "items",
  "prefixItems",
  "additionalItems",
  "unevaluatedItems",
  "contains",
  "additionalProperties",
  "unevaluatedProperties",
  "propertyNames",
  "allOf",
  "anyOf",
  "oneOf",
  "not",
  "if",
  "then",
  "else",
  "contentSchema",
]);

/** Keywords whose values are name -> sub-schema maps. */
const SCHEMA_MAP_KEYWORDS = new Set([
  "properties",
  "patternProperties",
  "dependentSchemas",
  "$defs",
  "definitions",
]);

/** Returns true if inputSchema has no in-document refs, allowing callers to skip cloning (fast path). */
function hasLocalRef(node: JsonValue): boolean {
  if (Array.isArray(node)) return node.some(hasLocalRef);
  if (node !== null && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      if (key === "$ref" && typeof value === "string" && value.startsWith("#")) return true;
      if (value !== undefined && hasLocalRef(value)) return true;
    }
  }
  return false;
}

/** Resolve an in-document JSON Pointer ref (e.g. #/$defs/Foo); returns null if missing or external. */
function resolvePointer(root: JsonValue, ref: string): JsonValue | null {
  if (!ref.startsWith("#")) return null;
  const tokens = ref.slice(1).split("/").filter(Boolean)
    .map((token) => token.replace(/~1/g, "/").replace(/~0/g, "~"));
  let current: JsonValue | undefined = root;
  for (const token of tokens) {
    if (Array.isArray(current)) {
      current = current[Number.parseInt(token, 10) as never];
    } else if (current !== null && typeof current === "object") {
      current = (current as Record<string, JsonValue>)[token];
    } else {
      return null;
    }
    if (current === undefined) return null;
  }
  return current ?? null;
}

function inlineSchema(schema: JsonValue, root: JsonValue, resolving: ReadonlySet<string>): JsonValue {
  if (Array.isArray(schema)) return schema.map((item) => inlineSchema(item, root, resolving));
  if (schema === null || typeof schema !== "object") return schema;
  const record = schema as Record<string, JsonValue>;
  const ref = typeof record.$ref === "string" ? record.$ref : null;
  // Recurse into sub-structures first (stripping $ref); sibling keywords will override the referenced def.
  const inlined: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key === "$ref") continue;
    if (SCHEMA_KEYWORDS.has(key)) {
      inlined[key] = Array.isArray(value)
        ? value.map((item) => inlineSchema(item, root, resolving))
        : inlineSchema(value, root, resolving);
    } else if (SCHEMA_MAP_KEYWORDS.has(key) && value !== null && typeof value === "object" && !Array.isArray(value)) {
      inlined[key] = Object.fromEntries(
        Object.entries(value as Record<string, JsonValue>).map(([name, sub]) => [name, inlineSchema(sub, root, resolving)]),
      );
    } else {
      inlined[key] = value;
    }
  }
  if (ref === null) return inlined;
  const target = resolvePointer(root, ref);
  let expanded: Record<string, JsonValue>;
  if (target === null || target === undefined) {
    // Unresolvable: drop $ref and degrade to unconstrained (dangling ref always 400).
    expanded = {};
  } else if (resolving.has(ref)) {
    // Circular ref: break at self-reference, keeping only the referenced definition's type.
    const targetType = target !== null && typeof target === "object" && !Array.isArray(target)
      ? (target as Record<string, JsonValue>).type
      : undefined;
    expanded = typeof targetType === "string" ? { type: targetType } : {};
  } else {
    const expandedNode = inlineSchema(target, root, new Set(resolving).add(ref));
    expanded = expandedNode !== null && typeof expandedNode === "object" && !Array.isArray(expandedNode)
      ? (expandedNode as Record<string, JsonValue>)
      : {};
  }
  // Sibling keywords override referenced definition (expanded first, local keys after).
  return { ...expanded, ...inlined };
}

/** Outbound sanitization for MCP tool inputSchema: inline all in-document $refs and drop $defs.
 *  Schemas without $ref are returned as-is (zero-copy fast path for the common case). */
export function inlineMcpToolSchema(schema: JsonValue): JsonValue {
  if (!hasLocalRef(schema)) return schema;
  const inlined = inlineSchema(schema, schema, new Set());
  // $defs/$definitions are pure ref containers, unused after expansion — keeping them wastes tokens
  // (and increases 400 risk on Google); drop them.
  if (inlined !== null && typeof inlined === "object" && !Array.isArray(inlined)) {
    const { $defs: _defs, definitions: _definitions, ...rest } = inlined as Record<string, JsonValue>;
    return rest;
  }
  return inlined;
}
