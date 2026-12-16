// Direct-LLM per-field phenotype extractor.
//
// For each leaf criterion in the rubric:
//   1. Call mcp-core's readCriterionTool(session, {field_id}) — gives us
//      the criterion markdown AND pre-retrieved keyword-set evidence, AND
//      marks the field as "read" so setFieldAssessment's read-criterion
//      gate passes later.
//   2. Build a scoped prompt (system constant + per-field user turn) and
//      call callLlm. One JSON object out.
//   3. Parse the JSON. Verify the model's evidence_quote is a real
//      substring of the claimed note (exact or fuzzy). If verification
//      fails, drop the evidence rows but keep the answer — no doom loop.
//   4. Commit via setFieldAssessment. The write runs through applyUiAction,
//      which keeps every existing gate: faithfulness, numeric-citation,
//      derived-field, enum-normalization, assignment.
// Finally call setReviewStatus to mark the review complete.
//
// Writes land under the ambient reviewsRoot set by the caller (the run's
// scratchRoot via withReviewsRoot in runs.ts). The outer promote step
// turns scratch review_state into the per-agent agent_1.json — same path
// the agent loop uses.

import fs from "node:fs";
import path from "node:path";
import {
  readCriterionTool,
  setFieldAssessment,
  setReviewStatus,
  type McpSession,
} from "@chart-review/mcp-core";
import { callLlm, type LlmMode, type LlmUsage } from "@chart-review/pipeline-extract-ner";
import type { CompiledTask, CompiledField } from "@chart-review/tasks";
import {
  FIELD_SYSTEM_PROMPT,
  buildFieldPrompt,
  type PreRetrievedEvidence,
} from "./build-field-prompt.js";
import { parseFieldAnswer } from "./parse-field-answer.js";
import { verifyEvidence } from "./verify-evidence.js";

export interface DirectFieldExtractOpts {
  patientId: string;
  task: CompiledTask;
  sessionId: string;
  /** Provider endpoint + transport selector; matches NER's shape so the
   *  same resolveModelEndpoint() output feeds either driver. */
  baseUrl: string;
  apiKey: string;
  model: string;
  mode?: LlmMode;
  /** Max output tokens per field call. Field answers are small (one JSON
   *  object with a short rationale + quote); 1024 is more than enough. */
  maxTokensPerField?: number;
  /** Where to append one transcript line per field so the existing per-agent
   *  log poll shows progress. Optional — tests skip it. */
  transcriptPath?: string;
}

export interface DirectFieldExtractResult {
  ok: boolean;
  fields_written: number;
  fields_errored: number;
  /** Per-field failure diagnostics (write refused, LLM parse failure,
   *  LLM transport error). Never longer than fields_errored. */
  errors: Array<{ field_id: string; reason: string }>;
  /** Rough cost estimate in USD (vLLM/openrouter cost is near-zero but
   *  we tally it for parity with the agent loop's accounting). */
  estimated_cost_usd: number;
  /** Set when a top-level failure aborted the loop early. Per-field
   *  failures live in `errors` and do NOT set this. */
  error?: string;
}

export async function extractFieldsDirect(
  opts: DirectFieldExtractOpts,
): Promise<DirectFieldExtractResult> {
  const session: McpSession = {
    patientId: opts.patientId,
    task: opts.task,
    sessionId: opts.sessionId,
  };
  const endpoint = {
    baseUrl: opts.baseUrl,
    apiKey: opts.apiKey,
    model: opts.model,
    mode: opts.mode ?? "openrouter",
  } as const;
  const maxTokens = opts.maxTokensPerField ?? 1024;
  const transcriptFp = opts.transcriptPath;
  if (transcriptFp) {
    try { fs.mkdirSync(path.dirname(transcriptFp), { recursive: true }); } catch { /* ignore */ }
  }
  const emit = (line: Record<string, unknown>) => {
    if (!transcriptFp) return;
    try {
      fs.appendFileSync(
        transcriptFp,
        JSON.stringify({ ts: new Date().toISOString(), ...line }) + "\n",
      );
    } catch { /* transcript is best-effort */ }
  };

  const fields = extractableFields(opts.task);
  emit({ type: "text", text: `phenotype-direct: ${fields.length} field(s) to extract for ${opts.patientId}` });

  let written = 0;
  let errored = 0;
  const errors: Array<{ field_id: string; reason: string }> = [];
  const usageTotal: LlmUsage = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 };

  for (const field of fields) {
    try {
      const outcome = await extractOneField({ session, field, endpoint, maxTokens });
      if (outcome.usage) {
        usageTotal.input_tokens = (usageTotal.input_tokens ?? 0) + (outcome.usage.input_tokens ?? 0);
        usageTotal.cached_input_tokens = (usageTotal.cached_input_tokens ?? 0) + (outcome.usage.cached_input_tokens ?? 0);
        usageTotal.output_tokens = (usageTotal.output_tokens ?? 0) + (outcome.usage.output_tokens ?? 0);
      }
      if (outcome.ok) {
        written++;
        emit({
          type: "text",
          text: `field ${field.id}: wrote answer=${JSON.stringify(outcome.answer)} confidence=${outcome.confidence ?? "?"} evidence=${outcome.evidence_mode}`,
        });
      } else {
        errored++;
        errors.push({ field_id: field.id, reason: outcome.reason });
        emit({
          type: "text",
          text: `field ${field.id}: ERROR ${outcome.reason}`,
        });
      }
    } catch (e) {
      errored++;
      const reason = (e as Error).message ?? String(e);
      errors.push({ field_id: field.id, reason });
      emit({ type: "text", text: `field ${field.id}: THROW ${reason}` });
    }
  }

  // After drafts: mark review complete. If the commit-gate rejects because
  // some leaf was not drafted, that's useful signal — surface it in the
  // transcript but don't fail the run (the drafts we wrote are still real).
  if (written > 0) {
    try {
      const res = await setReviewStatus(session);
      const body = safeJsonParse(res.content?.[0]?.text);
      if (body?.ok) {
        emit({ type: "text", text: "set_review_status: complete" });
      } else {
        emit({
          type: "text",
          text: `set_review_status refused: ${body?.error_code ?? "?"} — ${body?.message ?? "?"}`,
        });
      }
    } catch (e) {
      emit({ type: "text", text: `set_review_status threw: ${(e as Error).message}` });
    }
  }

  // vLLM / local Qwen is effectively free, but keep a nominal estimate so
  // the cost column isn't permanently zero — $2 in / $10 out per M tokens.
  const inT = usageTotal.input_tokens ?? 0;
  const cachedT = usageTotal.cached_input_tokens ?? 0;
  const outT = usageTotal.output_tokens ?? 0;
  const estimated_cost_usd = ((inT - cachedT) * 2 + cachedT * 0.5 + outT * 10) / 1e6;

  return {
    ok: errored === 0,
    fields_written: written,
    fields_errored: errored,
    errors,
    estimated_cost_usd,
  };
}

/** The set of criterion fields a direct run should extract. Derived fields
 *  are computed by the platform from their component leaves and must NOT be
 *  set directly — same rule the agent path enforces via list_criteria's
 *  filter. */
function extractableFields(task: CompiledTask): CompiledField[] {
  return (task.fields ?? []).filter((f) => !f.derivation);
}

interface OneFieldOk {
  ok: true;
  answer: unknown;
  confidence?: string;
  evidence_mode: "exact" | "fuzzy" | "dropped" | "none";
  usage?: LlmUsage;
}
interface OneFieldErr {
  ok: false;
  reason: string;
  usage?: LlmUsage;
}
type OneFieldOutcome = OneFieldOk | OneFieldErr;

async function extractOneField(params: {
  session: McpSession;
  field: CompiledField;
  endpoint: { baseUrl: string; apiKey: string; model: string; mode: LlmMode };
  maxTokens: number;
}): Promise<OneFieldOutcome> {
  const { session, field, endpoint, maxTokens } = params;

  // ── 1. criterion + pre-retrieved evidence ────────────────────────
  const critRes = await readCriterionTool(session, { field_id: field.id });
  const critBody = safeJsonParse(critRes.content?.[0]?.text);
  if (!critBody?.ok) {
    return { ok: false, reason: `read_criterion failed: ${critBody?.error ?? "unknown"}` };
  }
  const criterionBody = String(critBody.content ?? "");
  const evidence = (critBody.pre_retrieved_evidence ?? undefined) as PreRetrievedEvidence | undefined;

  // ── 2. LLM call ──────────────────────────────────────────────────
  const userPrompt = buildFieldPrompt(field, criterionBody, evidence);
  let llmOut: { text: string; usage?: LlmUsage };
  try {
    llmOut = await callLlm(endpoint, FIELD_SYSTEM_PROMPT, userPrompt, maxTokens);
  } catch (e) {
    return { ok: false, reason: `LLM call failed: ${(e as Error).message}` };
  }

  const parsed = parseFieldAnswer(llmOut.text);
  if (!parsed) {
    return {
      ok: false,
      reason: `LLM output did not parse as JSON answer (len=${llmOut.text.length})`,
      usage: llmOut.usage,
    };
  }

  // ── 3. verify evidence_quote ──────────────────────────────────────
  let evidenceMode: OneFieldOk["evidence_mode"] = "none";
  const evidenceArr: Array<Record<string, unknown>> = [];
  let noteIdForTopLevel: string | undefined;
  let verbatimForTopLevel: string | undefined;
  let startForTopLevel: number | undefined;
  let endForTopLevel: number | undefined;

  if (parsed.evidence_quote && parsed.evidence_filename) {
    const v = verifyEvidence({
      patientId: session.patientId,
      filename: parsed.evidence_filename,
      quote: parsed.evidence_quote,
    });
    if (v) {
      evidenceMode = v.match_mode;
      const noteId = v.filename.replace(/\.txt$/, "");
      evidenceArr.push({
        source: "note",
        note_id: noteId,
        verbatim_quote: v.verbatim_quote,
        span_offsets: [v.start_offset, v.end_offset],
      });
      noteIdForTopLevel = noteId;
      verbatimForTopLevel = v.verbatim_quote;
      startForTopLevel = v.start_offset;
      endForTopLevel = v.end_offset;
    } else {
      evidenceMode = "dropped";
    }
  }

  // ── 4. commit via setFieldAssessment ─────────────────────────────
  const payload: Record<string, unknown> = {
    field_id: field.id,
    answer: parsed.answer,
    ...(parsed.confidence ? { confidence: parsed.confidence } : {}),
    ...(parsed.rationale ? { rationale: parsed.rationale } : {}),
    ...(evidenceArr.length > 0 ? { evidence: evidenceArr } : {}),
    // Top-level mirror of the first evidence row — some parts of mcp-core
    // (numeric-citation gate, audit summary) reach for these fields.
    ...(noteIdForTopLevel ? { note_id: noteIdForTopLevel } : {}),
    ...(verbatimForTopLevel ? { verbatim_quote: verbatimForTopLevel } : {}),
    ...(startForTopLevel !== undefined && endForTopLevel !== undefined
      ? { span_offsets: [startForTopLevel, endForTopLevel] }
      : {}),
  };
  const writeRes = await setFieldAssessment(session, payload as any);
  const writeBody = safeJsonParse(writeRes.content?.[0]?.text);
  if (!writeBody?.ok) {
    return {
      ok: false,
      reason: `set_field_assessment refused: ${writeBody?.error_code ?? "?"} ${writeBody?.message ?? ""}`.trim(),
      usage: llmOut.usage,
    };
  }

  return {
    ok: true,
    answer: parsed.answer,
    confidence: parsed.confidence,
    evidence_mode: evidenceMode,
    usage: llmOut.usage,
  };
}

function safeJsonParse(s: unknown): any {
  if (typeof s !== "string") return null;
  try { return JSON.parse(s); } catch { return null; }
}
