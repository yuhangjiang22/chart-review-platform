import { describe, it, expect } from "vitest";
import { deriveWorstControlLevel, isReviewerStrike, ENGINE_NOT_EVALUABLE_REASON } from "./index.js";
import type { RuleEvent } from "@chart-review/platform-types";

// Saving a row the engine had ruled out used to read as the reviewer striking
// it, and its control level left T1-WorstControlLevel (reproduced 2026-12-22).
const row = (extra: Partial<RuleEvent>, level = "not_well_controlled"): RuleEvent => ({
  event_id: `e-${Math.random()}`, rule_id: "R", anchor: { type: "asthma_encounters", date: "2026-03-20" },
  answers: [{ question_id: "T1-ControlLevel", tier: 1, answer: level }], ...extra,
}) as RuleEvent;
const well = row({ evaluable: true }, "well_controlled");
const CENSOR = "the 3-month judgment window runs past the end of observation";

describe("a reviewer strike vs a saved engine ruling", () => {
  it("a reviewer-saved row the ENGINE ruled out keeps its control level", () => {
    const gated = row({ evaluable: false, evaluable_reason: ENGINE_NOT_EVALUABLE_REASON, source: "reviewer", reviewer_not_evaluable: false });
    expect(deriveWorstControlLevel([well, gated])).toBe("not_well_controlled");
  });
  it("a legacy reviewer-saved row with an engine reason (no flag) also keeps it", () => {
    const gated = row({ evaluable: false, evaluable_reason: ENGINE_NOT_EVALUABLE_REASON, source: "reviewer" });
    const censored = row({ evaluable: false, evaluable_reason: CENSOR, source: "reviewer" });
    expect(deriveWorstControlLevel([well, gated])).toBe("not_well_controlled");
    expect(deriveWorstControlLevel([well, censored], new Set([CENSOR]))).toBe("not_well_controlled");
  });
  it("the reviewer's own strike is honoured", () => {
    const struck = row({ evaluable: false, evaluable_reason: "no note for this visit", source: "reviewer", reviewer_not_evaluable: true });
    expect(isReviewerStrike(struck)).toBe(true);
    expect(deriveWorstControlLevel([well, struck])).toBe("well_controlled");
    const legacy = row({ evaluable: false, evaluable_reason: "no note for this visit", source: "reviewer" });
    expect(deriveWorstControlLevel([well, legacy])).toBe("well_controlled");
  });
});
