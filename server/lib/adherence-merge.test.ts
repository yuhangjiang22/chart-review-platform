import { describe, it, expect } from "vitest";
import {
  mergeRecomputedVerdicts, reconcileAdherenceImport, reopenRules, applyEligibilityGate,
  reopenContradictedQuestions,
} from "./adherence-merge.js";
import { loadAdherenceSkill } from "@chart-review/pipeline-extract-adherence";
import type { QuestionAnswer, RuleEvent, RuleVerdict } from "@chart-review/platform-types";
import type { RuleDefinition } from "@chart-review/rule-engine";

// Saving ONE event re-derives that rule plus every rule whose gate reads the
// derived worst control level, and the verdict list was spliced wholesale — so a
// verdict the reviewer had explicitly overridden was replaced by the engine's.
// Three things hid it: the row still read "✓ Accepted" (validated_rules is not
// touched), the readout was labelled "Engine:" for every verdict including a
// reviewer's, and the IAA route counts only source === "reviewer" verdicts, so the
// rule did not become a disagreement — it left the comparison and shrank the
// denominator.

const v = (rule_id: string, verdict: RuleVerdict["verdict"], source?: RuleVerdict["source"]): RuleVerdict =>
  ({ rule_id, verdict, ...(source ? { source } : {}) });

const byId = (list: RuleVerdict[]) =>
  Object.fromEntries(list.map((x) => [x.rule_id, `${x.verdict}/${x.source ?? "-"}`]));

describe("a reviewer's verdict survives a recomputation", () => {
  it("holds the reviewer's and takes the engine's for everything else", () => {
    const out = mergeRecomputedVerdicts(
      [v("R-Mine", "NON_CONCORDANT", "reviewer"), v("R-Auto", "CONCORDANT", "rule_engine")],
      [v("R-Mine", "CONCORDANT", "rule_engine"), v("R-Auto", "NON_CONCORDANT", "rule_engine")],
      new Set(["R-Mine", "R-Auto"]),
    );
    expect(byId(out)).toEqual({
      "R-Mine": "NON_CONCORDANT/reviewer",   // not replaced
      "R-Auto": "NON_CONCORDANT/rule_engine", // refreshed
    });
  });

  it("leaves rules outside the affected set completely alone", () => {
    const out = mergeRecomputedVerdicts(
      [v("R-Other", "EXCLUDED", "rule_engine")],
      [v("R-Edited", "CONCORDANT", "rule_engine")],
      new Set(["R-Edited"]),
    );
    expect(byId(out)).toEqual({
      "R-Other": "EXCLUDED/rule_engine",
      "R-Edited": "CONCORDANT/rule_engine",
    });
  });

  it("does not duplicate a rule when the reviewer holds it", () => {
    // The recomputed entry must be dropped, not appended beside the held one —
    // a duplicate rule_id would make every downstream reader's lookup order-dependent.
    const out = mergeRecomputedVerdicts(
      [v("R-Mine", "EXCLUDED", "reviewer")],
      [v("R-Mine", "CONCORDANT", "rule_engine")],
      new Set(["R-Mine"]),
    );
    expect(out).toHaveLength(1);
    expect(out[0]!.source).toBe("reviewer");
  });

  it("an llm_judge verdict is NOT held — only a human's is", () => {
    const out = mergeRecomputedVerdicts(
      [v("R-Judged", "CONCORDANT", "llm_judge")],
      [v("R-Judged", "NON_CONCORDANT", "rule_engine")],
      new Set(["R-Judged"]),
    );
    expect(out[0]!.verdict).toBe("NON_CONCORDANT");
  });

  it("a reviewer verdict for a rule the recomputation dropped still survives", () => {
    const out = mergeRecomputedVerdicts(
      [v("R-Mine", "NON_CONCORDANT", "reviewer")], [], new Set(["R-Mine"]),
    );
    expect(byId(out)).toEqual({ "R-Mine": "NON_CONCORDANT/reviewer" });
  });

  it("keeps the same rule set — nothing is lost in either direction", () => {
    const stored = [v("A", "CONCORDANT", "reviewer"), v("B", "EXCLUDED", "rule_engine")];
    const out = mergeRecomputedVerdicts(
      stored, [v("A", "EXCLUDED", "rule_engine"), v("B", "CONCORDANT", "rule_engine")],
      new Set(["A", "B"]),
    );
    expect(out.map((x) => x.rule_id).sort()).toEqual(["A", "B"]);
  });
});

// ── reconcileAdherenceImport ───────────────────────────────────────────────
// mergeAdherenceImport folds four arrays that must agree with each other, by
// three different rules. Each is defensible alone; together they can leave the
// derived arrays describing a different event set than the inputs.

const RULE: RuleDefinition = {
  rule_id: "R-Step", description: "regimen matches step at each visit",
  event_anchor: "visits",
  verdict_if: 'StepMatch == "matches"',
  attribution: "DOCUMENTATION_GAP",
  event_scoped_questions: ["StepMatch"],
};

const visit = (n: number, match: string, source?: "reviewer"): RuleEvent => ({
  event_id: `R-Step@2025-0${n}-01`, rule_id: "R-Step",
  anchor: { type: "visits", date: `2025-0${n}-01`, origin: "omop" },
  answers: [{ question_id: "StepMatch", tier: 2, answer: match, source: source ?? "agent" }],
  ...(source ? { source } : {}),
});

describe("reconcileAdherenceImport", () => {
  it("the rollup stops describing an event set that no longer exists", () => {
    // The live shape: the reviewer edited one event, so the merge KEPT that
    // rule's existing rollup — computed when the patient had 1 event — while its
    // events came from the new draft's work-list, which enumerates 3.
    const merged = {
      question_answers: [],
      rule_events: [visit(1, "matches", "reviewer"), visit(2, "under_treated"), visit(3, "matches")],
      rule_rollups: [{
        rule_id: "R-Step", n_events: 1, n_evaluable: 1, n_concordant: 1,
        n_non_concordant: 0, n_excluded: 0, rate: 1, period_verdict: "CONCORDANT" as const,
      }],
      rule_verdicts: [{ rule_id: "R-Step", verdict: "CONCORDANT" as const, source: "rule_engine" as const }],
    };
    const out = reconcileAdherenceImport(merged, [RULE]);
    const roll = out.rule_rollups![0]!;
    expect(roll.n_events).toBe(3);                       // was 1
    expect(roll.n_concordant).toBe(2);
    expect(roll.rate).toBeCloseTo(2 / 3);
    expect(roll.period_verdict).toBe("NON_CONCORDANT");  // one visit under-treated
    expect(out.rule_verdicts![0]!.verdict).toBe("NON_CONCORDANT"); // verdict agrees
  });

  it("keeps the reviewer's event answers AND their source, so the next import still wins", () => {
    const merged = {
      question_answers: [],
      rule_events: [visit(1, "matches", "reviewer"), visit(2, "matches")],
      rule_rollups: [], rule_verdicts: [],
    };
    const out = reconcileAdherenceImport(merged, [RULE]);
    const mine = out.rule_events!.find((e) => e.event_id === "R-Step@2025-01-01")!;
    expect(mine.source).toBe("reviewer");
    expect(mine.answers![0]!.answer).toBe("matches");
    expect(mine.verdict).toBe("CONCORDANT");   // and it got judged
  });

  it("a reviewer's rule verdict still stands after the recompute", () => {
    const merged = {
      question_answers: [],
      rule_events: [visit(1, "under_treated")],
      rule_rollups: [],
      rule_verdicts: [{ rule_id: "R-Step", verdict: "EXCLUDED" as const, source: "reviewer" as const }],
    };
    const out = reconcileAdherenceImport(merged, [RULE]);
    expect(out.rule_verdicts![0]!.verdict).toBe("EXCLUDED");
    expect(out.rule_verdicts![0]!.source).toBe("reviewer");
    // and the engine's own answer is still visible in the rollup
    expect(out.rule_rollups![0]!.period_verdict).toBe("NON_CONCORDANT");
  });

  it("does NOT recompute an eligibility-excluded patient", () => {
    // The runner blankets every rule EXCLUDED when the eligibility gate fails,
    // which a per-rule engine pass does not reproduce — recomputing would
    // silently un-exclude the patient.
    const merged = {
      adherence_excluded: true,
      question_answers: [],
      rule_events: [visit(1, "under_treated")],
      rule_rollups: [],
      rule_verdicts: [{ rule_id: "R-Step", verdict: "EXCLUDED" as const, source: "rule_engine" as const }],
    };
    const out = reconcileAdherenceImport(merged, [RULE]);
    expect(out.rule_verdicts![0]!.verdict).toBe("EXCLUDED");
    expect(out.rule_rollups).toEqual([]);
  });

  it("leaves a period-only draft alone — no events means no event-level information", () => {
    const merged = {
      question_answers: [{ question_id: "Q", tier: 1, answer: true }],
      rule_events: [], rule_rollups: [], rule_verdicts: [],
    };
    expect(reconcileAdherenceImport(merged, [RULE])).toEqual(merged);
  });
});

describe("an ACCEPTED verdict follows the engine; an OVERRIDE is held", () => {
  const rv = (verdict: RuleVerdict["verdict"], extra: Partial<RuleVerdict> = {}): RuleVerdict =>
    ({ rule_id: "R-T2-WrittenActionPlan", verdict, source: "reviewer", ...extra });
  const engine = (verdict: RuleVerdict["verdict"], attribution?: RuleVerdict["attribution"]): RuleVerdict =>
    ({ rule_id: "R-T2-WrittenActionPlan", verdict, attribution, source: "rule_engine" });
  const affected = new Set(["R-T2-WrittenActionPlan"]);

  it("an acceptance whose engine result moved is replaced and reopened (the 2026-12-22 repro)", () => {
    const accepted = rv("NON_CONCORDANT", {
      attribution: "DOCUMENTATION_GAP",
      engine_at_save: { verdict: "NON_CONCORDANT", attribution: "DOCUMENTATION_GAP" },
    });
    const merged = mergeRecomputedVerdicts([accepted], [engine("CONCORDANT")], affected);
    expect(merged).toEqual([engine("CONCORDANT")]);
    expect(reopenRules(["R-T2-WrittenActionPlan", "R-other"], [...merged, { rule_id: "R-other", verdict: "CONCORDANT", source: "reviewer" }]))
      .toEqual(["R-other"]);
  });

  it("an acceptance whose engine result did not move is kept", () => {
    const accepted = rv("CONCORDANT", { engine_at_save: { verdict: "CONCORDANT" } });
    expect(mergeRecomputedVerdicts([accepted], [engine("CONCORDANT")], affected)).toEqual([accepted]);
  });

  it("an override is held even when the engine result moves", () => {
    const override = rv("CONCORDANT", { engine_at_save: { verdict: "NON_CONCORDANT", attribution: "DOCUMENTATION_GAP" } });
    expect(mergeRecomputedVerdicts([override], [engine("EXCLUDED")], affected)).toEqual([override]);
  });

  it("changing only the cause is an override", () => {
    const override = rv("NON_CONCORDANT", {
      attribution: "PATIENT_FACTOR",
      engine_at_save: { verdict: "NON_CONCORDANT", attribution: "DOCUMENTATION_GAP" },
    });
    expect(mergeRecomputedVerdicts([override], [engine("CONCORDANT")], affected)).toEqual([override]);
  });

  it("a reviewer verdict saved before engine_at_save existed is held, as before", () => {
    const legacy = rv("NON_CONCORDANT");
    expect(mergeRecomputedVerdicts([legacy], [engine("CONCORDANT")], affected)).toEqual([legacy]);
  });
});

describe("the eligibility gate follows the reviewer's answers (2026-12-22 repro)", () => {
  const skill = loadAdherenceSkill("asthma-adherence");
  const A = (question_id: string, answer: QuestionAnswer["answer"]): QuestionAnswer =>
    ({ question_id, tier: 0, answer, source: "reviewer" });
  const eligible = [A("T0-AsthmaDx", true), A("T0-AgeOk", true), A("T0-LookbackHasNotes", true)];
  const scored = (): RuleVerdict[] => skill.rules.map((r) => ({ rule_id: r.rule_id, verdict: "CONCORDANT", source: "rule_engine" }));

  it("an ineligible answer makes EVERY rule EXCLUDED, and reopens accepted ones", () => {
    const state = {
      question_answers: [A("T0-AsthmaDx", true), A("T0-AgeOk", false), A("T0-LookbackHasNotes", true)],
      rule_verdicts: scored().map((v) => v.rule_id === "R-T2-WrittenActionPlan"
        ? { ...v, source: "reviewer" as const, engine_at_save: { verdict: "CONCORDANT" as const } } : v),
      rule_events: [], rule_rollups: [], validated_rules: ["R-T2-WrittenActionPlan"],
    };
    expect(applyEligibilityGate(state, skill.rules)).toBe(true);
    expect(state.rule_verdicts.every((v) => v.verdict === "EXCLUDED")).toBe(true);
    expect((state as { adherence_excluded?: boolean }).adherence_excluded).toBe(true);
    expect(state.validated_rules).toEqual([]);
  });

  it("an agent-excluded patient the reviewer finds eligible is recomputed", () => {
    const state = {
      adherence_excluded: true as boolean | undefined,
      question_answers: eligible,
      rule_verdicts: skill.rules.map((r) => ({ rule_id: r.rule_id, verdict: "EXCLUDED" as const, source: "rule_engine" as const })),
      rule_events: [{ event_id: "R-T2-WrittenActionPlan@window", rule_id: "R-T2-WrittenActionPlan", anchor: { type: "window" } }] as RuleEvent[],
      rule_rollups: [],
    };
    expect(applyEligibilityGate(state, skill.rules)).toBe(true);
    expect(state.adherence_excluded).toBeUndefined();
    expect(state.rule_verdicts.find((v) => v.rule_id === "R-T0-Eligible")!.verdict).toBe("CONCORDANT");
  });

  it("an undecidable gate (an eligibility answer with no value) leaves an eligible patient alone", () => {
    const state = { question_answers: [A("T0-AsthmaDx", true), A("T0-AgeOk", null), A("T0-LookbackHasNotes", true)],
      rule_verdicts: scored(), rule_events: [], rule_rollups: [] };
    expect(applyEligibilityGate(state, skill.rules)).toBe(false);
    expect(state.rule_verdicts.every((v) => v.verdict === "CONCORDANT")).toBe(true);
  });
});

describe("an answer an event edit has contradicted is reopened", () => {
  const A = (question_id: string, answer: QuestionAnswer["answer"]): QuestionAnswer =>
    ({ question_id, tier: 2, answer, source: "reviewer" });
  const row = (evaluable: boolean, prescribed: boolean): RuleEvent => ({
    event_id: `e-${evaluable}-${prescribed}`, rule_id: "R-T1-ControllerAtUncontrolledVisit",
    anchor: { type: "asthma_encounters", date: "2026-01-10" }, evaluable,
    answers: [{ question_id: "T1-ControllerPrescribed", tier: 1, answer: prescribed }],
  }) as RuleEvent;

  it("not_applicable beside a row that owes a controller and has none", () => {
    const state = {
      question_answers: [A("T2-ContraindicationDocumented", "not_applicable")],
      rule_events: [row(true, false)],
      validated_questions: ["T2-ContraindicationDocumented", "T2-WrittenActionPlan"],
    };
    expect(reopenContradictedQuestions(state)).toEqual(["T2-ContraindicationDocumented"]);
    expect(state.validated_questions).toEqual(["T2-WrittenActionPlan"]);
  });

  it("not_applicable stays when the only 'no controller' is on a row that owed none", () => {
    const state = {
      question_answers: [A("T2-ContraindicationDocumented", "not_applicable")],
      rule_events: [row(false, false), row(true, true)],
      validated_questions: ["T2-ContraindicationDocumented"],
    };
    expect(reopenContradictedQuestions(state)).toEqual([]);
    expect(state.validated_questions).toEqual(["T2-ContraindicationDocumented"]);
  });

  it("not_indicated beside a worst control level that is not well controlled", () => {
    const state = {
      question_answers: [A("T2-SpecialtyReferral", "not_indicated"),
        { question_id: "T1-WorstControlLevel", tier: 1, answer: "very_poorly_controlled", source: "derived" as const }],
      rule_events: [], validated_questions: ["T2-SpecialtyReferral"],
    };
    expect(reopenContradictedQuestions(state)).toEqual(["T2-SpecialtyReferral"]);
    expect(state.validated_questions).toEqual([]);
  });
});
