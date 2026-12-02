// search/exa.test.ts — Exa request body / evidence param helpers.
import { describe, expect, test } from "bun:test";
import { buildExaEvidenceParams, buildExaSearchBody } from "./exa";

describe("buildExaEvidenceParams", () => {
  test("parses freshness and domain filters and clamps maxAgeHours", () => {
    const evidence = buildExaEvidenceParams({
      startPublishedDate: "2024-01-01",
      includeDomains: ["example.com", " ", "docs.example.com"],
      maxAgeHours: 9999,
    });
    expect(evidence.startPublishedDate).toBe("2024-01-01");
    expect(evidence.includeDomains).toEqual(["example.com", "docs.example.com"]);
    expect(evidence.maxAgeHours).toBeUndefined();
  });

  test("accepts maxAgeHours within clamp range", () => {
    expect(buildExaEvidenceParams({ maxAgeHours: 24 }).maxAgeHours).toBe(24);
    expect(buildExaEvidenceParams({ maxAgeHours: -1 }).maxAgeHours).toBe(-1);
  });
});

describe("buildExaSearchBody", () => {
  test("uses text:true without evidence filters", () => {
    const body = buildExaSearchBody({ query: "hello", type: "auto" }, 5, buildExaEvidenceParams({}));
    expect(body).toEqual({
      query: "hello",
      numResults: 5,
      type: "auto",
      contents: { text: true },
    });
  });

  test("enables richer contents when evidence filters are present", () => {
    const evidence = buildExaEvidenceParams({ includeDomains: ["example.com"], maxAgeHours: 12 });
    const body = buildExaSearchBody({ query: "hello", type: "deep" }, 3, evidence);
    expect(body.type).toBe("deep");
    expect(body.includeDomains).toEqual(["example.com"]);
    expect(body.contents).toMatchObject({ maxAgeHours: 12 });
  });
});
