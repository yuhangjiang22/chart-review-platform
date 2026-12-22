import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadAdherenceSkill } from "@chart-review/pipeline-extract-adherence";

// EPR-3 sets the specialist-referral threshold by age: step 3 or higher for
// children 0-4, step 4 or higher from age 5 (referral criteria; long-term
// management recommendation; Figures 4-1a vs 4-1b; unchanged in the 2020
// Focused Update). Until asthma-v0.6.4 the referral question said "Step 4+"
// for every age while the step-therapy criterion beside it said 0-4 = step 3+,
// so a well-controlled 2-4-year-old on step 3 with no referral was filed as
// "not indicated" instead of as a missed referral. Pin the two to each other.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const criterion = fs.readFileSync(
  path.join(root, ".claude/skills/chart-review-asthma-adherence/references/criteria/T2-StepTherapyMatch.md"), "utf8");

describe("asthma specialist-referral threshold", () => {
  it("the step-therapy criterion says step 3+ for ages 0-4", () => {
    const ladder04 = criterion.slice(criterion.indexOf("## Ladder — ages 0–4"), criterion.indexOf("## Ladder — ages 5–11"));
    expect(ladder04).toMatch(/Specialist consult: required at step 3\+/);
  });

  it("the referral question uses the same age-banded threshold", () => {
    const skill = loadAdherenceSkill("asthma-adherence");
    const q = [...skill.questions_by_tier.values()].flat().find((x) => x.question_id === "T2-SpecialtyReferral")!;
    const text = q.text.replace(/\s+/g, " ");
    expect(text).toMatch(/Step 3\+ for ages 2-4/);
    expect(text).toMatch(/below Step 3 for age_2_4, below Step 4 otherwise/);
    expect(String(q.retrieval_hints).replace(/\s+/g, " ")).toMatch(/below Step 3 \(age_2_4\) \/ Step 4/);
  });
});
