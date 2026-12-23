// Transport-neutral MCP handlers for adherence tasks.
//
// Adherence has its own write surface (parallel to set_field_assessment
// for phenotype and set_span_label for NER). The agent commits one
// QuestionAnswer per question via `set_question_answer`; after the agent
// loop completes the platform runs the deterministic rule engine over the
// collected answers to produce rule_verdicts (no LLM judge in concur's MVP).
//
// Storage shape (in ReviewState, union-shaped review_state.json):
//   question_answers?: QuestionAnswer[]   ← written here, one per question
//   rule_verdicts?:    RuleVerdict[]       ← written by the post-agent pass
//   task_kind:         "adherence"
//   validated_questions?: string[]         ← reviewer-only, agent never touches
//   validated_rules?:     string[]         ← reviewer-only, agent never touches
//
// These handlers REUSE concur's McpSession / CallToolResult types and its
// note/structured-data readers. The stdio server (mcp-server-stdio) wraps
// them for the deepagents subprocess; they are gated to adherence runs there.
//
// Faithfulness: set_question_answer routes every NOTE evidence quote through
// @chart-review/faithfulness `verifyEvidence` — the same gate the phenotype
// set_field_assessment uses (concur CLAUDE.md gotcha #3). A genuinely-absent
// quote rejects the write (recoverable {ok:false} result with a
// find_quote_offsets hint); a real quote at the wrong offsets is accepted
// with corrected offsets written back onto the stored evidence.
//
// Verifier DEFERRED (MVP): the answer is stored with verifier_status:"no_check".
// No OMOP cross-check, no contradiction warning (the riskiest v2 sub-piece).

import { z } from "zod";
import type { CompiledTask } from "@chart-review/tasks";
import type { QuestionAnswer } from "@chart-review/platform-types";
import { loadOrCreate, writeReviewState } from "@chart-review/domain-review";
import type { ReviewState } from "@chart-review/domain-review";
import { verifyEvidence } from "@chart-review/faithfulness";
import { readStructured, readAnchors, patientIndexDate } from "@chart-review/patients";
import {
  loadAdherenceSkill,
  type AdherenceSkill,
  type QuestionDefinition,
} from "@chart-review/pipeline-extract-adherence";
import {
  compileRule, deriveWorstControlLevel, type RuleDefinition,
} from "@chart-review/rule-engine";

/** CallToolResult shape mirrored from the MCP spec (same shape mcp-core uses). */
export type CallToolResult = {
  isError?: boolean;
  content: Array<{ type: "text"; text: string }>;
};

/** Per-(patient, task) session context — same shape as mcp-core's McpSession. */
export interface AdherenceMcpSession {
  patientId: string;
  task: CompiledTask;
  sessionId: string;
}

// Cache the skill load — questions/rules YAML is stable for the run.
const _skillCache = new Map<string, AdherenceSkill>();
function getSkill(taskId: string): AdherenceSkill {
  let s = _skillCache.get(taskId);
  if (!s) { s = loadAdherenceSkill(taskId); _skillCache.set(taskId, s); }
  return s;
}

function ok(payload: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify({ ok: true, ...payload }) }] };
}
function err(message: string, extras: Record<string, unknown> = {}): CallToolResult {
  // Return as a NORMAL (non-isError) result. With isError:true,
  // langchain-mcp-adapters raises a ToolException that deepagents'
  // middleware re-raises — crashing the whole run instead of letting the
  // model read {ok:false,...} and retry (mirrors mcp-core's runAction).
  return {
    content: [{ type: "text", text: JSON.stringify({ ok: false, error: message, ...extras }) }],
  };
}

function findQuestion(skill: AdherenceSkill, qid: string): QuestionDefinition | null {
  for (const [, list] of skill.questions_by_tier) {
    const q = list.find((x) => x.question_id === qid);
    if (q) return q;
  }
  return null;
}

/** Verify one evidence array: OMOP rows pass through; note quotes go
 *  through the faithfulness gate (absent quote → error string; real quote
 *  at wrong offsets → corrected offsets). Returns the verified list or
 *  an error message. */
function verifyAnswerEvidence(
  patientId: string,
  evidence: Array<z.infer<typeof evidenceSchema>>,
): { ok: true; verified: NonNullable<QuestionAnswer["evidence"]> } | { ok: false; error: string } {
  const verified: NonNullable<QuestionAnswer["evidence"]> = [];
  for (const ev of evidence) {
    if ((ev as { source?: string }).source === "omop") {
      const o = ev as { table: string; row_id?: string; concept_id?: number; concept_name?: string };
      verified.push({ source: "omop", table: o.table, row_id: o.row_id, concept_id: o.concept_id, concept_name: o.concept_name });
      continue;
    }
    const n = ev as { note_id: string; quote: string; start?: number | null; end?: number | null };
    const start = n.start ?? 0;
    const end = n.end ?? (start + (n.quote?.length ?? 0));
    const result = verifyEvidence(patientId, {
      source: "note", note_id: n.note_id, span_offsets: [start, end], verbatim_quote: n.quote,
    });
    if (result.status === "fail") {
      return { ok: false, error: `faithfulness check failed for evidence in note '${n.note_id}': ${result.detail ?? "quote not found"}` };
    }
    const [cs, ce] = result.corrected_offsets ?? [start, end];
    verified.push({ source: "note", note_id: n.note_id, quote: n.quote, start: cs, end: ce });
  }
  return { ok: true, verified };
}

// ── list_questions(tier?) ─────────────────────────────────────────────

export const listQuestionsArgsSchema = z.object({
  tier: z.number().int().nonnegative().optional(),
});
export type ListQuestionsArgs = z.infer<typeof listQuestionsArgsSchema>;

export async function listQuestions(
  session: AdherenceMcpSession,
  args: ListQuestionsArgs,
): Promise<CallToolResult> {
  try {
    const skill = getSkill(session.task.task_id);
    const tiers = [...skill.questions_by_tier.keys()].sort((a, b) => a - b);
    const questions: Array<{
      question_id: string; tier: number; text: string;
      answer_schema?: unknown; depends_on?: string[]; retrieval_hints?: string;
      event_scoped?: boolean;
    }> = [];
    for (const t of tiers) {
      if (args.tier !== undefined && t !== args.tier) continue;
      for (const q of skill.questions_by_tier.get(t) ?? []) {
        questions.push({
          question_id: q.question_id,
          tier: q.tier,
          text: q.text,
          answer_schema: q.answer_schema,
          depends_on: q.depends_on,
          retrieval_hints: q.retrieval_hints,
          // True → this question describes ONE EVENT, not the window. Commit it
          // through set_event_answer, once per event; set_question_answer
          // rejects it.
          ...(q.event_scoped ? { event_scoped: true } : {}),
        });
      }
    }
    return ok({ count: questions.length, questions });
  } catch (e) {
    return err(`failed to load skill: ${(e as Error).message}`);
  }
}

// ── read_question(question_id) ────────────────────────────────────────

export const readQuestionArgsSchema = z.object({
  question_id: z.string(),
});
export type ReadQuestionArgs = z.infer<typeof readQuestionArgsSchema>;

export async function readQuestion(
  session: AdherenceMcpSession,
  args: ReadQuestionArgs,
): Promise<CallToolResult> {
  try {
    const skill = getSkill(session.task.task_id);
    const q = findQuestion(skill, args.question_id);
    if (q) return ok({ question: q });
    return err(`question_id '${args.question_id}' not found`);
  } catch (e) {
    return err(`failed to load skill: ${(e as Error).message}`);
  }
}

// ── set_question_answer ───────────────────────────────────────────────

// Evidence is EITHER a NOTE quote (faithfulness-checked) OR an OMOP structured
// row (source:"omop", table [+ row_id]). Answers determined from a structured
// lookup must cite the row, not a note (enforced below for foundation-backed
// questions). Try the omop shape first so a source:"omop" item isn't misread.
const noteEvidenceSchema = z.object({
  source: z.literal("note").optional(),
  note_id: z.string(),
  quote: z.string(),
  // `.nullish()`: agents pass explicit null for offsets they didn't compute.
  start: z.number().int().nonnegative().nullish(),
  end: z.number().int().nonnegative().nullish(),
});
const omopEvidenceSchema = z.object({
  source: z.literal("omop"),
  table: z.string(),
  row_id: z.union([z.string(), z.number()]).nullish().transform((v) => (v == null ? undefined : String(v))),
  concept_id: z.number().optional(),
  concept_name: z.string().optional(),
});
export const evidenceSchema = z.union([omopEvidenceSchema, noteEvidenceSchema]);

export const setQuestionAnswerArgsSchema = z.object({
  question_id: z.string(),
  // Loose schema — the question's own answer_schema constrains the
  // concrete type; the handler coerces with the question's typing rules.
  answer: z.union([z.string(), z.number(), z.boolean(), z.null()]),
  confidence: z.number().min(0).max(1).optional(),
  evidence: z.array(evidenceSchema).optional(),
  // REQUIRED: the stated justification is the unit a reasoning-evaluation study
  // scores. Optional, the agent skips it under load and the gap is unfillable
  // without re-running the cohort.
  reasoning: z.string().trim().min(1, "reasoning is required — state why this answer follows from the evidence"),
});
export type SetQuestionAnswerArgs = z.infer<typeof setQuestionAnswerArgsSchema>;

/** UNANSWERABLE is the agent passing null — "I looked and could not determine
 *  it". A non-null value the schema does not admit is a different thing: a
 *  MISTAKE, usually a wrong question_id or a free-text answer to a closed
 *  question. Collapsing the second into the first stored a mistake as a
 *  finding and told the agent it had succeeded, so it never corrected itself.
 *  `reject` carries the reason back to the write path, which refuses the call. */
type Coerced =
  | { ok: true; value: QuestionAnswer["answer"] }
  | { ok: false; reject: string };

function coerce(raw: unknown, q: QuestionDefinition): Coerced {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  const s = q.answer_schema;
  if (!s) return { ok: true, value: raw as QuestionAnswer["answer"] };
  if (s.type === "boolean" && typeof raw !== "boolean") {
    if (raw === "true" || raw === 1) return { ok: true, value: true };
    if (raw === "false" || raw === 0) return { ok: true, value: false };
    return { ok: false, reject: `expects true or false, got ${JSON.stringify(raw)}` };
  }
  if (s.type === "number" && typeof raw !== "number") {
    const n = Number(raw);
    if (Number.isFinite(n)) return { ok: true, value: n };
    return {
      ok: false,
      reject: `expects a number, got ${JSON.stringify(raw)}. Pass null if the chart does not support a value.`,
    };
  }
  // YES/NO-PLUS-A-THIRD-OUTCOME ENUMS: MATCH ACROSS THE JSON TYPE, NOT ONLY WITHIN IT.
  //
  // A question whose enum is true/false plus a third value ("not_applicable",
  // "unclear") is a boolean question to the model, which sends a JSON boolean —
  // but whether the enum's own members are booleans or the strings "true"/"false"
  // is decided by whether the rubric author quoted them in YAML. The two spell
  // the same clinical answer and the agent cannot see which it got.
  //
  // Live case (asthma-adherence T1-SABAOveruse, 2026-10-14, 30 real patients):
  // enum ["true", "false", "not_applicable"], quoted. Every patient whose answer
  // was "false" failed here. The agent retried up to six times, narrated that it
  // was "passing the string", sent the boolean again, and finally stored null or
  // not_applicable — turning a reviewed negative into missing data in the one
  // rule that depends on that distinction. The unquoted spelling (lung MT0a/MT1/
  // ..., psma PC0b/..., crc A16) has the same hole facing the other way.
  //
  // So: before rejecting, look for an enum member with the same text. Exactly one
  // match is a spelling difference, not a mistake — store the member as the
  // rubric spells it. An out-of-enum value still rejects, which is the guard the
  // test file above this one exists to protect.
  if (s.enum && !s.enum.includes(raw as string | number | boolean)
      && (typeof raw === "string" || typeof raw === "boolean" || typeof raw === "number")) {
    const same = s.enum.filter((e) => String(e) === String(raw));
    if (same.length === 1) return { ok: true, value: same[0] as QuestionAnswer["answer"] };
  }
  if (s.enum && !s.enum.includes(raw as string | number | boolean)) {
    return {
      ok: false,
      reject: `${JSON.stringify(raw)} is not one of its permitted values [${s.enum.join(", ")}]. ` +
        `Check you are using the right question_id; pass null if the chart does not support any of them.`,
    };
  }
  if (typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean") {
    return { ok: true, value: raw };
  }
  return { ok: false, reject: `cannot accept a value of type ${typeof raw}` };
}

/** Event-answer path: same coercion, but this call site builds an array and has
 *  its own rejection pass, so a refusal surfaces there. */
function coerceOrNull(raw: unknown, q: QuestionDefinition): QuestionAnswer["answer"] {
  const c = coerce(raw, q);
  return c.ok ? c.value : null;
}

/** The three write-path guards, shared by BOTH write paths.
 *
 *  They lived inline in `setQuestionAnswer` and nowhere else, which made them
 *  routable-around: `mergedAnswers` writes patient answers first and event
 *  answers second, so an event answer SHADOWS the period answer for any question
 *  that is not `event_scoped`; `eventQuestionScope` admits everything in
 *  `supporting_questions`; and `expandEventWorklist` seeds a real `<rule>@window`
 *  event for every anchor-free rule. So every period question of every period
 *  rule was addressable through `set_event_answer`, where none of these ran and
 *  the write returned ok:true. Measured on patient_fake_asthma_01, the same three
 *  claims each guard refuses were accepted through that route, and two verdicts
 *  moved: a real care gap became EXCLUDED, and an attribution moved from
 *  DOCUMENTATION_GAP to GUIDELINE_DEVIATION. That is what eb7d1359 and 9c353af6
 *  were written to stop, so the guards now live in one place and both paths call
 *  it. Returns a CallToolResult to REJECT the write, or null to allow it. */
function writeGuards(opts: {
  patientId: string;
  state: ReviewState;
  questionId: string;
  coerced: QuestionAnswer["answer"];
  evidence?: unknown[];
  /** Answers being committed in the SAME call. `set_event_answer` takes an
   *  array, so without this a caller could pair a contradiction across two
   *  entries of one call and neither would see the other. */
  inFlight?: QuestionAnswer[];
  /** Skip the anchor floor. Set for HUMAN reviewers only (checkReviewerAnswer):
   *  the floor exists to stop an agent contradicting the structured data, but
   *  the reviewer is the reference standard and may judge that an ETL-counted
   *  exacerbation does not qualify — and has no way to cite a note for an
   *  extra one, which the floor's excess arm demands. */
  skipAnchorFloor?: boolean;
}): CallToolResult | null {
  // ANCHOR FLOOR (BLOCKING, and deliberately so — see the note on the OMOP
  // provenance gate in setQuestionAnswer for why this one blocks where that one
  // does not).
  //
  // A count the ETL derives deterministically is a FLOOR the answer may exceed
  // but not fall below. The ETL cannot see everything — 85% of asthma ED visits
  // carry no OCS row because ED-administered steroids never reach
  // drug_exposure, and a burst can be documented only in a telephone note — so
  // the agent reading notes is real value and must be able to add to the count.
  // What it must not do is contradict what the structured data proves.
  //
  // Caught on a live run: the agent answered T1-ExacerbationsCount = 2 with the
  // reasoning "March 2025 OCS burst and the 2025-11-15 ED/OCS episode", but the
  // March burst fell 33 days BEFORE the 12-month window opened. The anchor list
  // said 1. Nothing compared them, the count crossed the >= 2 persistent-asthma
  // threshold, and a human validated it. The rubric's own retrieval hint tells
  // the agent to "PREFER THE PRECOMPUTED COUNT" from a structured row that this
  // corpus does not contain, so it fell through to counting dates by hand every
  // time.
  //
  // Blocking is safe here in a way the OMOP-provenance reject was not: that gate
  // demanded something the agent often could not supply, so it retried and then
  // nulled the answer to escape. This one names the exact dates and says what to
  // do, and nulling is refused too when the structured data proves an event.
  // A DATE ANSWER MUST BE A DATE, AND MUST BE INSIDE THE WINDOW ITS RULE NAMES.
  //
  // R-T1-SpirometryWithin24mo is named for a 24-month window, its description
  // says "within the past 24 months", and its verdict is
  // `T1-SpirometryDate is present` over an `answer_schema` of bare
  // `type: string`. So nothing anywhere checked either half: any string at all
  // scored CONCORDANT. Measured over the stored corpus, 3 of 25 non-null answers
  // (12%) were spurious — two spirometry dates outside the window, the furthest
  // 2224 days (6.1 years) before index, and one answer that was not a date at
  // all ("well_controlled"). Direction: OVERSTATES care quality.
  //
  // Checked here rather than in the rule (study lead, 2026-09-03) because the
  // expression language has no date arithmetic — "within 24 months" cannot be
  // written as a rule at all. Same shape as the referral applicability check
  // below: the judgment stays with the extractor, and only a flat contradiction
  // of the question's own definition is refused.
  //
  // Blocking is safe: the agent always has a correct alternative. "No spirometry
  // in the window" is answered NULL, which the rule reads as non-concordant (or
  // censored, on a chart too short to see 24 months). The message says so, so
  // this cannot become the kind of gate an agent escapes by guessing.
  const DATE_WINDOW_DAYS: Record<string, number> = {
    // 730 days mirrors control_concordance.yaml's own censoring gate for this
    // rule (`_days_observed_before_index < 730`); the two must agree or a
    // patient could be censored for a window this check would have accepted.
    "T1-SpirometryDate": 730,
  };
  const windowDays = DATE_WINDOW_DAYS[opts.questionId];
  if (windowDays !== undefined && opts.coerced !== null) {
    // Whether the answer is a date at all needs no index date, so it is checked
    // first and always.
    const raw = String(opts.coerced);
    const iso = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : null;
    const asDate = iso ? new Date(`${iso}T00:00:00Z`) : null;
    if (!asDate || Number.isNaN(asDate.getTime())) {
      return err(
        `'${raw}' is not a date. Answer this question with an ISO date `
        + "(YYYY-MM-DD), or null if no spirometry is documented in the window.",
        { error_code: "not_a_date", question_id: opts.questionId },
      );
    }
    const idx = patientIndexDate(opts.patientId);
    // The WINDOW check is silent when the corpus carries no index_date
    // (hand-authored fixtures): absent information is not evidence of a bad
    // answer.
    if (idx) {
      const days = Math.round(
        (new Date(`${idx}T00:00:00Z`).getTime() - asDate.getTime()) / 86_400_000,
      );
      if (days < 0 || days > windowDays) {
        return err(
          `${raw} is ${days < 0 ? `${-days} days AFTER` : `${days} days before`} the index date `
          + `(${idx}), outside this question's ${windowDays}-day window. A spirometry outside `
          + "the window does not satisfy the requirement — answer null if none is documented "
          + "INSIDE it, and the platform will record that correctly.",
          {
            error_code: "date_outside_window",
            days_before_index: days, window_days: windowDays, index_date: idx,
          },
        );
      }
    }
  }

  const ANCHOR_FLOOR: Record<string, string> = {
    "T1-ExacerbationsCount": "exacerbations",
  };
  const floorList = opts.skipAnchorFloor ? undefined : ANCHOR_FLOOR[opts.questionId];
  if (floorList) {
    let anchors: Array<{ date?: string }> = [];
    try {
      anchors = ((readAnchors(opts.patientId)[floorList] ?? []) as Array<{ date?: string }>);
    } catch { /* no anchors on disk → no floor to enforce */ }
    const floor = anchors.length;
    const dates = anchors.map((a) => a.date).filter(Boolean).join(", ");
    const committed = typeof opts.coerced === "number" ? opts.coerced : null;
    if (floor > 0 && opts.coerced === null) {
      return err(
        `the structured data documents ${floor} ${floorList} in the window (${dates}), `
        + "so this cannot be answered null",
        { error_code: "below_anchor_floor", anchor_count: floor, anchor_dates: dates },
      );
    }
    if (committed !== null && committed < floor) {
      return err(
        `${committed} is below what the structured data proves: ${floor} ${floorList} `
        + `in the window (${dates}). Re-count, or raise the answer to at least ${floor}.`,
        { error_code: "below_anchor_floor", anchor_count: floor, anchor_dates: dates },
      );
    }
    if (committed !== null && committed > floor) {
      // Every event beyond the structured ones has to come from the notes. An
      // OMOP row cannot justify the excess: if it qualified and fell inside the
      // window, the ETL would already have counted it — so an extra backed only
      // by OMOP evidence means a row that is out of window or does not qualify,
      // which is exactly the error this catches.
      const hasNote = (opts.evidence ?? []).some(
        (e) => ((e as { source?: string }).source ?? "note") === "note",
      );
      if (!hasNote) {
        return err(
          `${committed} exceeds the ${floor} ${floorList} in the structured data (${dates}), `
          + "so the extra one(s) must be documented in the NOTES — cite the note text for each. "
          + "An OMOP row cannot justify the excess: a qualifying in-window row would already "
          + "be counted, so one that is not counted is out of window or does not qualify.",
          { error_code: "unsupported_excess", anchor_count: floor, anchor_dates: dates },
        );
      }
    }
  }
  // "NOT INDICATED" IS AN APPLICABILITY CLAIM, AND IT IS CHECKABLE.
  //
  // R-T2-SpecialtyReferralWhenIndicated takes applicability from this answer
  // alone (`excluded_if: T2-SpecialtyReferral == "not_indicated"`), while its
  // description defines indication as "not well controlled OR Step 4+". So a
  // single word from the extractor drops the patient out of the denominator and
  // nothing objects — including for a patient whose own per-event control levels
  // make them very_poorly_controlled. The bias runs UPWARD (a missed care gap),
  // opposite to most of what this audit found.
  //
  // Checked rather than re-gated (study lead, 2026-08-28): the Step 4+ arm has no
  // patient-level derived value, so moving applicability into the rule would
  // narrow the requirement. This leaves the judgment with the extractor and
  // refuses only the flat contradiction — the control level says indicated, the
  // answer says not indicated.
  //
  // Silent when the control level is not yet establishable (no event carries one
  // — the agent may answer this before working the event list). That ordering
  // gap is why the batch runner ALSO warns after its final pass, when every
  // event is in.
  if (opts.questionId === "T2-SpecialtyReferral" && opts.coerced === "not_indicated") {
    const worst = deriveWorstControlLevel(opts.state.rule_events ?? []);
    if (worst && worst !== "well_controlled" && worst !== "undetermined") {
      return err(
        `this patient's own per-event control levels make them ${worst}, so specialty `
        + "referral IS indicated — \"not_indicated\" only applies to a patient who is well "
        + "controlled at every visit AND below Step 4 (Step 3 at ages 2-4). Answer \"not_referred\" if no "
        + "referral is documented.",
        { error_code: "contradicts_control_level", worst_control_level: worst },
      );
    }
  }

  // "NOT APPLICABLE" MEANS THE PREMISE DOES NOT HOLD, NOT THAT THE RULE DOES NOT.
  //
  // T2-ContraindicationDocumented asks: "IF the patient is NOT on a controller
  // that matches step therapy, is a contraindication or refusal documented?" So
  // not_applicable means "the patient IS on one — there is no gap to explain",
  // which normally sits beside a CONCORDANT controller verdict.
  //
  // Measured across 33 real patients, 5 of them (15%) committed not_applicable
  // while ALSO answering that no controller was prescribed — the agent saying "no
  // controller" and "the no-controller question does not apply" at the same time.
  // The engine resolved the contradiction silently as DOCUMENTATION_GAP, so a
  // sixth of that rule's documentation gaps rest on a self-contradictory answer,
  // and any real patient_refusal among them is filed as the clinician's omission
  // instead — the opposite clinical reading.
  //
  // Refused rather than reinterpreted. Treating it as EXCLUDED (the other obvious
  // handling) would drop patients who genuinely have no controller out of the
  // denominator, which is the upward bias this audit has been closing elsewhere.
  //
  // Reads events first — T1-ControllerPrescribed is event-scoped — then a legacy
  // period-level answer, which is where the measured contradictions live (71
  // stored states predate the question becoming event-scoped). `inFlight` closes
  // the last hole: set_event_answer takes an ARRAY, so both halves of the
  // contradiction can arrive in one call, where neither is on disk yet for the
  // other to find. Silent when none of the three carries it: same ordering rule
  // as the referral check above.
  if (opts.questionId === "T2-ContraindicationDocumented" && opts.coerced === "not_applicable") {
    const saysNoController = (a: { question_id: string; answer?: unknown }) =>
      a.question_id === "T1-ControllerPrescribed" && a.answer === false;
    // Only a row where a controller was OWED is a gap: the engine marks the
    // rest not evaluable (a well-controlled visit, an ED visit, a censored
    // deadline). Counting every row refused the correct not_applicable for a
    // patient with no gap at all, whose only "no controller" sat on a
    // well-controlled visit (reproduced 2026-12-22) — and forced a reviewer to
    // file a gap that does not exist. A row not yet evaluated (evaluable unset)
    // still counts, as before.
    const controllerSaidNo =
      (opts.state.rule_events ?? []).some(
        (e: { answers?: QuestionAnswer[]; evaluable?: boolean }) =>
          e.evaluable !== false && (e.answers ?? []).some(saysNoController))
      || (opts.state.question_answers ?? []).some(saysNoController)
      || (opts.inFlight ?? []).some(saysNoController);
    if (controllerSaidNo) {
      return err(
        "\"not_applicable\" here means the patient IS on a controller matching step "
        + "therapy, so there is no gap to explain — but a committed answer says no "
        + "controller was prescribed. If the gap has a documented reason, use "
        + "contraindication / patient_refusal / pending_followup / system_barrier; if "
        + "the chart gives no reason, use not_documented. Whether the patient NEEDED a "
        + "controller is not this question — the platform decides that from the "
        + "exacerbation history.",
        { error_code: "contradicts_controller_answer" },
      );
    }
  }
  return null;
}

/** The same checks the agent's two write paths run, for an answer a HUMAN
 *  reviewer saves through the review pane (server/adherence-routes).
 *
 *  The pane wrote whatever it was given: a spirometry "date" of "not sure, ask
 *  Dr. X" was stored and scored CONCORDANT (reproduced 2026-12-22), and
 *  not_applicable beside "no controller prescribed" went through unchecked. The
 *  reviewer's answers become the gold the agent is measured against, so a
 *  malformed one corrupts the measurement in the agent's favour or against it.
 *
 *  Runs the type/enum coercion and writeGuards minus the anchor floor (see
 *  `skipAnchorFloor`). Returns the coerced value, or the reason to refuse. */
export function checkReviewerAnswer(opts: {
  patientId: string;
  state: ReviewState;
  question: QuestionDefinition;
  raw: unknown;
  inFlight?: QuestionAnswer[];
}): { ok: true; value: QuestionAnswer["answer"] } | { ok: false; message: string; error_code?: string } {
  const c = coerce(opts.raw, opts.question);
  if (!c.ok) return { ok: false, message: `${opts.question.question_id} ${c.reject}`, error_code: "invalid_value" };
  const refused = writeGuards({
    patientId: opts.patientId, state: opts.state, questionId: opts.question.question_id,
    coerced: c.value, inFlight: opts.inFlight, skipAnchorFloor: true,
  });
  if (refused) {
    const body = JSON.parse((refused.content[0] as { text: string }).text) as { error?: string; error_code?: string };
    return { ok: false, message: body.error ?? "refused", error_code: body.error_code };
  }
  return { ok: true, value: c.value };
}

export async function setQuestionAnswer(
  session: AdherenceMcpSession,
  args: SetQuestionAnswerArgs,
): Promise<CallToolResult> {
  let skill: AdherenceSkill;
  try {
    skill = getSkill(session.task.task_id);
  } catch (e) {
    return err(`failed to load skill: ${(e as Error).message}`);
  }
  const q = findQuestion(skill, args.question_id);
  if (!q) return err(`question_id '${args.question_id}' not found`);
  // An event-scoped question describes ONE event, so a single period-level
  // answer to it is meaningless — and worse than meaningless: the engine no
  // longer inherits it into events, so nothing reads it, while the reviewer's
  // Questions pane would show it next to the real per-event answers with
  // nothing to say which governs. Rejected rather than stored dead.
  if (q.event_scoped) {
    return err(
      `question_id '${args.question_id}' is answered PER EVENT, not for the period`,
      {
        hint: "Commit it through set_event_answer for each event in the EVENT "
          + "WORK-LIST that names it. The period-level value is derived from "
          + "those events, never extracted separately.",
      },
    );
  }

  const coercion = coerce(args.answer, q);
  if (!coercion.ok) {
    // Echo the question's own TEXT back. A rejected value is as often the wrong
    // question_id as the wrong value, and the enum alone does not reveal which:
    // on a live lung run the agent committed MT0d's tobacco answer under MT0c,
    // was shown only MT0c's stage enum, and concluded the PLATFORM had "exposed
    // an incorrect stage-valued schema" — then escaped by writing "unknown",
    // which is in that enum and means nothing here. Seeing "MT0c: What is the
    // stage of the lung cancer at diagnosis?" names the real mistake.
    return err(
      `question ${args.question_id} ("${q.text}") ${coercion.reject}`,
      { question_id: args.question_id, question_text: q.text, permitted: q.answer_schema?.enum },
    );
  }
  const coerced = coercion.value;
  // An explicit null is still OK (means "I couldn't determine") — agents are
  // explicitly told to prefer null over guessing.

  // OMOP-PROVENANCE (UPGRADE, non-blocking): answers determined from a
  // structured lookup should carry OMOP provenance. A HARD reject was tried and
  // backfired — it triggered retry storms and drove the agent to null the answer
  // to escape the gate (breaking eligibility). Instead we UPGRADE: if the agent
  // committed a structured-sourced non-null answer WITHOUT citing the row, and
  // the source table has data for this patient, we attach a table-level omop
  // provenance pointer ourselves (below). The agent may still cite a specific
  // row (schema accepts it) — then no upgrade is needed.
  const STRUCTURED_SOURCED: Record<string, string> = {
    "T0-AgeOk": "demographics",
    "T0-AgeBand": "demographics",
    "T0-LookbackHasNotes": "encounters",
    "T1-ControllerPrescribed": "drugs",
    "T1-SABAOveruse": "drugs",
    "T1-ExacerbationsCount": "encounters",
  };
  const srcTable = STRUCTURED_SOURCED[args.question_id];
  let upgradeOmopTable: string | null = null;
  if (srcTable && coerced !== null) {
    // Upgrade only an answer with NO evidence at all. It used to fire whenever
    // there was no OMOP evidence — which stamped a drugs-table pointer onto an
    // answer the agent had cited from a NOTE, asserting a provenance that is not
    // just unsupported but sometimes contradicted: T1-ControllerPrescribed is
    // true for a prescription that was never collected, and the drugs table is
    // then empty of it precisely because it was never filled. An answer that
    // already carries evidence needs no help identifying where it came from.
    const hasEvidence = (args.evidence ?? []).length > 0;
    if (!hasEvidence) {
      try {
        const s = readStructured(session.patientId) as unknown as Record<string, unknown[]>;
        if (Array.isArray(s[srcTable]) && s[srcTable].length > 0) upgradeOmopTable = srcTable;
      } catch { /* table unreadable → no upgrade, leave the agent's evidence as-is */ }
    }
  }

  // Faithfulness gate on every NOTE evidence quote — same contract the
  // phenotype set_field_assessment uses (CLAUDE.md gotcha #3). A genuinely
  // absent quote rejects the write; a real quote at wrong offsets is
  // accepted with corrected offsets written back. OMOP evidence is recorded
  // as-is (verifyEvidence skips it — only note quotes are byte-checked).
  const evidenceCheck = verifyAnswerEvidence(session.patientId, args.evidence ?? []);
  if (!evidenceCheck.ok) {
    return err(evidenceCheck.error, {
      error_code: "faithfulness_failed",
      hint: "Evidence quote was not found in the note. Call find_quote_offsets (or read_note) to confirm the exact text, then retry set_question_answer with the verbatim quote.",
    });
  }
  const verifiedEvidence = evidenceCheck.verified;

  // Upgrade: attach OMOP provenance for a structured-sourced answer the agent
  // didn't already cite from a row. Table-level (the row the agent used isn't
  // known here, but the source table is deterministic per question).
  if (upgradeOmopTable && !verifiedEvidence.some((e) => (e as { source?: string }).source === "omop")) {
    verifiedEvidence.push({ source: "omop", table: upgradeOmopTable });
  }

  const state = loadOrCreate(session.patientId, session.task);
  state.task_kind = "adherence";

  const guarded = writeGuards({
    patientId: session.patientId, state, questionId: args.question_id,
    coerced, evidence: args.evidence,
  });
  if (guarded) return guarded;

  const list = state.question_answers ?? [];
  const idx = list.findIndex((a) => a.question_id === args.question_id);
  const next: QuestionAnswer = {
    question_id: args.question_id,
    tier: q.tier,
    answer: coerced,
    confidence: args.confidence,
    evidence: verifiedEvidence.length > 0 ? verifiedEvidence : undefined,
    reasoning: args.reasoning,
    // Verifier DEFERRED for the MVP — no OMOP cross-check.
    verifier_status: "no_check",
    source: "agent",
    ts: new Date().toISOString(),
  };
  if (idx >= 0) list[idx] = next; else list.push(next);
  state.question_answers = list;
  state.version += 1;
  state.updated_at = new Date().toISOString();
  state.updated_by = "agent";
  writeReviewState(session.patientId, session.task.task_id, state);

  return ok({
    question_id: args.question_id,
    version: state.version,
    answer: coerced,
    verifier_status: "no_check",
    answered_count: list.length,
  });
}

// ── get_adherence_state ───────────────────────────────────────────────

export async function getAdherenceState(
  session: AdherenceMcpSession,
): Promise<CallToolResult> {
  const state = loadOrCreate(session.patientId, session.task);
  return ok({
    patient_id: state.patient_id,
    task_id: state.task_id,
    version: state.version,
    question_answers: state.question_answers ?? [],
    answered_count: (state.question_answers ?? []).length,
  });
}

// ── set_event_answer ──────────────────────────────────────────────────
// Event-level commit (spec 2026-08-24). The run seeds ETL-enumerated
// RuleEvent stubs into review_state before the agent starts; the agent
// upserts answers per event_id, and may supplement note-origin events
// via new_event. Verdicts are NOT written here — the engine pass after
// the agent loop computes them.

/** question_ids a rule legitimately reads — its own expressions plus the
 *  questions it declares as supporting context. Used to reject an answer
 *  aimed at some other event's rule. Deliberately permissive: it accepts
 *  anything the rule references or declares, and only rejects a question with
 *  no relationship to it at all. */
function eventQuestionScope(rule: RuleDefinition): Set<string> {
  const out = new Set<string>(compileRule(rule).qids);
  if (rule.event_evaluable_if) {
    for (const q of compileRule({ ...rule, verdict_if: rule.event_evaluable_if }).qids) out.add(q);
  }
  for (const q of rule.supporting_questions ?? []) out.add(q);
  return out;
}

const eventAnswerSchema = z.object({
  question_id: z.string(),
  answer: z.union([z.string(), z.number(), z.boolean(), z.null()]),
  confidence: z.number().min(0).max(1).optional(),
  evidence: z.array(evidenceSchema).optional(),
  // REQUIRED — see setQuestionAnswerArgsSchema.
  reasoning: z.string().trim().min(1, "reasoning is required — state why this answer follows from the evidence"),
});

export const setEventAnswerArgsSchema = z.object({
  event_id: z.string().optional(),
  evaluable: z.boolean().optional(),
  evaluable_reason: z.string().optional(),
  answers: z.array(eventAnswerSchema).default([]),
  new_event: z.object({
    rule_id: z.string(),
    anchor_type: z.string(),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD"),
    note_id: z.string(),
  }).optional(),
});
export type SetEventAnswerArgs = z.infer<typeof setEventAnswerArgsSchema>;

export async function setEventAnswer(
  session: AdherenceMcpSession,
  args: SetEventAnswerArgs,
): Promise<CallToolResult> {
  let skill: AdherenceSkill;
  try { skill = getSkill(session.task.task_id); }
  catch (e) { return err(`failed to load skill: ${(e as Error).message}`); }

  if (args.evaluable === false && !args.evaluable_reason) {
    return err("evaluable:false requires evaluable_reason");
  }

  const state = loadOrCreate(session.patientId, session.task);
  state.task_kind = "adherence";
  const events = state.rule_events ?? [];

  let idx = -1;
  let eventId = args.event_id;
  if (args.new_event) {
    const ne = args.new_event;
    // Reject unknown rule_ids — otherwise the event becomes an orphan the
    // engine passes through unevaluated (Task 2 review erratum).
    if (!skill.rules.some((r) => r.rule_id === ne.rule_id)) {
      return err(`unknown rule_id '${ne.rule_id}'`);
    }
    eventId = `${ne.rule_id}@${ne.date}@note:${ne.note_id}`;
    idx = events.findIndex((e) => e.event_id === eventId);
    if (idx < 0) {
      events.push({
        event_id: eventId,
        rule_id: ne.rule_id,
        anchor: { type: ne.anchor_type, date: ne.date, origin: "note", ref: `note:${ne.note_id}` },
      });
      idx = events.length - 1;
    }
  } else {
    if (!eventId) return err("pass event_id (from the event work-list) or new_event");
    idx = events.findIndex((e) => e.event_id === eventId);
    if (idx < 0) {
      return err(`unknown event_id '${eventId}'`, {
        hint: "Use an event_id from the event work-list in your instructions, or new_event to add a note-documented event.",
      });
    }
  }

  const eventRule = skill.rules.find((r) => r.rule_id === events[idx]!.rule_id);

  // Coerce + faithfulness-check each event answer against its question def.
  // Dedupe duplicate question_ids WITHIN this call's answers array — last
  // wins — before merging onto the event's existing answers.
  const storedByQuestion = new Map<string, QuestionAnswer>();
  for (const a of args.answers) {
    const q = findQuestion(skill, a.question_id);
    if (!q) return err(`question_id '${a.question_id}' not found`);
    // Reject a question that belongs to a DIFFERENT event's rule. Observed on
    // a live run: the agent committed T2-FollowupScheduled onto a
    // step-therapy event, which stored fine and then contributed nothing —
    // the step rule's own question stayed missing, so that event silently
    // dropped out of the denominator while looking answered.
    if (eventRule && !eventQuestionScope(eventRule).has(a.question_id)) {
      return err(
        `question_id '${a.question_id}' is not in scope for rule '${eventRule.rule_id}'`,
        {
          hint: `This event's rule reads: ${[...eventQuestionScope(eventRule)].sort().join(", ")}. `
            + "Check the event work-list line for the question_ids this event needs.",
        },
      );
    }
    const check = verifyAnswerEvidence(session.patientId, a.evidence ?? []);
    if (!check.ok) {
      return err(`answer '${a.question_id}': ${check.error}`, {
        error_code: "faithfulness_failed",
        hint: "Evidence quote was not found in the note. Call find_quote_offsets (or read_note) to confirm the exact text, then retry.",
      });
    }
    storedByQuestion.set(a.question_id, {
      question_id: a.question_id,
      tier: q.tier,
      answer: coerceOrNull(a.answer, q),
      confidence: a.confidence,
      evidence: check.verified.length > 0 ? check.verified : undefined,
      reasoning: a.reasoning,
      verifier_status: "no_check",
      source: "agent",
      ts: new Date().toISOString(),
    });
  }
  const stored = [...storedByQuestion.values()];

  // THE SAME GUARDS AS THE PERIOD PATH. They used to run only in
  // setQuestionAnswer, which made them routable-around: an event answer shadows
  // the period answer for any question that is not `event_scoped`, and every
  // period question of every period rule is addressable here via the
  // `<rule>@window` stub. Run AFTER the loop so `inFlight` is the whole
  // deduped set — a contradiction split across two entries of one call is seen.
  for (const s of stored) {
    const guarded = writeGuards({
      patientId: session.patientId, state, questionId: s.question_id,
      coerced: s.answer, evidence: s.evidence,
      inFlight: stored.filter((o) => o.question_id !== s.question_id),
    });
    if (guarded) return guarded;
  }

  const prev = events[idx];
  const prevAnswers = prev.answers ?? [];
  const merged = [...prevAnswers.filter((p) => !stored.some((s) => s.question_id === p.question_id)), ...stored];
  // Explicit flip back to evaluable:true clears any stale evaluable_reason;
  // otherwise inherit the prior reason unless a new one was passed.
  const evaluableReason =
    args.evaluable === true ? undefined : (args.evaluable_reason ?? prev.evaluable_reason);
  events[idx] = {
    ...prev,
    evaluable: args.evaluable ?? prev.evaluable,
    evaluable_reason: evaluableReason,
    answers: merged.length > 0 ? merged : prev.answers,
    source: "agent",
    ts: new Date().toISOString(),
  };
  state.rule_events = events;
  state.version += 1;
  state.updated_at = new Date().toISOString();
  state.updated_by = "agent";
  writeReviewState(session.patientId, session.task.task_id, state);

  return ok({
    event_id: eventId,
    version: state.version,
    committed_events: events.length,
    answers: stored.map((s) => ({ question_id: s.question_id, answer: s.answer })),
  });
}

// ── get_event_state ───────────────────────────────────────────────────

export async function getEventState(
  session: AdherenceMcpSession,
): Promise<CallToolResult> {
  const state = loadOrCreate(session.patientId, session.task);
  const events = state.rule_events ?? [];
  return ok({
    count: events.length,
    events: events.map((e) => ({
      event_id: e.event_id,
      rule_id: e.rule_id,
      anchor: e.anchor,
      evaluable: e.evaluable,
      answered: (e.answers ?? []).length,
      answered_questions: (e.answers ?? []).map((a) => a.question_id),
    })),
  });
}
