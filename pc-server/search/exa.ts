// search/exa.ts — Exa freshness options / request body (aligned with ExaSearchService.kt).

import type { JsonValue } from "../foundation/types";

export const EXA_MAX_EVIDENCE_TEXT = 8_000;
export const EXA_MAX_EVIDENCE_HIGHLIGHT = 1_200;
export const EXA_MAX_AGE_MIN = -1;
export const EXA_MAX_AGE_MAX = 720;

/** Parse optional Exa freshness/domain params from search_web args; clamps maxAgeHours to [-1, 720]. */
export function buildExaEvidenceParams(params: Record<string, JsonValue>) {
  const str = (key: string) => {
    const value = params[key];
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  };
  const strArray = (key: string) => {
    const value = params[key];
    if (!Array.isArray(value)) return undefined;
    const list = value.map((entry) => (typeof entry === "string" ? entry.trim() : "")).filter((entry) => entry.length > 0);
    return list.length ? list : undefined;
  };
  let maxAgeHours: number | undefined;
  const rawAge = params.maxAgeHours;
  if (typeof rawAge === "number" && Number.isFinite(rawAge)) {
    const clamped = Math.trunc(rawAge);
    if (clamped >= EXA_MAX_AGE_MIN && clamped <= EXA_MAX_AGE_MAX) maxAgeHours = clamped;
  }
  return {
    startPublishedDate: str("startPublishedDate"),
    endPublishedDate: str("endPublishedDate"),
    includeDomains: strArray("includeDomains"),
    excludeDomains: strArray("excludeDomains"),
    maxAgeHours,
  };
}

export function buildExaSearchBody(
  params: Record<string, JsonValue>,
  resultSize: number,
  evidence: ReturnType<typeof buildExaEvidenceParams>,
) {
  const query = String(params.query ?? params.q ?? "").trim();
  const searchType = String(params.type ?? "auto").toLowerCase();
  const hasEvidence = Boolean(
    evidence.startPublishedDate || evidence.endPublishedDate || evidence.includeDomains || evidence.excludeDomains || evidence.maxAgeHours != null,
  );
  const contents: Record<string, JsonValue> = hasEvidence
    ? { text: { maxCharacters: EXA_MAX_EVIDENCE_TEXT }, highlights: { maxCharacters: EXA_MAX_EVIDENCE_HIGHLIGHT } }
    : { text: true };
  if (evidence.maxAgeHours != null) contents.maxAgeHours = evidence.maxAgeHours;
  const body: Record<string, JsonValue> = {
    query,
    numResults: resultSize,
    type: ["fast", "auto", "deep"].includes(searchType) ? searchType : "auto",
    contents,
  };
  if (evidence.startPublishedDate) body.startPublishedDate = evidence.startPublishedDate;
  if (evidence.endPublishedDate) body.endPublishedDate = evidence.endPublishedDate;
  if (evidence.includeDomains) body.includeDomains = evidence.includeDomains;
  if (evidence.excludeDomains) body.excludeDomains = evidence.excludeDomains;
  return body;
}
