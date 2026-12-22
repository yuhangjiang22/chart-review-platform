// Merge decisions shared by the two paths that fold new engine output into an
// existing adherence review_state: the event-save route (one rule recomputed
// after a reviewer edits an event) and /import (a whole new agent draft folded
// into whatever the reviewer has already done).
//
// Both have to answer the same two questions — what survives a recomputation,
// and what must stay consistent with what — so both answer them here.

import type {
  QuestionAnswer, RuleEvent, RuleRollup, RuleVerdict,
} from "@chart-review/platform-types";
import {
  evaluateAllRuleEvents, evaluateRule, compileRule, isAnswered, periodRequiredQuestions,
  absenceTestedQuestions, DERIVED_WORST_CONTROL_QID, type RuleDefinition,
} from "@chart-review/rule-engine";

/** Fold a recomputation's rule verdicts into the stored ones.
 *
 *  A REVIEWER'S OWN VERDICT IS NEVER REPLACED BY A RECOMPUTATION.
 *
 *  Saving one event re-derives that rule — and every rule whose gate reads the
 *  derived worst control level — and this list was spliced wholesale, so a
 *  verdict the reviewer had explicitly overridden was silently replaced by the
 *  engine's. Three things then hid it: the row still read "✓ Accepted"
 *  (validated_rules is not touched), the readout is labelled "Engine:" so the
 *  substituted value looked like it belonged there, and the IAA route counts only
 *  `source === "reviewer"` verdicts — so the rule did not become a disagreement,
 *  it left the comparison altogether and shrank the denominator.
 *
 *  The reviewer's override is deliberate: they saw the engine's verdict and
 *  disagreed. The engine's fresh value is not lost either — it stays in that
 *  rule's rollup (`period_verdict`), which the pane renders beside the reviewer's
 *  as "engine now: X" when the two diverge. */
export function mergeRecomputedVerdicts(
  stored: RuleVerdict[], recomputed: RuleVerdict[], affected: Set<string>,
): RuleVerdict[] {
  const fresh = new Map(recomputed.map((v) => [v.rule_id, v]));
  const held = new Set(stored
    .filter((v) => v.source === "reviewer" && affected.has(v.rule_id))
    .filter((v) => !acceptanceOvertaken(v, fresh.get(v.rule_id)))
    .map((v) => v.rule_id));
  return [
    ...stored.filter((v) => !affected.has(v.rule_id) || held.has(v.rule_id)),
    ...recomputed.filter((v) => !held.has(v.rule_id)),
  ];
}

/** An ACCEPTANCE is a reviewer verdict that agreed with the engine when it was
 *  saved. It records "the engine's result follows from my answers", not a
 *  judgement of its own — so when the reviewer then changes an answer and the
 *  engine's result moves, holding the old verdict would freeze a value nobody
 *  believes any more. That is what happened before this check: accept
 *  NON_CONCORDANT on "no action plan", correct the answer to true, and the gold
 *  kept NON_CONCORDANT (reproduced 2026-12-22). An acceptance overtaken this way
 *  is replaced by the fresh engine verdict and must be confirmed again
 *  (reopenRules). An OVERRIDE — the reviewer disagreed with the engine — is
 *  still held, as are reviewer verdicts saved before `engine_at_save` existed. */
function acceptanceOvertaken(v: RuleVerdict, fresh: RuleVerdict | undefined): boolean {
  const basis = v.engine_at_save;
  if (!basis || !fresh) return false;
  const accepted = basis.verdict === v.verdict && (basis.attribution ?? null) === (v.attribution ?? null);
  if (!accepted) return false;
  return fresh.verdict !== basis.verdict || (fresh.attribution ?? null) !== (basis.attribution ?? null);
}

/** validated_rules after a recomputation: a rule whose reviewer verdict was
 *  replaced (an overtaken acceptance) is no longer confirmed. The rule-verdict
 *  route is the only writer of validated_rules and always stores a reviewer
 *  verdict, so "validated but no longer a reviewer verdict" means exactly that. */
export function reopenRules(validated: string[] | undefined, verdicts: RuleVerdict[]): string[] | undefined {
  if (!validated) return validated;
  const reviewer = new Set(verdicts.filter((v) => v.source === "reviewer").map((v) => v.rule_id));
  return validated.filter((id) => reviewer.has(id));
}

/** The slice of a merged review_state this reconciliation reads and rewrites. */
export interface AdherenceMergedState {
  question_answers?: QuestionAnswer[];
  rule_verdicts?: RuleVerdict[];
  rule_events?: RuleEvent[];
  rule_rollups?: RuleRollup[];
  adherence_excluded?: boolean;
  validated_rules?: string[];
}

/** Make the answers, events, rollups and verdicts of a just-merged state
 *  describe the SAME data again.
 *
 *  `mergeAdherenceImport` folds four arrays that must agree with each other, and
 *  it folds them by three different rules — reviewer-wins-per-question_id,
 *  reviewer-wins-per-event_id, and keep-the-existing-rollup-for-any-rule-with-a-
 *  reviewer-event. Each rule is defensible alone; together they can leave the
 *  three arrays describing three different event sets. The clearest case: the
 *  reviewer edited one event of a rule, so that rule keeps its EXISTING rollup —
 *  computed over the OLD event list — while its events come from the new draft's
 *  work-list, which may enumerate a different number of them. The rollup then
 *  reports an n_events that no longer matches the events beside it, and the
 *  verdict (taken from the draft, which never saw the reviewer's answers) can
 *  disagree with both.
 *
 *  Rather than picking a winner between derived arrays, this re-derives them.
 *  Answers and events are the INPUTS a human authors; rollups and verdicts are
 *  OUTPUTS of the engine over those inputs, so the honest merge is to keep the
 *  merged inputs and recompute the outputs. Reviewer-authored inputs survive
 *  (that is the merge's job), reviewer VERDICT overrides survive
 *  (mergeRecomputedVerdicts), and everything else is consistent by construction.
 *
 *  Two deliberate skips:
 *  - `adherence_excluded` — the engine pass alone would un-exclude the patient;
 *    the eligibility gate (applyEligibilityGate) is re-applied instead, from the
 *    merged answers, so a reviewer's eligibility correction still takes effect.
 *  - no `rule_events` — a legacy or period-only draft carries no event-level
 *    information, and the merge deliberately preserves whatever the state has. */
export function reconcileAdherenceImport(
  state: AdherenceMergedState, rules: RuleDefinition[],
): AdherenceMergedState {
  const events = state.rule_events ?? [];
  if (state.adherence_excluded || events.length === 0) {
    // The merged answers may include a reviewer's eligibility correction.
    const gated: GatedState = { ...state };
    applyEligibilityGate(gated, rules);
    return gated;
  }

  const answers = state.question_answers ?? [];
  const res = evaluateAllRuleEvents(rules, answers, events);

  // source/ts are the reviewer's provenance, not engine output — carrying them
  // over is what keeps reviewer-win working on the NEXT import.
  const byId = new Map(res.rule_events.map((e) => [e.event_id, e]));
  const reconciledEvents = events.map((e) => {
    const fresh = byId.get(e.event_id);
    return fresh ? { ...fresh, source: e.source, ts: e.ts } : e;
  });

  const derivedIds = new Set([DERIVED_WORST_CONTROL_QID, ...res.derived_answers.map((a) => a.question_id)]);
  const verdicts = mergeRecomputedVerdicts(
    state.rule_verdicts ?? [], res.rule_verdicts,
    new Set(res.rule_verdicts.map((v) => v.rule_id)),
  );
  const out: GatedState = {
    ...state,
    question_answers: [
      ...answers.filter((a) => !derivedIds.has(a.question_id)),
      ...res.derived_answers,
    ],
    rule_events: reconciledEvents,
    rule_rollups: res.rule_rollups,
    rule_verdicts: verdicts,
    ...(state.validated_rules ? { validated_rules: reopenRules(state.validated_rules, verdicts) } : {}),
  };
  applyEligibilityGate(out, rules);
  return out;
}

/** Does the eligibility gate (R-T0-Eligible) CLOSE on these answers? Same test
 *  the batch runner applies (packages/infra-batch-run runs.ts): only a gate that
 *  can be decided closes — an eligibility question with no value leaves it open,
 *  so missing data never silently drops a patient. */
export function eligibilityGateCloses(rules: RuleDefinition[], answers: QuestionAnswer[]): boolean {
  const rule = rules.find((r) => r.rule_id === "R-T0-Eligible");
  if (!rule) return false;
  const answered = new Set(answers.filter(isAnswered).map((a) => a.question_id));
  const committed = new Set(answers.map((a) => a.question_id));
  const undecidable = periodRequiredQuestions(rule).some((q) => !answered.has(q))
    || absenceTestedQuestions(rule).period.some((q) => !committed.has(q));
  if (undecidable) return false;
  return evaluateRule(compileRule(rule), answers).verdict === "EXCLUDED";
}

/** The slice of a review_state the eligibility gate rewrites. */
export interface GatedState extends AdherenceMergedState {
  validated_rules?: string[];
  validated_questions?: string[];
}

/** Re-apply the eligibility gate after any edit, in place.
 *
 *  The batch runner makes an ineligible patient EXCLUDED on every rule and
 *  event. The reviewer routes recompute only the rules that read the edited
 *  question, so a reviewer who found the patient ineligible left eleven rules
 *  still scored, and one who found an agent-excluded patient eligible left them
 *  all EXCLUDED (reproduced 2026-12-22: T0-AgeOk -> false, 8 rules still
 *  scored). This runs after every reviewer recomputation:
 *  - gate closed: every rule, rollup and event verdict becomes EXCLUDED
 *    (reviewer overrides held, acceptances follow — mergeRecomputedVerdicts);
 *  - gate reopened on a patient that was excluded: every rule is recomputed.
 *  Returns true when it changed anything. */
export function applyEligibilityGate(state: GatedState, rules: RuleDefinition[]): boolean {
  // No eligibility rule in this rule set: nothing to decide, leave it alone.
  if (!rules.some((r) => r.rule_id === "R-T0-Eligible")) return false;
  const closes = eligibilityGateCloses(rules, state.question_answers ?? []);
  const was = state.adherence_excluded === true;
  const allIds = new Set(rules.map((r) => r.rule_id));
  const events = state.rule_events ?? [];
  if (closes) {
    const now = new Date().toISOString();
    const excluded: RuleVerdict[] = rules.map((r) => ({
      rule_id: r.rule_id, verdict: "EXCLUDED", supporting_questions: r.supporting_questions,
      source: "rule_engine", ts: now,
    }));
    state.rule_verdicts = mergeRecomputedVerdicts(state.rule_verdicts ?? [], excluded, allIds);
    state.rule_events = events.map((e) => (e.evaluable === false
      ? e : { ...e, verdict: "EXCLUDED" as const, attribution: undefined }));
    state.rule_rollups = rules.map((r) => {
      const n = events.filter((e) => e.rule_id === r.rule_id).length;
      return {
        rule_id: r.rule_id, n_events: n, n_evaluable: 0, n_concordant: 0,
        n_non_concordant: 0, n_excluded: n, rate: null, period_verdict: "EXCLUDED" as const,
      };
    });
    state.adherence_excluded = true;
    if (state.validated_rules) state.validated_rules = reopenRules(state.validated_rules, state.rule_verdicts);
    return true;
  }
  if (was) {
    state.adherence_excluded = undefined;
    if (events.length > 0) {
      const res = evaluateAllRuleEvents(rules, state.question_answers ?? [], events);
      const byId = new Map(res.rule_events.map((e) => [e.event_id, e]));
      state.rule_events = events.map((e) => {
        const fresh = byId.get(e.event_id);
        return fresh ? { ...fresh, source: e.source, ts: e.ts } : e;
      });
      state.rule_rollups = res.rule_rollups;
      state.rule_verdicts = mergeRecomputedVerdicts(state.rule_verdicts ?? [], res.rule_verdicts, allIds);
      const derivedIds = new Set([DERIVED_WORST_CONTROL_QID, ...res.derived_answers.map((a) => a.question_id)]);
      state.question_answers = [
        ...(state.question_answers ?? []).filter((a) => !derivedIds.has(a.question_id)),
        ...res.derived_answers,
      ];
      if (state.validated_rules) state.validated_rules = reopenRules(state.validated_rules, state.rule_verdicts);
    }
    return true;
  }
  return false;
}

/** Two period answers are checked against the event rows when they are SAVED
 *  (mcp-core-adherence writeGuards) — but a row edited afterwards can create the
 *  very pair the guard forbids, and nothing looked again: the contradiction sat
 *  in the gold and the patient still completed. After an event edit, reopen the
 *  question instead, so it must be answered again and the guard explains why
 *  the old answer no longer fits.
 *
 *  - T2-SpecialtyReferral = not_indicated, with a worst control level that is
 *    not well controlled (reproduced 2026-12-22).
 *  - T2-ContraindicationDocumented = not_applicable ("no gap to explain"), with
 *    a row that owes a controller and has none: the engine scores the row
 *    (evaluable) and it says no controller was prescribed. */
export function reopenContradictedQuestions(state: GatedState): string[] {
  const qa = state.question_answers ?? [];
  const reopened: string[] = [];
  const referral = qa.find((a) => a.question_id === "T2-SpecialtyReferral");
  const worst = qa.find((a) => a.question_id === DERIVED_WORST_CONTROL_QID)?.answer;
  if (referral?.answer === "not_indicated"
      && (worst === "not_well_controlled" || worst === "very_poorly_controlled")) {
    reopened.push("T2-SpecialtyReferral");
  }
  const contra = qa.find((a) => a.question_id === "T2-ContraindicationDocumented");
  const owedAndMissing = (state.rule_events ?? []).some((e) => e.evaluable !== false
    && (e.answers ?? []).some((a) => a.question_id === "T1-ControllerPrescribed" && a.answer === false));
  if (contra?.answer === "not_applicable" && owedAndMissing) reopened.push("T2-ContraindicationDocumented");
  if (reopened.length > 0 && state.validated_questions) {
    state.validated_questions = state.validated_questions.filter((q) => !reopened.includes(q));
  }
  return reopened;
}
