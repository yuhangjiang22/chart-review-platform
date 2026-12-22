// question-yaml — edit one question's field in a tier bundle IN PLACE.
//
// The adherence question bundles (references/questions/T*.yaml) carry long
// comments and hand-wrapped block scalars. Every write used to be
// `stringifyYaml(parse(file))`, which re-serialises the WHOLE file: editing one
// question's wording rewrote 120 lines of T0_eligibility.yaml (reproduced
// 2026-12-22) and dropped every comment, so a one-word edit made an unreviewable
// diff and changed bytes of questions nobody touched. Same defect, and same
// remedy, as criterion-md's patchCriterionMd: replace only the value that
// changed.

import { parseDocument, parse as parseYaml, isMap, isSeq, isScalar } from "yaml";

/** How a replacement value is written. A block literal when it can hold the
 *  text exactly; a double-quoted scalar (JSON escapes are valid YAML) otherwise. */
/** C0 controls (except tab and newline), DEL, NEL and the Unicode line/paragraph
 *  separators: a YAML block scalar cannot carry these verbatim. Checked by code
 *  point so this source file holds none of them itself. */
function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if ((c < 0x20 && c !== 0x09 && c !== 0x0a) || c === 0x7f || c === 0x85 || c === 0x2028 || c === 0x2029) return true;
  }
  return false;
}

function renderScalar(value: string, contentIndent: number): string {
  const lines = value.split("\n");
  const literalSafe = value.length > 0
    && !/^\s/.test(lines[0])                 // a leading space needs an indentation indicator
    && !value.endsWith("\n")                 // "|-" strips the final newline; keep it exact
    && !hasControlChar(value)
    && !/\r/.test(value);
  if (!literalSafe) return JSON.stringify(value);
  const pad = " ".repeat(contentIndent);
  return "|-\n" + lines.map((l) => (l.length ? pad + l : "")).join("\n");
}

/**
 * Return `raw` with the given fields of question `questionId` replaced, every
 * other byte untouched — or null when the question or a field cannot be located
 * as a plain scalar (the caller then falls back to re-serialising). A field
 * whose value is already equal is not touched, so an unchanged save is
 * byte-identical.
 */
export function patchQuestionYaml(
  raw: string, questionId: string, fields: Record<string, string | undefined>,
): string | null {
  let out = raw;
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    const doc = parseDocument(out);
    if (doc.errors.length) return null;
    const qs = doc.get("questions", true);
    if (!isSeq(qs)) return null;
    const q = qs.items.find((it) => isMap(it) && it.get("question_id") === questionId);
    if (!isMap(q)) return null;
    const node = q.get(key, true);
    if (!isScalar(node) || !node.range) return null;
    if (node.value === value) continue;
    const [start, end] = node.range;
    // Indent of the key this value belongs to ("    text:" or "  - text:").
    const lineStart = out.lastIndexOf("\n", start - 1) + 1;
    const keyIndent = /^(\s*(?:- )?)/.exec(out.slice(lineStart, start))![1].length;
    // A block scalar's range runs through its final newline; keep exactly one.
    const tail = /\n$/.test(out.slice(start, end)) ? "\n" : "";
    out = out.slice(0, start) + renderScalar(value, keyIndent + 2) + tail + out.slice(end);
  }
  // Never trust the splice blind: the result must parse to the original document
  // with exactly these fields changed.
  try {
    const before = parseYaml(raw) as { questions?: Array<Record<string, unknown>> };
    const after = parseYaml(out) as { questions?: Array<Record<string, unknown>> };
    const target = (before.questions ?? []).find((x) => x?.question_id === questionId);
    if (!target) return null;
    for (const [key, value] of Object.entries(fields)) if (value !== undefined) target[key] = value;
    if (JSON.stringify(before) !== JSON.stringify(after)) return null;
  } catch {
    return null;
  }
  return out;
}
