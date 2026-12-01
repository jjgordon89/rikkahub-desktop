// foundation/json-expression.test.ts — Unit tests for balance expression DSL (matching Android JsonExpression.kt).
import { describe, expect, test } from "bun:test";
import { evaluateJsonExpr, isJsonExprValid } from "./json-expression";
import { setState } from "../persistence/json-store";
import { fetchProviderBalance } from "../model-providers/checks";

describe("evaluateJsonExpr — path navigation", () => {
  const root = {
    data: { total_credits: 100.5, total_usage: 20.25, available_balance: 80 },
    balance: 42,
    balance_infos: [{ total_balance: "66.66" }],
    nested: { arr: [1, 2, { v: "x" }] },
  };

  test("single field", () => expect(evaluateJsonExpr("balance", root)).toBe("42"));
  test("nested path", () => expect(evaluateJsonExpr("data.available_balance", root)).toBe("80"));
  test("array index", () => expect(evaluateJsonExpr("balance_infos[0].total_balance", root)).toBe("66.66"));
  test("nested array field", () => expect(evaluateJsonExpr("nested.arr[2].v", root)).toBe("x"));
  test("missing field evaluates to empty string", () => expect(evaluateJsonExpr("data.missing", root)).toBe(""));
  test("out-of-bounds index evaluates to empty string", () => expect(evaluateJsonExpr("balance_infos[9]", root)).toBe(""));
  test("empty expression evaluates to empty string (treated as miss downstream)", () => {
    expect(evaluateJsonExpr("", { a: 1 })).toBe("");
  });
});

describe("evaluateJsonExpr — arithmetic and concatenation", () => {
  const root = { data: { total_credits: 100.5, total_usage: 20.25 }, a: 10, b: 4 };

  test("subtraction (issue5 OpenRouter net balance)", () =>
    expect(evaluateJsonExpr("data.total_credits - data.total_usage", root)).toBe("80.25"));
  test("addition", () => expect(evaluateJsonExpr("a + b", root)).toBe("14"));
  test("multiplication", () => expect(evaluateJsonExpr("a * b", root)).toBe("40"));
  test("multiplication alias x", () => expect(evaluateJsonExpr("a x b", root)).toBe("40"));
  test("division", () => expect(evaluateJsonExpr("a / b", root)).toBe("2.5"));
  test("precedence: mul/div before add/sub", () => expect(evaluateJsonExpr("a + b * 2", root)).toBe("18"));
  test("parentheses override precedence", () => expect(evaluateJsonExpr("(a + b) * 2", root)).toBe("28"));
  test("unary minus", () => expect(evaluateJsonExpr("-a", root)).toBe("-10"));
  test("number literal", () => expect(evaluateJsonExpr("3.14", root)).toBe("3.14"));
  test("string concatenation ++", () => expect(evaluateJsonExpr('"Balance:" ++ balance', { balance: 42 })).toBe("Balance:42"));
});

describe("evaluateJsonExpr — preset provider resultPaths", () => {
  test("OpenRouter subtraction (formatted to 2 decimals, matching Android)", () =>
    expect(evaluateJsonExpr("data.total_credits - data.total_usage", { data: { total_credits: 10, total_usage: 1.234 } })).toBe("8.77"));
  test("Vercel AI Gateway balance", () => expect(evaluateJsonExpr("balance", { balance: 7 })).toBe("7"));
  test("SiliconFlow data.totalBalance", () => expect(evaluateJsonExpr("data.totalBalance", { data: { totalBalance: "12.3" } })).toBe("12.3"));
  test("Moonshot data.available_balance", () =>
    expect(evaluateJsonExpr("data.available_balance", { data: { available_balance: 55 } })).toBe("55"));
  test("DeepSeek balance_infos[0].total_balance", () =>
    expect(evaluateJsonExpr("balance_infos[0].total_balance", { balance_infos: [{ total_balance: "88.88" }] })).toBe("88.88"));
});

describe("isJsonExprValid — syntax validation (for frontend badge)", () => {
  test("valid path", () => expect(isJsonExprValid("data.total_credits")).toBe(true));
  test("valid expression", () => expect(isJsonExprValid("data.a - data.b")).toBe(true));
  test("invalid: unclosed string", () => expect(isJsonExprValid('"abc')).toBe(false));
  test("invalid: incomplete operation", () => expect(isJsonExprValid("a + ")).toBe(false));
  test("invalid: unexpected character", () => expect(isJsonExprValid("a @ b")).toBe(false));
});

// E2E: spin up a local HTTP endpoint mocking OpenRouter and run full fetchProviderBalance
// (fetch -> DSL eval -> 2-decimal formatting), locking issue5 regression.
describe("fetchProviderBalance e2e (issue5)", () => {
  async function withOpenRouterStub(resultPath: string, run: (p: any) => Promise<string>) {
    const { defaultState } = await import("../app-config/defaults");
    setState(defaultState());
    const srv = Bun.serve({
      port: 0,
      fetch: () =>
        new Response(JSON.stringify({ data: { total_credits: 50, total_usage: 13.78 } }), {
          headers: { "Content-Type": "application/json" },
        }),
    });
    try {
      const provider = {
        // Provider contract requires id/name: auth resolver checks name for subscription flows; missing name throws TypeError.
        id: "stub-balance",
        name: "Balance Stub",
        type: "openai",
        baseUrl: `http://127.0.0.1:${srv.port}`,
        apiKey: "k",
        balanceOption: { enabled: true, apiPath: "/credits", resultPath },
      } as any;
      return await run(provider);
    } finally {
      srv.stop(true);
    }
  }

  test("computes net balance via subtraction and formats to 2 decimals", async () => {
    const value = await withOpenRouterStub("data.total_credits - data.total_usage", async (p) =>
      (await fetchProviderBalance(p)).value,
    );
    expect(value).toBe("36.22");
  });

  test("single-field path works as usual", async () => {
    const value = await withOpenRouterStub("data.total_credits", async (p) =>
      (await fetchProviderBalance(p)).value,
    );
    expect(value).toBe("50.00");
  });

  test("invalid expression returns friendly error instead of crashing", async () => {
    await expect(
      withOpenRouterStub("data.total_credits -", (p) => fetchProviderBalance(p).then((r) => r.value)),
    ).rejects.toThrow(/Invalid balance result path expression/);
  });
});
