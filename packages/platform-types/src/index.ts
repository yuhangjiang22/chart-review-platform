import type { WebSocket } from "ws";

export interface WSClient extends WebSocket {
  isAlive?: boolean;
  patientId?: string;
  reviewer_id?: string;
}

export interface PatientSummary {
  patient_id: string;
  display_name?: string;
  age?: number;
  sex?: string;
  index_date?: string;
  headline?: string;
  category?: string;
  difficulty?: string;
  /** #46 — true when meta.json sets phi:true. UI shows a 🔒 PHI badge so the
   *  reviewer always knows what they're looking at. */
  phi?: boolean;
}

export interface NoteListing {
  filename: string;
  date?: string;
  doctype?: string;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "tool";
  content: string;
  tool_name?: string;
  tool_input?: unknown;
  timestamp: string;
}

export type IncomingWSMessage =
  | { type: "subscribe"; patientId: string; taskId?: string; blindMode?: boolean }
  | { type: "chat"; patientId: string; taskId?: string; content: string; blindMode?: boolean };

export type CrossCriterionAlertKind =
  | "applicability_violation"
  | "derivation_violation"
  | "answer_consistency";

export interface CrossCriterionAlert {
  id: string;
  kind: CrossCriterionAlertKind;
  fields: string[];
  severity: "error" | "warning";
  message: string;
  computed_at: string;
  source?: "static" | "live";
}

export type OutgoingWSMessage =
  | { type: "connected"; message: string }
  | { type: "history"; patientId: string; messages: ChatMessage[] }
  | { type: "user_message"; patientId: string; content: string }
  | { type: "assistant_message"; patientId: string; content: string }
  | {
      type: "tool_use";
      patientId: string;
      toolName: string;
      toolInput: unknown;
    }
  | {
      type: "result";
      patientId: string;
      success: boolean;
      cost?: number;
      duration?: number;
    }
  | { type: "review_state_update"; patientId: string; state: unknown }
  | { type: "error"; patientId: string; error: string };

// ── NER (named-entity recognition) task types ────────────────────────────────
//
// Parallel to the cell-shaped phenotype types. NER tasks emit span lists per
// (patient, task, note) rather than cell answers per (patient, criterion).
// See NER-INTEGRATION.md + the bso-ad skill at
// claude-agent-sdk-benchmark/.claude/skills/bso-ad/ for the contract.

/**
 * Discriminator across audit / field-history / unit-status APIs. Phenotype
 * tasks use `unit_kind: "field"` and `unit_id = field_id`. NER tasks use
 * `unit_kind: "span"` and `unit_id = a stable hash of (note_id|start|end|entity_type)`.
 * Routes that key on field-id today get a sibling unit-id surface.
 */
export type UnitKind = "field" | "span";
export type UnitId = string;

/**
 * A single named-entity span produced by an NER agent or validated by a
 * human reviewer. Mirrors the bso-ad SKILL.md output schema with platform-
 * specific additions (`note_id`, `span_id`, reviewer status).
 *
 * Faithfulness invariant: `source[start:end] === text` must hold for the
 * note identified by `note_id`. The MCP tool `locate_in_source` is the
 * authoritative way to resolve `(start, end)` — agents never compute these
 * directly. The storage writer revalidates and rejects mismatches.
 */
export interface SpanLabel {
  /** Stable hash of (note_id|start|end|entity_type). Used as `unit_id` in
   *  audit-trail / span-history endpoints. Computed at write time, not by
   *  the agent. */
  span_id: UnitId;
  /** The note this span lives in. Patient-level NER aggregation groups by
   *  this. */
  note_id: string;
  /** Verbatim entity value as it appears in source. Downstream consumers
   *  read this as "the entity". */
  text: string;
  /** Substring of source that uniquely locates `text`. Equal to `text`
   *  when the entity is itself unambiguous; extended with context words
   *  for ambiguous short values (e.g. anchor="age 58" for text="58"). */
  anchor: string;
  /** Authoritative byte offsets in the note, from `locate_in_source`. */
  start: number;
  end: number;
  /** One of the BSO-AD entity-type root labels (or analogous taxonomy
   *  root). The set of valid values comes from `list_entity_types`. */
  entity_type: string;
  /** Canonical concept under `entity_type`, from `normalize_to_ontology`.
   *  Empty string when `status === "novel_candidate"`. */
  concept_name: string;
  /** "mapped" — span normalized to a known concept; "novel_candidate" —
   *  span recognized but no ontology match (held for downstream review or
   *  ontology-promotion proposal); "rejected" — reviewer rejected; absent
   *  defaults to "mapped". */
  status?: "mapped" | "novel_candidate" | "rejected";
  /** Optional: reviewer commentary captured when status was set to
   *  rejected or when concept_name was edited. */
  override_reason?: string;
  /** Which agent(s) proposed this span on import. Set by the run-import
   *  endpoint when materializing a multi-agent run into a single
   *  review_state. A span proposed by both agents lists both ids; a
   *  span the reviewer added via the SpanReview UI carries `["reviewer"]`.
   *  Used by the SpanReview table to render an A/B provenance column. */
  proposed_by?: string[];
}

/**
 * Per-(patient, task) NER review state. Parallel to phenotype's cell-shaped
 * `review_state.json`. Lives in the same file alongside the optional
 * phenotype `field_assessments` — the file is union-shaped (see
 * NER-INTEGRATION.md design decision Q2).
 */
export interface SpanReview {
  /** All spans across all notes for this patient × task. Grouped at read
   *  time by `note_id`. */
  span_labels: SpanLabel[];
  /** Methodologist-selected ontology snapshot pinned to this review.
   *  Format: `<ontology-id>@<version>`. Locked alongside the task. */
  ontology_pin?: string;
}

// ── Adherence (task_kind="adherence") ──────────────────────────────
// One patient × task produces a list of QuestionAnswers (the
// extractor's structured answers to the guideline's question
// framework) and a list of RuleVerdicts (the concordance engine's
// verdict per guideline rule, computed from the QuestionAnswers).
// See ADHERENCE-INTEGRATION.md for the full design.

/** Standardized attribution categories for non-concordant verdicts.
 *  Extensible per task via the skill's `references/attribution.yaml`
 *  but the platform recognizes these out of the box. */
/** The study design's attribution taxonomy — FIVE categories, as published in
 *  the 2026-03 design document, and not more.
 *
 *  It had grown to nine. Four of the extras came from the wrong place: three were
 *  the enum values of ONE question (T2-ContraindicationDocumented) promoted to
 *  top-level categories, so PATIENT_REFUSAL and CONTRAINDICATION duplicated
 *  PATIENT_FACTOR — the design puts "allergy, contraindication, patient
 *  preference" in that single category — while PENDING_FOLLOWUP conflated a
 *  clinical decision to defer with an insurance barrier, which the design keeps
 *  apart as PATIENT_FACTOR and SYSTEM_FACTOR. Measured across every run: 290
 *  attributions, only DOCUMENTATION_GAP and GUIDELINE_DEVIATION ever produced,
 *  plus 2 OTHER.
 *
 *  OTHER is gone with them. It was the engine's `attribution ?? "OTHER"` fallback,
 *  and both real occurrences came from the same defect: a rule whose input was
 *  never answered reached NON_CONCORDANT and could not pick an attribution.
 *  Unanswered inputs now have their own state (ENGINE_PERIOD_UNANSWERED_REASON /
 *  ENGINE_UNANSWERED_REASON), so the fallback was only ever disguising a defect
 *  as a category. A NON_CONCORDANT verdict with no attribution is now a RULE BUG
 *  and says so, rather than being quietly filed. */
export type AttributionCategory =
  | "DOCUMENTATION_GAP"     // action may have occurred but is not documented
  | "GUIDELINE_DEVIATION"   // documentation shows a different choice than the guideline
  | "PATIENT_FACTOR"        // documented clinical reason: allergy, contraindication, preference
  | "SYSTEM_FACTOR"         // institutional/access barrier: formulary, referral delay, insurance
  | "INSUFFICIENT_DATA";    // not enough information to determine — distinct from DOCUMENTATION_GAP

/** One extractor answer to one question in the framework. */
export interface QuestionAnswer {
  /** Stable id from references/questions/*.yaml. */
  question_id: string;
  /** Tier (0=eligibility, 1=assessment, 2+=management). */
  tier: number;
  /** The extracted value. Shape depends on the question's answer_schema
   *  (binary → bool, categorical → string, value → number, date → string). */
  answer: string | number | boolean | null;
  /** Extractor's calibrated confidence, 0..1. */
  confidence?: number;
  /** Evidence passages cited in support. Either a NOTE quote (faithfulness-
   *  checked) or an OMOP structured-data row (source:"omop", table + row_id) —
   *  answers determined from a structured lookup must cite the row, not a note. */
  evidence?: Array<{
    /** Provenance: "note" (default) or "omop" for a structured-data row. */
    source?: "note" | "omop";
    // note evidence
    note_id?: string;
    quote?: string;
    start?: number;
    end?: number;
    // omop (structured) evidence
    table?: string;
    row_id?: string;
    concept_id?: number;
    concept_name?: string;
  }>;
  /** Set when these citations were INHERITED rather than found by whoever holds
   *  this answer: a reviewer pressed Accept on the agent's answer, so the agent's
   *  quotes are the basis that was endorsed. Kept explicit so a gold never
   *  presents an agent's reading as a human's own — the pane labels it, and
   *  downstream analysis can separate "human confirmed the agent's citation"
   *  from "human cited this themselves". Absent means the holder's own. */
  evidence_from?: "agent_draft";
  /** Short prose explaining the extraction. */
  reasoning?: string;
  /** Did a Verifier subagent or structured-data check confirm? */
  verifier_status?: "confirmed" | "contradicted" | "no_check";
  /** Human-readable explanation of the verifier verdict — e.g.
   *  "drugs row 9101 (Fluticasone) matches agent answer true", or
   *  "no LOINC 75827-3 measurement; can't verify ACT score". Empty
   *  when verifier_status is unset. */
  verifier_note?: string;
  /** "agent" (extractor wrote it), "reviewer" (human override), or "derived"
   *  (the rule engine computed it from other answers — nobody extracted it and
   *  nobody may overwrite it; see DERIVED_WORST_CONTROL_QID in
   *  @chart-review/rule-engine). Matches the phenotype FieldAssessment's
   *  three-way source. */
  source?: "agent" | "reviewer" | "derived";
  /** When this answer was committed. */
  ts?: string;
}

/** One concordance verdict from the rule engine. */
export interface RuleVerdict {
  /** Stable id from references/rules/*.yaml. */
  rule_id: string;
  verdict: "CONCORDANT" | "NON_CONCORDANT" | "EXCLUDED";
  /** For NON_CONCORDANT; undefined otherwise. */
  attribution?: AttributionCategory;
  /** question_ids that fed this verdict (debug + reviewer drill-down). */
  supporting_questions?: string[];
  /** Short prose explaining the verdict — required when the rule used
   *  the LLM-as-judge path (rule.nuanced=true). */
  rationale?: string;
  /** "rule_engine" (deterministic) or "llm_judge" (nuanced). */
  source?: "rule_engine" | "llm_judge" | "reviewer";
  ts?: string;
  /** Reviewer verdicts only: what the engine computed for this rule at the
   *  moment the reviewer saved. A reviewer verdict EQUAL to it is an
   *  acceptance, and follows the engine when later answer edits change the
   *  engine's result; one that differs is an override, and is held. */
  engine_at_save?: Pick<RuleVerdict, "verdict" | "attribution">;
}

/** Where one rule event is anchored in time. */
export interface RuleEventAnchor {
  /** Task-defined anchor kind ("encounter", "ocs_burst", …) or "window"
   *  for a rule evaluated once over the whole observation window. */
  type: string;
  /** ISO date the event is pinned to. Unset for window anchors. */
  date?: string;
  /** For window-spanning anchors: window end. */
  end_date?: string;
  /** "omop" = ETL-enumerated candidate; "note" = agent-supplemented. */
  origin: "omop" | "note";
  /** Provenance: OMOP "table:row_id", or "note:<filename>#<offset>". */
  ref?: string;
  /** Task-defined extras from the anchor entry, e.g. encounter kind —
   *  surfaced in the agent work-list, never interpreted by the platform. */
  meta?: Record<string, unknown>;
}

/** One evaluable occurrence of one rule for one patient.
 *  See docs/superpowers/specs/2026-08-24-adherence-event-concordance-design.md */
export interface RuleEvent {
  /** "<rule_id>@<date>@<ref>" for anchored events, "<rule_id>@window" otherwise. */
  event_id: string;
  rule_id: string;
  anchor: RuleEventAnchor;
  /** false = the agent judged this anchor not evaluable for this rule. */
  evaluable?: boolean;
  /** Required when evaluable === false. */
  evaluable_reason?: string;
  /** A REVIEWER struck this row ("Not evaluable", with their own reason).
   *  Distinct from `evaluable === false`, which the engine also sets for rows
   *  its applicability or censoring gate rules out — and which a reviewer's
   *  Save of an untouched row used to turn into an apparent strike. */
  reviewer_not_evaluable?: boolean;
  /** Event-scoped answers; they SHADOW patient-level answers with the
   *  same question_id when the rule engine evaluates this event. */
  answers?: QuestionAnswer[];
  /** Filled by the engine pass (per-event). */
  verdict?: RuleVerdict["verdict"];
  /** For NON_CONCORDANT; undefined otherwise. */
  attribution?: AttributionCategory;
  source?: "agent" | "reviewer";
  ts?: string;
}

/** Deterministic per-rule aggregation over that rule's events. */
export interface RuleRollup {
  rule_id: string;
  n_events: number;
  /** Events that produced a CONCORDANT or NON_CONCORDANT verdict.
   *  Not the same as RuleEvent.evaluable — an evaluable event may
   *  still be EXCLUDED. */
  n_evaluable: number;
  n_concordant: number;
  n_non_concordant: number;
  n_excluded: number;
  /** n_concordant / n_evaluable; null when n_evaluable === 0. */
  rate: number | null;
  /** Worst-case reduction: any NON_CONCORDANT → NON_CONCORDANT;
   *  else any CONCORDANT → CONCORDANT; else EXCLUDED. */
  period_verdict: RuleVerdict["verdict"];
  /** Attribution of the first NON_CONCORDANT event, when period_verdict
   *  is NON_CONCORDANT. */
  period_attribution?: AttributionCategory;
}

/** Stamped alongside rule_events every time the deterministic work-list is
 *  seeded (agent runner OR the blind-annotation seed-events route) — spec
 *  2026-08-24 Task 5 review. Lets Task 6/7 IAA/compare tooling detect an
 *  ETL re-run or rubric bump between the agent's seed and a blind gold
 *  seed that silently shifted the denominator, instead of misreporting the
 *  shift as human-vs-agent disagreement. */
export interface RuleEventsProvenance {
  seeded_by: "blind-seed-route" | "runner";
  ts: string;
  /** Guideline bundle content-hash at seed time (computeTaskSha). */
  guideline_sha: string;
  /** Per-anchor-list entry counts read from the patient's anchors/*.json,
   *  BEFORE rule expansion — the raw denominator inputs. */
  anchor_lists: Record<string, number>;
  /** Stable hash of the seeded work-list's sorted event_ids — the
   *  cheapest signal that two seeds produced the identical denominator. */
  worklist_hash: string;
}
