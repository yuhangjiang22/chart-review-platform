import { describe, it, expect } from "vitest";
import { adherenceRoutes } from "./adherence-routes.js";
import { checkReviewerAnswer } from "@chart-review/mcp-core-adherence";
import { loadAdherenceSkill } from "@chart-review/pipeline-extract-adherence";

// The review pane's answers become the gold the agent is measured against, and
// until 2026-12-22 they were stored unchecked: a spirometry "date" of free text
// scored CONCORDANT, and not_applicable could sit beside "no controller".

const skill = loadAdherenceSkill("asthma-adherence");
const q = (id: string) => [...skill.questions_by_tier.values()].flat().find((x) => x.question_id === id)!;
const state = (extra: Record<string, unknown> = {}) => ({ rule_events: [], question_answers: [], ...extra }) as never;

describe("checkReviewerAnswer", () => {
  it("refuses a spirometry answer that is not a date", () => {
    const r = checkReviewerAnswer({ patientId: "patient_fake_asthma_01", state: state(), question: q("T1-SpirometryDate"), raw: "not sure, ask Dr. X" });
    expect(r).toMatchObject({ ok: false, error_code: "not_a_date" });
  });
  it("accepts an ISO date and a blank", () => {
    for (const raw of [null, undefined]) {
      expect(checkReviewerAnswer({ patientId: "patient_fake_asthma_01", state: state(), question: q("T1-SpirometryDate"), raw }))
        .toEqual({ ok: true, value: null });
    }
  });
  it("refuses a value outside an enum", () => {
    expect(checkReviewerAnswer({ patientId: "p", state: state(), question: q("T2-InhalerTechniqueChecked"), raw: "yes" }))
      .toMatchObject({ ok: false, error_code: "invalid_value" });
  });
  it("refuses not_applicable beside a committed 'no controller'", () => {
    const s = state({ rule_events: [{ event_id: "e", answers: [{ question_id: "T1-ControllerPrescribed", answer: false }] }] });
    expect(checkReviewerAnswer({ patientId: "p", state: s, question: q("T2-ContraindicationDocumented"), raw: "not_applicable" }))
      .toMatchObject({ ok: false, error_code: "contradicts_controller_answer" });
  });
  it("accepts not_applicable when the only 'no controller' is on a row that owed none (2026-12-22 repro)", () => {
    const s = state({ rule_events: [{ event_id: "e", evaluable: false, evaluable_reason: "event_evaluable_if not met",
      answers: [{ question_id: "T1-ControllerPrescribed", answer: false }] }] });
    expect(checkReviewerAnswer({ patientId: "p", state: s, question: q("T2-ContraindicationDocumented"), raw: "not_applicable" }))
      .toEqual({ ok: true, value: "not_applicable" });
  });
  it("does NOT apply the anchor floor to a reviewer (the gold may disagree with the ETL)", () => {
    expect(checkReviewerAnswer({ patientId: "patient_fake_asthma_01", state: state(), question: q("T1-ExacerbationsCount"), raw: 0 }))
      .toEqual({ ok: true, value: 0 });
  });
});

describe("the question-answer route runs the check", () => {
  const route = adherenceRoutes.find((r) => r.pattern.endsWith("/question-answer"))!;
  it("400s a non-date spirometry answer before writing", async () => {
    await expect(route.handler(
      { question_id: "T1-SpirometryDate", answer: "not sure, ask Dr. X" }, { headers: {} } as never,
      { patientId: "patient_fake_asthma_01", taskId: "asthma-adherence" },
      new URLSearchParams("session_id=session_does_not_matter"),
    )).rejects.toMatchObject({ status: 400 });
  });
});
