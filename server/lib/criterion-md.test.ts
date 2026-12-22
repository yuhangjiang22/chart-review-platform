// criterion-md.test.ts — a save must change only what the editor changed.
//
// buildCriterionMd rebuilds a criterion file from five frontmatter keys and
// three sections. That was lossless while every task used only those; later
// tasks added more (polarity, derivation, non-enum answer schemas, extra
// sections) and every save through the editor or a refinement silently dropped
// them. patchCriterionMd edits the file in place instead.

import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { parseCriterionMd, patchCriterionMd } from "./criterion-md.js";

const AACV = `---
field_id: aacv_exc_018_a1
prompt: In the investigator's opinion, does the participant have a disease or condition that could interfere with this study?
answer_schema:
  enum: [condition_met, condition_not_met, unknown, not_applicable]
cardinality: one
group: general_health
polarity: exclusion
eligibility_role: DISQUALIFYING
uses:
  keyword_sets: [serious_unstable_illness]
---
# Criterion: Investigator opinion — condition interfering with the study
## Definition
AACV exclusion [18], p.41, first limb.
## Unresolved in the source

- \`SERIOUS_AND_UNSTABLE_NOT_DEFINED\` — obtain the missing definition.

## Extraction guidance

Look in progress notes.

*Operational suggestions only.*
`;

function frontmatterOf(md: string): Record<string, unknown> {
  return parseYaml(/^---\n([\s\S]*?)\n---\n/.exec(md)![1]) as Record<string, unknown>;
}

describe("patchCriterionMd", () => {
  it("leaves the file byte-identical when nothing changed", () => {
    const p = parseCriterionMd(AACV);
    expect(patchCriterionMd(AACV, {})).toBe(AACV);
    // What the editor actually sends: every field, most of them unchanged.
    expect(
      patchCriterionMd(AACV, {
        prompt: p.frontmatter.prompt as string,
        enumValues: ["condition_met", "condition_not_met", "unknown", "not_applicable"],
        definition: p.definition,
        extraction_guidance: p.extraction_guidance,
        examples: p.examples,
      }),
    ).toBe(AACV);
  });

  it("editing one section keeps the frontmatter, the title and the other sections", () => {
    const p = parseCriterionMd(AACV);
    const out = patchCriterionMd(AACV, {
      extraction_guidance: p.extraction_guidance + " (edited)",
      examples: "",
    })!;
    const [head, body] = [out.slice(0, out.indexOf("\n# Criterion")), out.slice(out.indexOf("\n# Criterion"))];
    expect(head).toBe(AACV.slice(0, AACV.indexOf("\n# Criterion")));
    expect(body).toContain("# Criterion: Investigator opinion — condition interfering with the study");
    expect(body).toContain("## Unresolved in the source");
    expect(body).toContain("`SERIOUS_AND_UNSTABLE_NOT_DEFINED`");
    expect(parseCriterionMd(out).extraction_guidance).toBe(p.extraction_guidance + " (edited)");
    expect(parseCriterionMd(out).definition).toBe(p.definition);
    // An empty value for a section the file does not have adds nothing.
    expect(body).not.toContain("## Examples");
  });

  it("editing the prompt keeps every other frontmatter key", () => {
    const out = patchCriterionMd(AACV, { prompt: "A new prompt: with a colon, and long enough that a naive serializer would fold it onto a second line and break the file" })!;
    const before = frontmatterOf(AACV);
    const after = frontmatterOf(out);
    expect(after.prompt).toMatch(/^A new prompt: with a colon/);
    expect({ ...after, prompt: null }).toEqual({ ...before, prompt: null });
    expect(Object.keys(after)).toEqual(Object.keys(before));
    expect(out.slice(out.indexOf("\n---\n", 4))).toBe(AACV.slice(AACV.indexOf("\n---\n", 4)));
  });

  it("editing the enum keeps the rest of the answer schema", () => {
    const md = AACV.replace(
      "  enum: [condition_met, condition_not_met, unknown, not_applicable]",
      "  enum: [a, b]\n  allow_other: true",
    );
    const out = patchCriterionMd(md, { enumValues: ["a", "b", "c"] })!;
    const after = frontmatterOf(out);
    expect(after.answer_schema).toEqual({ enum: ["a", "b", "c"], allow_other: true });
    expect(after.polarity).toBe("exclusion");
    expect(after.uses).toEqual({ keyword_sets: ["serious_unstable_illness"] });
  });

  it("does not touch a non-enum answer schema when no enum change is asked for", () => {
    const md = AACV.replace(
      "  enum: [condition_met, condition_not_met, unknown, not_applicable]",
      "  type: array\n  items:\n    type: object",
    );
    const out = patchCriterionMd(md, { enumValues: [], definition: "changed" })!;
    expect(frontmatterOf(out).answer_schema).toEqual({ type: "array", items: { type: "object" } });
    expect(parseCriterionMd(out).definition).toBe("changed");
  });

  it("adds a missing section in canonical position", () => {
    const out = patchCriterionMd(AACV, { examples: "- one example" })!;
    expect(parseCriterionMd(out).examples).toBe("- one example");
    expect(out.indexOf("## Examples")).toBeGreaterThan(out.indexOf("## Extraction guidance"));

    const noDef = AACV.replace("## Definition\nAACV exclusion [18], p.41, first limb.\n", "");
    const out2 = patchCriterionMd(noDef, { definition: "the definition" })!;
    expect(parseCriterionMd(out2).definition).toBe("the definition");
    expect(out2.indexOf("## Definition")).toBeLessThan(out2.indexOf("## Extraction guidance"));
    expect(out2).toContain("## Unresolved in the source");
  });

  it("round-trips a section edit: applying then undoing restores the section text", () => {
    const p = parseCriterionMd(AACV);
    const applied = patchCriterionMd(AACV, { extraction_guidance: p.extraction_guidance + "\n\n- new rule" })!;
    const reverted = patchCriterionMd(applied, { extraction_guidance: p.extraction_guidance })!;
    expect(parseCriterionMd(reverted)).toEqual(parseCriterionMd(AACV));
  });

  it("an empty section directly followed by another heading does not swallow it", () => {
    const md = AACV.replace("## Extraction guidance\n\nLook in progress notes.\n\n*Operational suggestions only.*\n",
      "## Extraction guidance\n## Protocol definitions\n\n- LSM threshold: 10 kPa\n");
    expect(parseCriterionMd(md).extraction_guidance).toBe("");
    const out = patchCriterionMd(md, { extraction_guidance: "Check the latest note." })!;
    expect(out).toContain("## Protocol definitions\n\n- LSM threshold: 10 kPa");
    expect(parseCriterionMd(out).extraction_guidance).toBe("Check the latest note.");
    expect(out.indexOf("Check the latest note.")).toBeLessThan(out.indexOf("## Protocol definitions"));
  });

  it("a CRLF file: an edit replaces the existing section instead of appending a second one", () => {
    const crlf = AACV.replace(/\n/g, "\r\n");
    const p = parseCriterionMd(crlf);
    expect(p.extraction_guidance.replace(/\r\n/g, "\n")).toBe(parseCriterionMd(AACV).extraction_guidance);
    // Unchanged save, with the LF text a browser textarea would send back.
    expect(patchCriterionMd(crlf, {
      definition: parseCriterionMd(AACV).definition,
      extraction_guidance: parseCriterionMd(AACV).extraction_guidance,
    })).toBe(crlf);
    const out = patchCriterionMd(crlf, { extraction_guidance: "New rule.\nSecond line.", prompt: "A new prompt" })!;
    expect(out.match(/## Extraction guidance/g)).toHaveLength(1);
    expect(out).not.toContain("Look in progress notes.");
    expect(out).toContain("New rule.\r\nSecond line.");
    expect(out.replace(/\r\n/g, "")).not.toContain("\n"); // no stray LF mixed in
    expect(frontmatterOf(out.replace(/\r\n/g, "\n")).prompt).toBe("A new prompt");
  });

  it("returns null for a file without frontmatter", () => {
    expect(patchCriterionMd("# just a body\n", { definition: "x" })).toBeNull();
  });
});

// The property that would have caught this: for EVERY criterion file of EVERY
// task in the repository, a save that changes nothing changes nothing.
describe("patchCriterionMd on the real rubrics", () => {
  const skills = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../.claude/skills");
  const files: string[] = [];
  for (const d of fs.existsSync(skills) ? fs.readdirSync(skills) : []) {
    const dir = path.join(skills, d, "references", "criteria");
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir)) if (f.endsWith(".md")) files.push(path.join(dir, f));
  }

  it("found the rubrics", () => {
    expect(files.length).toBeGreaterThan(50);
  });

  it("an unchanged save is byte-identical for every criterion file", () => {
    const changed: string[] = [];
    for (const f of files) {
      const raw = fs.readFileSync(f, "utf8");
      const p = parseCriterionMd(raw);
      const schema = p.frontmatter.answer_schema as { enum?: unknown } | undefined;
      const out = patchCriterionMd(raw, {
        prompt: typeof p.frontmatter.prompt === "string" ? p.frontmatter.prompt : undefined,
        enumValues: Array.isArray(schema?.enum) ? (schema!.enum as string[]).map(String) : [],
        definition: p.definition,
        extraction_guidance: p.extraction_guidance,
        examples: p.examples,
      });
      if (out !== null && out !== raw) changed.push(path.relative(skills, f));
    }
    expect(changed).toEqual([]);
  });
});
