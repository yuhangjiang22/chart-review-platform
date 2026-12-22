// criterion-md.ts — shared parse/build/IO helpers for phenotype criterion
// markdown files (references/criteria/<field_id>.md). Extracted from
// rubric-routes.ts so the refinement provenance code (refine/provenance.ts)
// can apply edits through the SAME canonical reader/writer the rubric editor
// uses — one source of truth for the .md format.

import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml, parseDocument, isSeq, stringify as stringifyYaml } from "yaml";
import { resolveRubricRoot } from "@chart-review/rubric";

/** Validate an identifier for use in a file path. Rejects anything that could
 *  traverse outside the criteria directory. */
export function isSafeId(id: string): boolean {
  return /^[a-z0-9_-]+$/.test(id);
}

/** Absolute path to a criterion's markdown file. Throws on unsafe ids. When a
 *  sessionId is given (and that session has a rubric fork), the path resolves to
 *  the SESSION fork's criteria; otherwise the baseline. */
export function criterionMdPath(taskId: string, fieldId: string, sessionId?: string): string {
  if (!isSafeId(taskId)) throw new Error(`invalid taskId: ${taskId}`);
  if (!isSafeId(fieldId)) throw new Error(`invalid fieldId: ${fieldId}`);
  const criteriaDir = path.join(resolveRubricRoot(taskId, sessionId), "references", "criteria");
  const mdPath = path.join(criteriaDir, `${fieldId}.md`);
  if (!mdPath.startsWith(criteriaDir + path.sep)) {
    throw new Error("path traversal rejected");
  }
  return mdPath;
}

/** Write a string to a file atomically (write to tmp, then rename).
 *  The temp file MUST live in the destination directory, not os.tmpdir():
 *  on HPC, os.tmpdir() (/tmp, node-local disk) and the skill dir (/N/project,
 *  networked storage) are different filesystems, so rename() across them
 *  fails with EXDEV ("cross-device link not permitted"). Same-dir temp keeps
 *  the rename atomic and on one device. */
export function atomicWriteText(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`,
  );
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, filePath);
}

/**
 * Parse a criterion markdown file.
 * Returns { frontmatter, definition, extraction_guidance, examples, rawBody }.
 */
export function parseCriterionMd(raw: string): {
  frontmatter: Record<string, unknown>;
  definition: string;
  extraction_guidance: string;
  examples: string;
  rawBody: string;
} {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/s.exec(raw);
  if (!m) {
    return { frontmatter: {}, definition: "", extraction_guidance: "", examples: "", rawBody: raw };
  }
  let frontmatter: Record<string, unknown>;
  try {
    frontmatter = (parseYaml(m[1]) ?? {}) as Record<string, unknown>;
  } catch {
    frontmatter = {};
  }
  const rawBody = (m[2] ?? "").trim();

  function extractSection(heading: string): string {
    const match = sectionRegex(heading).exec(rawBody);
    return match ? match[1].trim() : "";
  }

  return {
    frontmatter,
    definition: extractSection("Definition"),
    extraction_guidance: extractSection("Extraction guidance"),
    examples: extractSection("Examples"),
    rawBody,
  };
}

/** The parts of a criterion file the editor and the refinement loop may change. */
export interface CriterionPatch {
  prompt?: string;
  /** Empty or undefined = leave the answer schema alone. */
  enumValues?: string[];
  definition?: string;
  extraction_guidance?: string;
  examples?: string;
}

const CANONICAL_SECTIONS = ["Definition", "Extraction guidance", "Examples"] as const;

/** One section's content: from after its heading line to the next "## " heading
 *  or the end of the file. Shared by the reader (extractSection) and the writer
 *  (sectionSpan) so the two can never disagree about where a section ends.
 *
 *  - `[ \t]*\r?\n` consumes only the heading line's OWN newline, so an empty
 *    section followed by a blank line captures "".
 *  - `^##\s` in the stop set handles an empty section followed IMMEDIATELY by
 *    the next heading ("## Extraction guidance\n## Protocol definitions"):
 *    without it the lazy match had to reach a "\n##", so it swallowed the next
 *    section, and saving guidance deleted it.
 *  - `\r?` everywhere: a CRLF file's headings did not match at all, so a save
 *    appended a second copy of the section and left the original in place. */
function sectionRegex(heading: string): RegExp {
  return new RegExp(
    `^##\\s+${heading}[ \\t]*\\r?\\n([\\s\\S]*?)(?=\\r?\\n##\\s|^##\\s|$(?![\\s\\S]))`,
    "m",
  );
}

/** Locate a section's content span in `body` (see sectionRegex). */
function sectionSpan(body: string, heading: string): { start: number; end: number } | null {
  const m = sectionRegex(heading).exec(body);
  if (!m) return null;
  const end = m.index + m[0].length;
  return { start: end - m[1].length, end };
}

/**
 * Apply an edit to a criterion file IN PLACE: only the frontmatter keys and the
 * sections named in `patch` — and only where the value actually differs — are
 * rewritten. Everything else (other frontmatter keys, a non-enum answer schema,
 * the title, sections this module does not know about) is kept byte for byte.
 *
 * This replaced rebuilding the file with buildCriterionMd, which writes five
 * frontmatter keys and three sections and therefore dropped everything else on
 * every save: polarity / eligibility_role / uses (aacv, malo), derivation
 * (rucam, t1d, lcn, acts), non-enum schemas, and every extra section. A save
 * that changes nothing now returns the input unchanged.
 *
 * Returns null when the file has no frontmatter; the caller decides what to do.
 * Throws when a frontmatter change is requested but the frontmatter does not
 * parse — rewriting it blind is how files were lost.
 */
export function patchCriterionMd(raw: string, patch: CriterionPatch): string | null {
  const m = /^(---\r?\n)([\s\S]*?)(\r?\n---\r?\n)([\s\S]*)$/.exec(raw);
  if (!m) return null;
  const [, open, fmText, close] = m;
  let fmOut = fmText;
  let body = m[4];
  // Write new text in the file's own line ending, and compare ignoring it: the
  // editor's textarea hands back LF whatever the file uses.
  const eol = /\r\n/.test(raw) ? "\r\n" : "\n";
  const lf = (t: string) => t.replace(/\r\n/g, "\n");

  // ── frontmatter ──────────────────────────────────────────────────────────
  const doc = parseDocument(fmText);
  const curPrompt = doc.errors.length ? undefined : doc.get("prompt");
  const curEnumNode = doc.errors.length ? undefined : doc.getIn(["answer_schema", "enum"], true);
  const curEnum = isSeq(curEnumNode) ? (curEnumNode.toJSON() as unknown[]).map(String) : null;

  const promptChanged = patch.prompt !== undefined && patch.prompt !== curPrompt;
  const enumChanged =
    patch.enumValues !== undefined &&
    patch.enumValues.length > 0 &&
    JSON.stringify(patch.enumValues) !== JSON.stringify(curEnum);

  if (promptChanged || enumChanged) {
    if (doc.errors.length) {
      throw new Error(`criterion frontmatter does not parse: ${doc.errors[0].message}`);
    }
    if (promptChanged) doc.set("prompt", patch.prompt);
    if (enumChanged) {
      const node = doc.createNode(patch.enumValues);
      // Keep the file's own style ([a, b] vs a block list).
      if (isSeq(node) && isSeq(curEnumNode)) node.flow = curEnumNode.flow;
      doc.setIn(["answer_schema", "enum"], node);
    }
    // lineWidth 0: never fold a long prompt onto an unindented second line
    // (that produced frontmatter that no longer parsed — see buildCriterionMd).
    fmOut = doc.toString({ lineWidth: 0, flowCollectionPadding: false }).replace(/\r?\n$/, "")
      .replace(/\r?\n/g, eol);
  }

  // ── sections ─────────────────────────────────────────────────────────────
  CANONICAL_SECTIONS.forEach((heading, i) => {
    const key = (["definition", "extraction_guidance", "examples"] as const)[i];
    const want = patch[key];
    if (want === undefined) return;
    const value = lf(want).trim().replace(/\n/g, eol);
    const span = sectionSpan(body, heading);
    if (span) {
      if (lf(body.slice(span.start, span.end)).trim() === lf(value)) return;
      // An empty section directly followed by the next heading has no newline
      // of its own before that heading; give the new text one.
      const tail = body.slice(span.end);
      const sep = /^##\s/.test(tail) ? eol : "";
      body = body.slice(0, span.start) + (value ? `${eol}${value}${eol}` : eol) + sep + tail;
      return;
    }
    if (!value) return; // nothing to add, and no empty heading either
    const block = `## ${heading}${eol}${eol}${value}${eol}`;
    // Insert before the next canonical section the file has; else append.
    for (const later of CANONICAL_SECTIONS.slice(i + 1)) {
      const at = new RegExp(`^##\\s+${later}[ \\t]*\\r?\\n`, "m").exec(body);
      if (at) {
        body = body.slice(0, at.index) + block + eol + body.slice(at.index);
        return;
      }
    }
    body = body.replace(/\s*$/, "") + (body.trim() ? eol + eol : "") + block;
  });

  return open + fmOut + close + body;
}

/**
 * Build a criterion markdown file from scratch. Frontmatter in the canonical
 * order: field_id, prompt, answer_schema:{enum}, cardinality, group.
 *
 * LOSSY when used on an existing file — it writes only those five keys and
 * three sections. To change an existing file use patchCriterionMd.
 */
export function buildCriterionMd(params: {
  field_id: string;
  prompt: string;
  enumValues: string[];
  cardinality?: string;
  group?: string;
  definition: string;
  extraction_guidance: string;
  examples: string;
}): string {
  const yamlLines = [
    `field_id: ${params.field_id}`,
    // lineWidth:0 disables the yaml serializer's default 80-col wrapping. Without
    // it, a prompt >~80 chars folds onto an UNINDENTED second line, producing
    // frontmatter that no longer parses — the criterion then silently drops out
    // of the compiled task, and the agent's write for it is rejected as
    // "unknown_field" (observed on alt_cause_explains after a UI edit).
    `prompt: ${stringifyYaml(params.prompt, { lineWidth: 0 }).trimEnd()}`,
    `answer_schema:`,
    `  enum:`,
    ...params.enumValues.map((v) => `    - ${v}`),
    `cardinality: ${params.cardinality ?? "one"}`,
    `group: ${params.group ?? ""}`,
  ];

  const sections: string[] = [
    `# Criterion: ${params.field_id}`,
    ``,
    `## Definition`,
    ``,
    params.definition || "",
    ``,
    `## Extraction guidance`,
    ``,
    params.extraction_guidance || "",
    ``,
    `## Examples`,
    ``,
    params.examples || "",
  ];

  return `---\n${yamlLines.join("\n")}\n---\n\n${sections.join("\n")}\n`;
}
