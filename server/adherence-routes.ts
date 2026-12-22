// Adherence-task server routes (concur MVP).
//
// Companion to review-routes.ts (phenotype). Surfaces the question
// framework + rule definitions of an adherence task to the AdherenceReview
// pane, plus reviewer accept / override actions for question answers and
// rule verdicts.
//
// All write routes are session-scoped (sessionReviewsRoot(sid) +
// withReviewsRoot, guarded by the sessionIdOf 400-check) so sessions stay
// isolated — matching the phenotype review routes.
//
// Routes:
//   GET   /api/tasks/:taskId/adherence
//     → { questions_by_tier, rules, attribution_categories }   (for the UI)
//
//   POST  /api/reviews/:patientId/:taskId/adherence/question-answer
//     body: { question_id, answer, confidence?, evidence?, reasoning? }
//     Reviewer accepts / overrides one question answer; resolves tier from
//     the skill, sets source:"reviewer", and marks validated_questions.
//
//   POST  /api/reviews/:patientId/:taskId/adherence/rule-verdict
//     body: { rule_id, verdict, attribution?, rationale? }
//     Reviewer overrides one rule verdict; marks validated_rules.
//
//   POST  /api/reviews/:patientId/:taskId/adherence/event-verdict
//     body: { event_id, answers?: [{question_id, answer}], evaluable?, evaluable_reason? }
//     Reviewer overrides one event's answers (or its evaluability); the
//     deterministic engine then re-derives THAT rule's per-event verdicts,
//     rollup, and mirrored rule_verdict. Marks validated_events. Verdicts
//     are NOT settable here — they are engine-derived; rule-verdict above
//     remains the reviewer's explicit period-level override channel.
//
//   POST  /api/reviews/:patientId/:taskId/adherence/seed-events
//     body: {}
//     Blind-annotation mode (gold-standard collection, spec 2026-08-24
//     Task 5): seeds state.rule_events with the SAME deterministic
//     work-list the agent got (rules × the patient's ETL anchor lists via
//     expandEventWorklist) — no agent output involved at all. 409s when
//     rule_events is already non-empty (never overwrites in-progress or
//     completed work). Deliberately does NOT compute rule_rollups /
//     rule_verdicts — there is nothing to derive yet (no answers exist);
//     those are computed later, per event, by the SAME event-verdict route
//     above as the annotator answers each event, and the gold's own
//     verdicts for IAA/compare purposes are derived downstream by Task 6/7
//     tooling, not by this route.
//
//     Workflow this enables: create an isolated session (e.g.
//     "blind-v06"), open #/patient/<taskId>/<patientId>?blind=1 with that
//     session active, annotate every event (saves go through the existing
//     event-verdict route above — no new write path needed) — the gold
//     lives in that session's review_state. Task 6 adds a compare mode
//     that reads a second session's events; Task 7 computes per-event IAA
//     between them.
//
// DEFERRED (not ported): the two authoring PATCH routes (questions/rules
// edits) and the stats/iaa/summary routes.

import type { RouteEntry } from "./router.js";
import { mutate as mutateReviewState, withReviewsRoot } from "./lib/domain/review/index.js";
import { sessionReviewsRoot } from "./lib/session-reviews.js";
import { loadCompiledTask } from "./lib/tasks.js";
import { readAnchors } from "@chart-review/patients";
import {
  loadAdherenceSkill, expandEventWorklist, toAnchorEntries, computeWorklistHash,
  type QuestionDefinition,
} from "@chart-review/pipeline-extract-adherence";
import {
  evaluateAllRuleEvents, rulesReadingQid, questionsReadBy, DERIVED_WORST_CONTROL_QID,
  isReviewerStrike,
} from "@chart-review/rule-engine";
import { deriveAdherenceReviewStatus } from "./lib/review-completion.js";
import { mergeRecomputedVerdicts, reopenRules, applyEligibilityGate, eligibilityGateCloses, type GatedState } from "./lib/adherence-merge.js";
import { checkReviewerAnswer } from "@chart-review/mcp-core-adherence";
import { guidelineDir, resolveRubricRoot, baselineRubricRoot } from "@chart-review/rubric";
import { computeTaskSha } from "./lib/lock.js";
import type {
  QuestionAnswer, RuleVerdict, AttributionCategory,
} from "@chart-review/platform-types";

/** One question answer's supporting basis, as the shapes below carry it. */
type Basis = Pick<QuestionAnswer, "evidence" | "reasoning" | "confidence" | "evidence_from">;

const sameAnswer = (a: unknown, b: unknown) =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** ACCEPTING AN ANSWER ACCEPTS ITS BASIS.
 *
 * Both write routes REPLACED the whole answer entry, and the pane's Accept
 * button sends only {question_id, answer} — so every field it does not send
 * arrived undefined and the citation trail was erased by the act of validating.
 * Measured on the first hand-validated patient: 13 of 14 reviewer answers had
 * `evidence: []` while the agent shadow for those same 14 questions carried 1-4
 * quotes each, and all 14 had been accepted UNCHANGED.
 *
 * The basis belongs to the answer's VALUE, so that is what this keys on:
 *
 *   1. an explicit body value always wins — a future citation input needs no
 *      change here;
 *   2. else the prior entry's own basis, when the value is UNCHANGED (a changed
 *      answer is a different claim, and the old quotes supported the old one —
 *      keeping them would attach a citation that contradicts the answer, which
 *      is worse than none);
 *   3. else the agent draft's, when the accepted value EQUALS what an agent
 *      answered. This is what makes Accept mean anything on a first acceptance:
 *      the reviewer is endorsing the agent's answer, and the agent's quotes are
 *      the basis of that endorsement. Keyed on the value rather than on
 *      "unchanged", so a reviewer who CHANGES their answer TO the agent's
 *      inherits it too, and one who answers something neither agent said
 *      inherits nothing — correctly, and the pane's "none cited" warning is
 *      then accurate.
 *
 * Case 3 stamps evidence_from:"agent_draft" so the gold never presents the
 * agent's reading as the human's own. Confidence is never inherited from an
 * agent: a model's calibrated score is not a human's certainty.
 */
export function acceptedBasis(args: {
  prior?: Pick<QuestionAnswer, "answer" | "evidence" | "reasoning" | "confidence" | "evidence_from" | "source">;
  body: Partial<Pick<QuestionAnswer, "answer" | "evidence" | "reasoning" | "confidence">>;
  /** This question's agent-draft answers, in a deterministic order. */
  shadow?: Array<Pick<QuestionAnswer, "answer" | "evidence" | "reasoning">>;
}): Basis {
  const { body } = args;
  // An AGENT-authored prior is not the reviewer's own basis. The first Accept of
  // an imported draft found the agent's answer sitting in question_answers as
  // the "prior" and carried its confidence, quotes and reasoning in unstamped —
  // presenting the agent's reading as the human's, against this function's own
  // rule (reproduced 2026-12-22, confidence 0.83 stored on the reviewer answer).
  // It is an endorsement source like the shadow, so it goes there instead.
  const priorIsReviewer = args.prior !== undefined
    && (args.prior as { source?: string }).source === "reviewer";
  const prior = priorIsReviewer ? args.prior : undefined;
  const shadow = [...(args.prior && !priorIsReviewer ? [args.prior] : []), ...(args.shadow ?? [])];
  const unchanged = prior !== undefined && sameAnswer(prior.answer, body.answer);
  // An EMPTY prior evidence array is not a basis — it is the erasure this fixes,
  // so it must fall through to the shadow rather than carry [] forward.
  const priorEvidence = unchanged && (prior?.evidence?.length ?? 0) > 0
    ? prior!.evidence : undefined;
  const endorsed = shadow.find((s) => sameAnswer(s.answer, body.answer) && (s.evidence?.length ?? 0) > 0)
    ?? shadow.find((s) => sameAnswer(s.answer, body.answer) && Boolean(s.reasoning));
  const evidence = body.evidence ?? priorEvidence
    ?? (endorsed?.evidence?.length ? endorsed.evidence : undefined);
  return {
    evidence,
    reasoning: body.reasoning ?? (unchanged ? prior?.reasoning : undefined) ?? endorsed?.reasoning,
    confidence: body.confidence ?? (unchanged ? prior?.confidence : undefined),
    evidence_from: body.evidence ? undefined
      : priorEvidence ? prior?.evidence_from
      : evidence ? "agent_draft" : undefined,
  };
}

/** This question's agent-draft answers, agent id order, for acceptedBasis. */
function questionShadow(
  shadows: Record<string, QuestionAnswer[]> | undefined, qid: string,
): QuestionAnswer[] {
  return Object.keys(shadows ?? {}).sort()
    .flatMap((id) => (shadows![id] ?? []).filter((a) => a.question_id === qid));
}

function httpErr(status: number, payload: unknown): Error & { status: number; payload?: unknown } {
  const message =
    typeof payload === "object" && payload && "message" in payload
      ? String((payload as { message?: unknown }).message ?? "error")
      : "error";
  const err = new Error(message) as Error & { status: number; payload?: unknown };
  err.status = status;
  err.payload = payload;
  return err;
}

/** Workspace session id from the query — required for committed-state writes
 *  so sessions stay isolated. Mirrors review-routes.ts. */
function sessionIdOf(query: URLSearchParams): string {
  const sid = query.get("session_id");
  if (!sid) throw httpErr(400, { ok: false, message: "session_id query param is required" });
  return sid;
}

function adherenceTaskOrFail(taskId: string): NonNullable<ReturnType<typeof loadCompiledTask>> {
  const task = loadCompiledTask(taskId);
  if (!task) throw httpErr(404, { ok: false, message: `task ${taskId} not found` });
  if (task.task_kind !== "adherence") {
    throw httpErr(400, {
      ok: false,
      message: `task ${taskId} is not an adherence task (task_kind=${task.task_kind ?? "phenotype"})`,
    });
  }
  return task;
}

export const adherenceRoutes: RouteEntry[] = [
  // ── Framework (read) ──────────────────────────────────────────────────────
  {
    method: "GET",
    pattern: "/api/tasks/:taskId/adherence",
    handler: async (_body, _req, p) => {
      adherenceTaskOrFail(p.taskId);
      const skill = loadAdherenceSkill(p.taskId);
      const questions_by_tier: Record<number, unknown[]> = {};
      for (const [tier, qs] of skill.questions_by_tier) {
        questions_by_tier[tier] = qs;
      }
      return {
        ok: true,
        task_id: p.taskId,
        questions_by_tier,
        // `questions_read` is what the ENGINE actually reads, computed from the
        // rule's own expressions. `supporting_questions` beside it is a
        // hand-written declaration and drifts from them (4 of 12 rules did), so
        // the pane renders the two differently instead of presenting the
        // declaration as if it decided the verdict. Computed here rather than in
        // the client so there is one expression parser, not two.
        rules: skill.rules.map((r) => ({ ...r, questions_read: questionsReadBy(r) })),
        attribution_categories: skill.attribution_categories,
      };
    },
  },

  // ── Reviewer actions ──────────────────────────────────────────────────────
  {
    method: "POST",
    pattern: "/api/reviews/:patientId/:taskId/adherence/question-answer",
    handler: async (body, _req, p, query) => {
      const sid = sessionIdOf(query);
      return withReviewsRoot(sessionReviewsRoot(sid), async () => {
        const task = adherenceTaskOrFail(p.taskId);
        const b = (body ?? {}) as Partial<QuestionAnswer> & { question_id?: string };
        if (!b.question_id) throw httpErr(400, { ok: false, message: "question_id required" });
        // Resolve tier from the skill so the caller doesn't have to re-send it.
        const skill = loadAdherenceSkill(p.taskId);
        let tier: number | undefined;
        let def: QuestionDefinition | undefined;
        for (const [t, qs] of skill.questions_by_tier) {
          const hit = qs.find((q) => q.question_id === b.question_id);
          if (hit) { tier = t; def = hit; break; }
        }
        if (tier === undefined) {
          throw httpErr(404, {
            ok: false, message: `question ${b.question_id} not found in task ${p.taskId}`,
          });
        }
        // An event-scoped question has no period-level answer. The MCP tool
        // already rejects one and the pane does not render a row for it, so this
        // route was the one door left open — and a period answer written through
        // it is dead: the engine withholds event-scoped patient-level answers
        // from anchored events, `periodRequiredQuestions` skips them, and no
        // window rule reads one. It would sit in question_answers next to the
        // DERIVED patient-level value (T1-WorstControlLevel) with nothing to say
        // which governs, which is precisely the contradiction the derived value
        // was introduced to remove.
        if (def?.event_scoped) {
          throw httpErr(400, {
            ok: false,
            message: `question ${b.question_id} is answered PER EVENT, not for the period`,
            hint: "Use the event-verdict route for each event that names it. The "
              + "patient-level value is DERIVED from those events, never written here.",
          });
        }
        const questionIds: string[] = [];
        const eventScopedQuestionIds: string[] = [];
        for (const [, qs] of skill.questions_by_tier) for (const q of qs) {
          questionIds.push(q.question_id);
          if (q.event_scoped) eventScopedQuestionIds.push(q.question_id);
        }
        const ruleIds = skill.rules.map((r) => r.rule_id);
        const result = mutateReviewState(p.patientId, task, "reviewer", (state) => {
          state.task_kind = "adherence";
          const qa = state.question_answers ?? [];
          const idx = qa.findIndex((a) => a.question_id === b.question_id);
          const prior = idx >= 0 ? qa[idx] : undefined;
          // The agent's write-path checks, for the reviewer too.
          const checked = checkReviewerAnswer({
            patientId: p.patientId, state, question: def!, raw: b.answer ?? null,
          });
          if (!checked.ok) {
            throw httpErr(400, { ok: false, message: checked.message, error_code: checked.error_code });
          }
          const patched: QuestionAnswer = {
            question_id: b.question_id!,
            tier: tier!,
            answer: checked.value,
            // Accepting an answer accepts its basis — see acceptedBasis above.
            ...acceptedBasis({
              prior, body: b,
              shadow: questionShadow(state.agent_question_answers, b.question_id!),
            }),
            verifier_status: b.verifier_status,
            source: "reviewer",
            ts: new Date().toISOString(),
          };
          if (idx >= 0) qa[idx] = patched;
          else qa.push(patched);
          state.question_answers = qa;

          // RECOMPUTE, LIKE THE EVENT ROUTE DOES.
          //
          // Editing an EVENT re-derived that rule plus every derived reader;
          // editing a PERIOD answer re-derived nothing, so the pane went on
          // showing a verdict computed from the agent's answer, under the label
          // "Engine:". A reviewer who corrected T1-ComorbidityAssessed or
          // T2-ComorbidityAddressed saw their correction stored and the verdict
          // it decides unchanged.
          //
          // Scoped to the rules that actually READ this question (plus the
          // derived-value readers, same as the event route): recomputing
          // everything would re-derive rules whose inputs did not move, and
          // mergeRecomputedVerdicts holds a reviewer's own verdict either way,
          // but a narrower blast radius is easier to reason about.
          const readers = skill.rules.filter(
            (r) => questionsReadBy(r).includes(b.question_id!),
          );
          if (readers.length > 0) {
            const affected = [
              ...readers,
              ...rulesReadingQid(skill.rules, DERIVED_WORST_CONTROL_QID)
                .filter((r) => !readers.some((x) => x.rule_id === r.rule_id)),
            ];
            const affectedIds = new Set(affected.map((r) => r.rule_id));
            const events = state.rule_events ?? [];
            const res = evaluateAllRuleEvents(affected, state.question_answers ?? [], events);
            const byId = new Map(res.rule_events.map((e) => [e.event_id, e]));
            state.rule_events = events.map((e) =>
              affectedIds.has(e.rule_id)
                ? { ...(byId.get(e.event_id) ?? e), source: e.source, ts: e.ts }
                : e,
            );
            state.rule_rollups = [
              ...(state.rule_rollups ?? []).filter((r) => !affectedIds.has(r.rule_id)),
              ...res.rule_rollups,
            ];
            state.rule_verdicts = mergeRecomputedVerdicts(
              state.rule_verdicts ?? [], res.rule_verdicts, affectedIds,
            );
            state.validated_rules = reopenRules(state.validated_rules, state.rule_verdicts);
          }
          // An eligibility answer decides every rule, not just its readers.
          applyEligibilityGate(state as unknown as GatedState, skill.rules);

          const validated = new Set(state.validated_questions ?? []);
          validated.add(b.question_id!);
          state.validated_questions = [...validated];
          // Maintain review_status so the patient shows validated OUTSIDE this
          // pane once every question + rule is validated (see review-completion).
          if (state.review_status !== "locked") {
            const derived = deriveAdherenceReviewStatus(state, { questionIds, ruleIds, eventScopedQuestionIds });
            if (derived) state.review_status = derived;
          }
        });
        return { ok: true, version: result.version };
      });
    },
  },

  {
    method: "POST",
    pattern: "/api/reviews/:patientId/:taskId/adherence/rule-verdict",
    handler: async (body, _req, p, query) => {
      const sid = sessionIdOf(query);
      return withReviewsRoot(sessionReviewsRoot(sid), async () => {
        const task = adherenceTaskOrFail(p.taskId);
        const b = (body ?? {}) as {
          rule_id?: string;
          verdict?: RuleVerdict["verdict"];
          attribution?: AttributionCategory;
          rationale?: string;
        };
        if (!b.rule_id) throw httpErr(400, { ok: false, message: "rule_id required" });
        if (b.verdict !== "CONCORDANT" && b.verdict !== "NON_CONCORDANT" && b.verdict !== "EXCLUDED") {
          throw httpErr(400, { ok: false, message: "verdict must be CONCORDANT | NON_CONCORDANT | EXCLUDED" });
        }
        const skill = loadAdherenceSkill(p.taskId);
        const questionIds: string[] = [];
        const eventScopedQuestionIds: string[] = [];
        for (const [, qs] of skill.questions_by_tier) for (const q of qs) {
          questionIds.push(q.question_id);
          if (q.event_scoped) eventScopedQuestionIds.push(q.question_id);
        }
        const ruleIds = skill.rules.map((r) => r.rule_id);
        const result = mutateReviewState(p.patientId, task, "reviewer", (state) => {
          state.task_kind = "adherence";
          const verdicts = state.rule_verdicts ?? [];
          const idx = verdicts.findIndex((v) => v.rule_id === b.rule_id);
          // What the engine says NOW, so a later answer edit can tell an
          // acceptance (follows the engine) from an override (held) — see
          // mergeRecomputedVerdicts. For an ineligible patient that is
          // EXCLUDED on every rule (applyEligibilityGate).
          const rule = skill.rules.find((r) => r.rule_id === b.rule_id);
          const engineNow: Pick<RuleVerdict, "verdict" | "attribution"> | undefined = !rule ? undefined
            : eligibilityGateCloses(skill.rules, state.question_answers ?? [])
              ? { verdict: "EXCLUDED" }
              : evaluateAllRuleEvents([rule], state.question_answers ?? [], state.rule_events ?? [])
                .rule_verdicts.find((v) => v.rule_id === b.rule_id);
          const patched: RuleVerdict = {
            rule_id: b.rule_id!,
            verdict: b.verdict!,
            // A cause belongs to a NON_CONCORDANT result only. The pane kept the
            // previous one in its draft when the verdict was switched, and this
            // route stored and exported CONCORDANT + DOCUMENTATION_GAP as given.
            attribution: b.verdict === "NON_CONCORDANT" ? b.attribution : undefined,
            rationale: b.rationale,
            source: "reviewer",
            ts: new Date().toISOString(),
            ...(engineNow ? { engine_at_save: { verdict: engineNow.verdict, attribution: engineNow.attribution } } : {}),
          };
          if (idx >= 0) verdicts[idx] = patched;
          else verdicts.push(patched);
          state.rule_verdicts = verdicts;
          const validated = new Set(state.validated_rules ?? []);
          validated.add(b.rule_id!);
          state.validated_rules = [...validated];
          if (state.review_status !== "locked") {
            const derived = deriveAdherenceReviewStatus(state, { questionIds, ruleIds, eventScopedQuestionIds });
            if (derived) state.review_status = derived;
          }
        });
        return { ok: true, version: result.version };
      });
    },
  },

  // POST /api/reviews/:patientId/:taskId/adherence/event-verdict
  //   body: { event_id, answers?: [{question_id, answer}], evaluable?, evaluable_reason? }
  // Reviewer overrides one event's answers (or its evaluability); the
  // deterministic engine then re-derives THAT rule's per-event verdicts,
  // rollup, and mirrored rule_verdict, so the dual-track stays consistent.
  // Marks validated_events. Verdicts are NOT settable here — they are
  // engine-derived; the period-level rule-verdict route remains the
  // reviewer's explicit override channel.
  {
    method: "POST",
    pattern: "/api/reviews/:patientId/:taskId/adherence/event-verdict",
    handler: async (body, _req, p, query) => {
      const sid = sessionIdOf(query);
      return withReviewsRoot(sessionReviewsRoot(sid), async () => {
        const task = adherenceTaskOrFail(p.taskId);
        const b = (body ?? {}) as {
          event_id?: string;
          answers?: Array<{ question_id: string; answer: QuestionAnswer["answer"] }>;
          evaluable?: boolean;
          evaluable_reason?: string;
        };
        if (!b.event_id) throw httpErr(400, { ok: false, message: "event_id required" });
        if (b.evaluable === false && !b.evaluable_reason) {
          throw httpErr(400, { ok: false, message: "evaluable:false requires evaluable_reason" });
        }
        const skill = loadAdherenceSkill(p.taskId);
        const qTier = new Map<string, number>();
        const qDef = new Map<string, QuestionDefinition>();
        for (const [t, qs] of skill.questions_by_tier) for (const q of qs) {
          qTier.set(q.question_id, t);
          qDef.set(q.question_id, q);
        }
        for (const a of b.answers ?? []) {
          if (!qTier.has(a.question_id)) {
            throw httpErr(404, { ok: false, message: `question ${a.question_id} not found in task ${p.taskId}` });
          }
        }
        const questionIds = [...qTier.keys()];
        const eventScopedQuestionIds: string[] = [];
        for (const [, qs] of skill.questions_by_tier) for (const q of qs) {
          if (q.event_scoped) eventScopedQuestionIds.push(q.question_id);
        }
        const ruleIds = skill.rules.map((r) => r.rule_id);
        const result = mutateReviewState(p.patientId, task, "reviewer", (state) => {
          state.task_kind = "adherence";
          const events = [...(state.rule_events ?? [])];
          const idx = events.findIndex((e) => e.event_id === b.event_id);
          if (idx < 0) throw httpErr(404, { ok: false, message: `event ${b.event_id} not found` });
          const ev = { ...events[idx] };
          // The agent's write-path checks, for the reviewer too. The other
          // answers of this same save are in flight: a contradiction split
          // across two of them is still a contradiction.
          const inFlight = (b.answers ?? []).map((x) => ({
            question_id: x.question_id, tier: qTier.get(x.question_id)!, answer: x.answer,
          })) as QuestionAnswer[];
          for (const a of b.answers ?? []) {
            const checked = checkReviewerAnswer({
              patientId: p.patientId, state, question: qDef.get(a.question_id)!, raw: a.answer,
              inFlight: inFlight.filter((x) => x.question_id !== a.question_id),
            });
            if (!checked.ok) {
              throw httpErr(400, { ok: false, message: checked.message, error_code: checked.error_code });
            }
            a.answer = checked.value;
          }
          for (const a of b.answers ?? []) {
            const priorA = (ev.answers ?? []).find((x) => x.question_id === a.question_id);
            const answers = (ev.answers ?? []).filter((x) => x.question_id !== a.question_id);
            // Same decision as the period route: accepting an answer accepts its
            // basis. This event's own agent shadow is the endorsement source —
            // event answers shadow patient-level ones, so a period-level draft
            // must not supply the basis for an event's answer.
            answers.push({
              question_id: a.question_id,
              tier: qTier.get(a.question_id)!,
              answer: a.answer,
              ...acceptedBasis({
                prior: priorA, body: a,
                shadow: Object.keys(state.agent_rule_events ?? {}).sort().flatMap((id) =>
                  ((state.agent_rule_events![id] ?? []).find((e) => e.event_id === b.event_id)
                    ?.answers ?? []).filter((x) => x.question_id === a.question_id)),
              }),
              source: "reviewer",
              ts: new Date().toISOString(),
            });
            ev.answers = answers;
          }
          // Not evaluable: only the REVIEWER'S OWN strike is recorded as one.
          // A save that sends back the engine's own ruling for the row (the pane
          // shows gated and censored rows as not evaluable, with the engine's
          // reason) changes nothing — recording it as a strike dropped those rows'
          // control levels from T1-WorstControlLevel (see isReviewerStrike).
          if (b.evaluable === false) {
            const rowRule = skill.rules.find((r) => r.rule_id === ev.rule_id);
            const engineReasons = new Set(
              [rowRule?.event_censored_reason].filter((x): x is string => typeof x === "string"));
            const echoesEngine = ev.evaluable === false && ev.reviewer_not_evaluable !== true
              && b.evaluable_reason === ev.evaluable_reason
              && !isReviewerStrike({ ...ev, source: "reviewer", reviewer_not_evaluable: undefined }, engineReasons);
            if (!echoesEngine) {
              ev.evaluable = false;
              ev.evaluable_reason = b.evaluable_reason;
              ev.reviewer_not_evaluable = true;
            }
          } else if (b.evaluable === true) {
            // Un-striking. If the engine's gate rules the row out, the
            // recomputation below marks it again — as the engine's, not a strike.
            ev.evaluable = true;
            ev.evaluable_reason = undefined;
            ev.reviewer_not_evaluable = false;
          }
          ev.source = "reviewer";
          ev.ts = new Date().toISOString();
          events[idx] = ev;
          // Re-derive this rule's per-event verdicts + rollup + mirrored verdict.
          // The verdict splice goes through mergeRecomputedVerdicts, which holds
          // a reviewer's own verdict against the recomputation (the KNOWN GAP
          // recorded here through Task 5's re-review, now closed). Events and
          // rollups ARE refreshed: those are derived, and a reviewer's per-event
          // judgment lives in the event's own answers, which the recomputation
          // reads rather than replaces.
          const rule = skill.rules.find((r) => r.rule_id === ev.rule_id);
          if (rule) {
            // Rules to recompute: the edited one, PLUS any rule whose gate reads
            // an engine-derived value. Editing one event's control level changes
            // the patient's worst control level, which decides whether the
            // comorbidity / referral rules count this patient at all — leaving
            // them on the pre-edit value would report an applicability decision
            // the current annotations no longer support.
            const affected = [
              rule,
              ...rulesReadingQid(skill.rules, DERIVED_WORST_CONTROL_QID)
                .filter((r) => r.rule_id !== rule.rule_id),
            ];
            const affectedIds = new Set(affected.map((r) => r.rule_id));
            // The FULL event list, not just this rule's: the derived value is
            // reduced from every event the patient has.
            const res = evaluateAllRuleEvents(affected, state.question_answers ?? [], events);
            const byId = new Map(res.rule_events.map((e) => [e.event_id, e]));
            state.rule_events = events.map((e) =>
              affectedIds.has(e.rule_id)
                ? { ...(byId.get(e.event_id) ?? e), source: e.source, ts: e.ts }
                : e,
            );
            state.rule_rollups = [
              ...(state.rule_rollups ?? []).filter((r) => !affectedIds.has(r.rule_id)),
              ...res.rule_rollups,
            ];
            state.rule_verdicts = mergeRecomputedVerdicts(
              state.rule_verdicts ?? [], res.rule_verdicts, affectedIds,
            );
            state.validated_rules = reopenRules(state.validated_rules, state.rule_verdicts);
            // ALWAYS, not only when something was derived: when no row has a
            // control level any more the engine derives nothing, and the old value
            // stayed in the state and the return package (reproduced 2026-12-22).
            {
              const derivedIds = new Set([DERIVED_WORST_CONTROL_QID, ...res.derived_answers.map((a) => a.question_id)]);
              state.question_answers = [
                ...(state.question_answers ?? []).filter((a) => !derivedIds.has(a.question_id)),
                ...res.derived_answers,
              ];
            }
          } else {
            state.rule_events = events;
          }
          // Keep an ineligible patient excluded: the recomputation above knows
          // nothing of the eligibility gate.
          applyEligibilityGate(state as unknown as GatedState, skill.rules);
          // "not_indicated" is checked when it is SAVED (writeGuards), but an
          // event edited afterwards can make the worst control level contradict
          // it — the pair the guard forbids then sat in the gold, the referral
          // rule EXCLUDED, and the patient still completed (reproduced
          // 2026-12-22). Reopen the question instead: it must be answered again,
          // and the guard explains why not_indicated no longer fits.
          {
            const qa = state.question_answers ?? [];
            const referral = qa.find((a) => a.question_id === "T2-SpecialtyReferral");
            const worst = qa.find((a) => a.question_id === DERIVED_WORST_CONTROL_QID)?.answer;
            if (referral?.answer === "not_indicated"
                && (worst === "not_well_controlled" || worst === "very_poorly_controlled")) {
              state.validated_questions = (state.validated_questions ?? [])
                .filter((q) => q !== "T2-SpecialtyReferral");
            }
          }
          const validated = new Set(state.validated_events ?? []);
          validated.add(b.event_id!);
          state.validated_events = [...validated];
          if (state.review_status !== "locked") {
            const derived = deriveAdherenceReviewStatus(state, { questionIds, ruleIds, eventScopedQuestionIds });
            if (derived) state.review_status = derived;
          }
        });
        return { ok: true, version: result.version };
      });
    },
  },

  // POST /api/reviews/:patientId/:taskId/adherence/seed-events
  //   body: {}
  // Blind-annotation mode (spec 2026-08-24 Task 5): seeds rule_events with
  // the deterministic ETL work-list (rules × the patient's anchor lists) —
  // NO agent output. 409s if rule_events is already non-empty, so a
  // reviewer's in-progress or completed work is never clobbered. See the
  // route-list comment above for the full workflow this enables.
  {
    method: "POST",
    pattern: "/api/reviews/:patientId/:taskId/adherence/seed-events",
    handler: async (_body, _req, p, query) => {
      const sid = sessionIdOf(query);
      return withReviewsRoot(sessionReviewsRoot(sid), async () => {
        const task = adherenceTaskOrFail(p.taskId);
        const skill = loadAdherenceSkill(p.taskId);
        let eventCount = 0;
        const result = mutateReviewState(p.patientId, task, "reviewer", (state) => {
          if ((state.rule_events ?? []).length > 0) {
            throw httpErr(409, {
              ok: false,
              message: `rule_events already seeded for patient ${p.patientId} × task ${p.taskId}; refusing to overwrite`,
            });
          }
          const anchorsRaw = readAnchors(p.patientId);
          const anchors = Object.fromEntries(
            Object.entries(anchorsRaw).map(([k, v]) => [k, toAnchorEntries(v)]),
          );
          const worklist = expandEventWorklist(skill.rules, anchors);
          eventCount = worklist.length;
          state.task_kind = "adherence";
          state.rule_events = worklist;
          // Provenance stamp (spec 2026-08-24 Task 5 review, Important 2):
          // an ETL re-run or rubric bump between the agent's seed and this
          // gold seed would otherwise silently shift the denominator, and
          // Task 7's enumeration axis would misreport the shift as
          // human-vs-agent disagreement instead of a seed mismatch. The
          // runner (packages/infra-batch-run/src/runs.ts) stamps the same
          // shape at its own seed site.
          state.rule_events_provenance = {
            seeded_by: "blind-seed-route",
            ts: new Date().toISOString(),
            guideline_sha: (() => {
              const eff = resolveRubricRoot(p.taskId, sid);
              return computeTaskSha(guidelineDir(p.taskId),
                eff !== baselineRubricRoot(p.taskId) ? { referencesFrom: `${eff}/references` } : {});
            })(),
            anchor_lists: Object.fromEntries(
              Object.entries(anchors).map(([name, entries]) => [name, entries.length]),
            ),
            worklist_hash: computeWorklistHash(worklist),
          };
          // Deliberately NOT computing rule_rollups/rule_verdicts here — no
          // answers exist yet to derive them from. Those populate
          // per-event as the annotator saves each event through the
          // existing event-verdict route above; the gold's own verdicts
          // for cross-session IAA/compare are derived downstream by
          // Task 6/7 tooling, not by this route.
        });
        return { ok: true, version: result.version, events: eventCount };
      });
    },
  },
];
