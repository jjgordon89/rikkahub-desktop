// Unit tests for tools/schema-inline ($ref inlining, mirroring Android McpToolSchemaTest).
import { describe, expect, test } from "bun:test";

import type { JsonValue } from "../foundation/types";
import { inlineMcpToolSchema } from "./schema-inline";

const json = (text: string): JsonValue => JSON.parse(text);

describe("inlineMcpToolSchema — $ref inlining", () => {
  test("returns original object when no $ref is present (zero-copy fast path)", () => {
    const schema = json(`{"type":"object","properties":{"query":{"type":"string","description":"keyword"}},"required":["query"]}`);
    expect(inlineMcpToolSchema(schema)).toBe(schema);
  });

  test("inlines $ref with sibling overrides and recurses into items/anyOf", () => {
    const result = inlineMcpToolSchema(json(`{
      "type": "object",
      "properties": {
        "trigger": {"$ref": "#/$defs/Trigger", "description": "override"},
        "items": {"type": "array", "items": {"$ref": "#/$defs/Trigger"}},
        "choice": {"anyOf": [{"$ref": "#/$defs/Trigger"}, {"type": "null"}]}
      },
      "$defs": {
        "Trigger": {
          "type": "object",
          "description": "original",
          "properties": {"spec": {"$ref": "#/$defs/Spec"}}
        },
        "Spec": {"type": "string", "enum": ["a", "b"]}
      }
    }`)) as Record<string, any>;
    const trigger = { type: "object", description: "original", properties: { spec: { type: "string", enum: ["a", "b"] } } };
    expect(result.properties.trigger).toEqual({ ...trigger, description: "override" });
    expect(result.properties.items).toEqual({ type: "array", items: trigger });
    expect(result.properties.choice).toEqual({ anyOf: [trigger, { type: "null" }] });
    // $defs removed after inlining; no dangling $ref remains.
    expect(JSON.stringify(result)).not.toContain("$ref");
    expect(result.$defs).toBeUndefined();
  });

  test("preserves literal $ref keys inside enum/const/default/examples", () => {
    const properties = {
      trigger: {
        enum: [{ $ref: "document.json" }],
        const: { $ref: "#/$defs/Spec" },
        default: { $ref: "document.json" },
        examples: [{ $ref: "#/$defs/Spec" }],
      },
    };
    const result = inlineMcpToolSchema({ type: "object", properties, $defs: { Spec: { type: "string" } } }) as Record<string, any>;
    expect(result.properties.trigger).toEqual(properties.trigger);
  });

  test("still processes properties named 'default' or 'enum' as sub-schemas", () => {
    const result = inlineMcpToolSchema(json(`{
      "type": "object",
      "properties": {
        "default": {"$ref": "#/$defs/Spec"},
        "trigger": {"type": "object", "properties": {"enum": {"$ref": "#/$defs/Spec"}}}
      },
      "$defs": {"Spec": {"type": "string"}}
    }`)) as Record<string, any>;
    expect(result.properties.default).toEqual({ type: "string" });
    expect(result.properties.trigger.properties.enum).toEqual({ type: "string" });
  });

  test("breaks circular references by keeping only target type", () => {
    const result = inlineMcpToolSchema(json(`{
      "type": "object",
      "properties": {"trigger": {"$ref": "#/$defs/Node"}},
      "$defs": {
        "Node": {
          "type": "object",
          "properties": {"children": {"type": "array", "items": {"$ref": "#/$defs/Node"}}}
        }
      }
    }`)) as Record<string, any>;
    expect(result.properties.trigger).toEqual({
      type: "object",
      properties: { children: { type: "array", items: { type: "object" } } },
    });
  });

  test("strips unresolvable $ref (missing pointer or external URL)", () => {
    const result = inlineMcpToolSchema(json(`{
      "type": "object",
      "properties": {
        "trigger": {"$ref": "#/$defs/Missing", "description": "kept"},
        "remote": {"$ref": "https://example.com/schema.json"}
      }
    }`)) as Record<string, any>;
    expect(result.properties.trigger).toEqual({ description: "kept" });
    expect(result.properties.remote).toEqual({});
    expect(JSON.stringify(result)).not.toContain("$ref");
  });
});
