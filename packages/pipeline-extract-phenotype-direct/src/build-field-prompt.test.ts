import { describe, it, expect } from "vitest";
import { buildFieldPrompt, FIELD_SYSTEM_PROMPT } from "./build-field-prompt.js";
import type { CompiledField } from "@chart-review/tasks";

const FIELD: CompiledField = {
  id: "impaired_cognition",
  prompt: "Does the chart document impaired cognition?",
  answer_schema: { enum: ["1", "0"] },
} as CompiledField;

describe("buildFieldPrompt", () => {
  it("includes the field id, enum schema, criterion body and evidence hits", () => {
    const body = "# Criterion: impaired_cognition\n\nAssign 1 if MCI/dementia documented.";
    const p = buildFieldPrompt(FIELD, body, {
      hits: [
        { term: "MCI", filename: "001_a.txt", offset: 42,
          snippet: "Assessment:\nMCI, per MoCA 22/30." },
      ],
      total_hits: 1, terms_searched: 1,
      keyword_sets_consulted: ["kw_impaired_cognition"], keyword_sets_missing: [],
    });
    expect(p).toContain("impaired_cognition");
    expect(p).toContain('"1"');
    expect(p).toContain('"0"');
    expect(p).toContain("Assign 1 if MCI/dementia documented.");
    expect(p).toContain("[1] 001_a.txt");
    expect(p).toContain("MCI, per MoCA 22/30.");
  });

  it("renders a no-snippets message when the evidence set is empty", () => {
    const p = buildFieldPrompt(FIELD, "body", { hits: [], total_hits: 0 });
    expect(p).toMatch(/no snippets returned by keyword search/i);
  });

  it("renders a no-snippets message when evidence is undefined", () => {
    const p = buildFieldPrompt(FIELD, "body", undefined);
    expect(p).toMatch(/no snippets returned by keyword search/i);
  });

  it("truncates an oversize criterion body", () => {
    const big = "x".repeat(10_000);
    const p = buildFieldPrompt(FIELD, big, undefined, { maxCriterionChars: 500 });
    expect(p).toMatch(/\[criterion truncated\]/);
    // The body section itself must be <= 500 + the truncation marker.
    const bodyStart = p.indexOf("---") + 3;
    const bodyEnd = p.lastIndexOf("---");
    expect(bodyEnd - bodyStart).toBeLessThan(700);
  });

  it("caps the number of evidence hits rendered", () => {
    const hits = Array.from({ length: 60 }, (_, i) => ({
      term: "t", filename: `n${i}.txt`, offset: i, snippet: `snippet ${i}`,
    }));
    const p = buildFieldPrompt(FIELD, "body", { hits, total_hits: 60 }, { maxEvidenceHits: 10 });
    expect(p).toContain("snippet 0");
    expect(p).toContain("snippet 9");
    expect(p).not.toContain("snippet 10");
  });

  it("the system prompt names the required JSON keys", () => {
    for (const k of ["answer", "confidence", "rationale", "evidence_quote", "evidence_filename"]) {
      expect(FIELD_SYSTEM_PROMPT).toContain(k);
    }
  });
});
