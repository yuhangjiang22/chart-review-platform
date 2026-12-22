import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { patchQuestionYaml } from "./question-yaml.js";

// Editing one question's wording in the AUTHOR pane rewrote the whole tier
// bundle (120 lines of T0_eligibility.yaml for a one-word change) and dropped
// its comments. A save must change only what was edited.

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)),
  "../../../.claude/skills/chart-review-asthma-adherence/references/questions");
const files = fs.readdirSync(dir).filter((f) => f.endsWith(".yaml"));
type Doc = { questions: Array<Record<string, unknown>> };

describe("patchQuestionYaml on the real asthma question bundles", () => {
  it("an unchanged save is byte-identical for every question", () => {
    let n = 0;
    for (const f of files) {
      const raw = fs.readFileSync(path.join(dir, f), "utf8");
      for (const q of (parseYaml(raw) as Doc).questions) {
        const out = patchQuestionYaml(raw, String(q.question_id), {
          text: q.text as string, retrieval_hints: q.retrieval_hints as string,
        });
        expect(out, `${f} ${q.question_id}`).toBe(raw);
        n++;
      }
    }
    expect(n).toBe(18);
  });

  it("editing one field changes that field only, keeps every comment, and round-trips the text", () => {
    const edits = ["one line", "two\nlines: with a colon, \"quotes\" and a # hash", "  leading space", "trailing newline\n", ""];
    for (const f of files) {
      const raw = fs.readFileSync(path.join(dir, f), "utf8");
      const before = parseYaml(raw) as Doc;
      for (const q of before.questions) for (const key of ["text", "retrieval_hints"]) for (const value of edits) {
        const out = patchQuestionYaml(raw, String(q.question_id), { [key]: value })!;
        expect(out, `${f} ${q.question_id} ${key}`).not.toBeNull();
        const after = parseYaml(out) as Doc;
        const expected = JSON.parse(JSON.stringify(before)) as Doc;
        expected.questions.find((x) => x.question_id === q.question_id)![key] = value;
        expect(after).toEqual(expected);
        expect((out.match(/^\s*#.*$/gm) ?? [])).toEqual(raw.match(/^\s*#.*$/gm) ?? []);
        // Everything before the edited question, and every later question, is untouched.
        const marker = `question_id: ${q.question_id}\n`;
        expect(out.slice(0, out.indexOf(marker))).toBe(raw.slice(0, raw.indexOf(marker)));
      }
    }
  });

  it("returns null when the question is not in the file", () => {
    const raw = fs.readFileSync(path.join(dir, files[0]), "utf8");
    expect(patchQuestionYaml(raw, "T9-NoSuchQuestion", { text: "x" })).toBeNull();
  });
});
