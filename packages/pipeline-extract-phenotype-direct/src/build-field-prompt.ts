import type { CompiledField } from "@chart-review/tasks";

/** A keyword-set hit as returned by mcp-core's prefetchKeywordHits. */
export interface PreRetrievedHit {
  term: string;
  filename: string;
  offset: number;
  snippet: string;
}

export interface PreRetrievedEvidence {
  keyword_sets_consulted?: string[];
  keyword_sets_missing?: string[];
  terms_searched?: number;
  total_hits?: number;
  hits?: PreRetrievedHit[];
  truncated?: boolean;
}

/** The system prompt is constant across fields within one patient so the
 *  provider-side prompt cache covers the prefix. All per-field content
 *  (criterion body + evidence + answer schema) lives in the user turn. */
export const FIELD_SYSTEM_PROMPT = [
  "You are a clinical chart-review extraction engine.",
  "You answer ONE criterion at a time. For each request you receive:",
  "  (1) the criterion definition and its allowed answer schema;",
  "  (2) a set of pre-retrieved note snippets found by keyword search;",
  "  (3) optional extra context the server has attached.",
  "",
  "Return a single JSON object matching this contract (and NOTHING else —",
  "no prose, no markdown fences):",
  "  {",
  '    "answer":         <value matching the criterion\'s answer_schema>,',
  '    "confidence":     "low" | "medium" | "high",',
  '    "rationale":      "<one sentence, <=240 chars>",',
  '    "evidence_quote": "<verbatim substring of ONE pre-retrieved snippet, or null>",',
  '    "evidence_filename": "<the snippet\'s filename, or null>"',
  "  }",
  "",
  "RULES",
  "- Answer only from the pre-retrieved snippets. Do NOT invent facts.",
  "- `evidence_quote` MUST be a verbatim substring of the snippet you cite",
  "  (the server will reject a non-substring quote). Keep it short — one",
  "  sentence or phrase, well under 300 characters.",
  "- If no snippet supports an answer, return the criterion's no_info /",
  "  absent value (per its answer_schema) and set `evidence_quote` to null;",
  "  rationale should name what you looked for and did not find.",
  "- `confidence` is high when a snippet states the fact explicitly;",
  "  medium when it is clearly implied; low when only weakly supported.",
  "- Output must be valid JSON. No markdown, no code fences, no commentary.",
].join("\n");

/** Render the criterion body + evidence into a user prompt for the LLM.
 *  Called once per field. The `criterionBody` is the raw markdown of the
 *  criterion file (frontmatter + prose) so the model sees both the YAML
 *  answer_schema and the extraction guidance; it is trimmed to a budget
 *  so very long criteria don't blow the context window. */
export function buildFieldPrompt(
  field: CompiledField,
  criterionBody: string,
  evidence: PreRetrievedEvidence | undefined,
  opts: { maxCriterionChars?: number; maxEvidenceHits?: number } = {},
): string {
  const maxCrit = opts.maxCriterionChars ?? 6000;
  const maxHits = opts.maxEvidenceHits ?? 30;

  const trimmedBody = criterionBody.length > maxCrit
    ? criterionBody.slice(0, maxCrit) + "\n\n[criterion truncated]"
    : criterionBody;

  const schemaLine = describeSchema(field);
  const hits = (evidence?.hits ?? []).slice(0, maxHits);
  const evidenceBlock = hits.length === 0
    ? "(no snippets returned by keyword search — answer from the criterion's no_info value)"
    : hits.map((h, i) => renderHit(i + 1, h)).join("\n\n");

  const parts = [
    `FIELD: ${field.id}`,
    `ANSWER SCHEMA: ${schemaLine}`,
    "",
    "CRITERION BODY (verbatim markdown):",
    "---",
    trimmedBody.trim(),
    "---",
    "",
    `PRE-RETRIEVED EVIDENCE (${hits.length} snippet${hits.length === 1 ? "" : "s"}):`,
    evidenceBlock,
    "",
    "Return ONE JSON object per the system contract. No prose, no fences.",
  ];
  return parts.join("\n");
}

function describeSchema(field: CompiledField): string {
  const s = field.answer_schema as { enum?: unknown[]; type?: unknown } | undefined;
  if (!s || typeof s !== "object") return "(none specified)";
  if (Array.isArray(s.enum)) {
    return `enum of ${(s.enum as unknown[]).map((v) => JSON.stringify(v)).join(" | ")}`;
  }
  if (typeof s.type === "string") return s.type;
  if (Array.isArray(s.type)) return (s.type as string[]).join(" | ");
  return JSON.stringify(s);
}

function renderHit(idx: number, h: PreRetrievedHit): string {
  const snippet = h.snippet.replace(/\s+/g, " ").trim();
  return `[${idx}] ${h.filename} (term="${h.term}", offset=${h.offset})\n    ${snippet}`;
}
