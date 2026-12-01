// Behavior lock for single-source MCP header shapes.
// Background: Android McpCommonOptions.headers is List<Pair<String,String>>, kotlinx only accepts {first,second};
// legacy settings page examples used [["k","v"]] tuples — which broke Android settings decoding in backups.
import { describe, expect, test } from "bun:test";

import { PC_AVATAR_TYPE_TO_ANDROID, rewriteAvatarsInSettings } from "../backup/export";
import { normalizeMcpHeaders, readMcpHeaders, toMcpHeaderPairs } from "./mcp-headers";

describe("readMcpHeaders: reads all three historical shapes", () => {
  test("mixed Android Pair / tuple / key-value shapes preserve order", () => {
    expect(
      readMcpHeaders([
        { first: "Authorization", second: "Bearer a" },
        ["X-Tuple", "t"],
        { key: "X-Key", value: "k" },
        { name: "X-Name", value: "n" },
      ]),
    ).toEqual([
      { name: "Authorization", value: "Bearer a" },
      { name: "X-Tuple", value: "t" },
      { name: "X-Key", value: "k" },
      { name: "X-Name", value: "n" },
    ]);
  });

  test("safely skips non-arrays and invalid items, defaults missing values to empty string", () => {
    expect(readMcpHeaders(undefined)).toEqual([]);
    expect(readMcpHeaders("x")).toEqual([]);
    expect(readMcpHeaders([null, 3, ["only-name"]])).toEqual([{ name: "only-name", value: "" }]);
  });
});

describe("write shape = Android Pair serialization", () => {
  test("toMcpHeaderPairs / normalizeMcpHeaders output {first,second}", () => {
    expect(toMcpHeaderPairs([{ name: "A", value: "1" }])).toEqual([{ first: "A", second: "1" }]);
    expect(normalizeMcpHeaders([["A", "1"]])).toEqual([{ first: "A", second: "1" }]);
  });

  test("normalizes legacy tuples when exporting to Android; leaves to-pc unchanged", () => {
    const settings = {
      mcpServers: [{ id: "s1", type: "sse", url: "https://x", commonOptions: { name: "S", headers: [["Authorization", "Bearer t"]] } }],
    };
    const out = rewriteAvatarsInSettings(settings, PC_AVATAR_TYPE_TO_ANDROID, "to-android");
    expect(out.mcpServers[0].commonOptions.headers).toEqual([{ first: "Authorization", second: "Bearer t" }]);
    expect(out.mcpServers[0].commonOptions.name).toBe("S");
    const back = rewriteAvatarsInSettings(settings, PC_AVATAR_TYPE_TO_ANDROID, "to-pc");
    expect(back.mcpServers[0].commonOptions.headers).toEqual([["Authorization", "Bearer t"]]);
  });
});
