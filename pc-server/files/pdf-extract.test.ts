// pdf-extract.test.ts — Topic 4: regression guard for streaming PDF extraction (fz_stream + fd).
// Programmatically builds a minimal PDF with valid xref offsets and runs it through mupdf wasm
// to verify the Stream read/seek callback path (readSync directly into the wasm heap window)
// extracts text and invokes per-page progress callbacks.
// Warning: if this test fails at openDocument, streaming open was likely regressed to full-file buffering.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractPdfText } from "./index";

function buildMinimalPdf(text: string): Buffer {
  const content = `BT /F1 24 Tf 72 720 Td (${text}) Tj ET`;
  const objects: Record<number, string> = {
    1: "<< /Type /Catalog /Pages 2 0 R >>",
    2: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    3: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    4: `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    5: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  };
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (let i = 1; i <= 5; i++) {
    offsets[i] = pdf.length;
    pdf += `${i} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefStart = pdf.length;
  pdf += "xref\n0 6\n0000000000 65535 f \n";
  for (let i = 1; i <= 5; i++) pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

describe("extractPdfText (fz_stream streaming open)", () => {
  test("extracts text via fd streaming and reports per-page progress", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rikka-pdf-"));
    const pdfPath = join(dir, "hello.pdf");
    writeFileSync(pdfPath, buildMinimalPdf("Hello RikkaHub"));
    try {
      const progress: Array<[number, number]> = [];
      const text = await extractPdfText(pdfPath, (done, total) => progress.push([done, total]));
      expect(text).toContain("---Page 1:");
      expect(text).toContain("Hello RikkaHub");
      expect(progress).toEqual([[1, 1]]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
