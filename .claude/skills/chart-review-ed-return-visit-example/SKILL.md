---
name: chart-review-ed-return-visit-example
description: >
  EXAMPLE prediction task. Whether an older adult discharged from the
  emergency department returns and is admitted within 9 days, judged from the
  notes available at discharge. Activate when answering that question for one
  visit.
---

# Emergency department return-visit prediction (example task)

You read the notes of one emergency department visit, as they were at
discharge, and predict whether the patient will return to the emergency
department and be admitted to hospital within 9 days.

## Procedure

1. Call `list_questions`. There is one question, `RVA`.
2. Call `list_notes` and read the notes of the visit.
3. Think through what in the notes raises or lowers the chance of a return
   with admission: the illness and how it may progress, the findings at
   discharge, the patient's situation at home, and the discharge plan.
4. Call `set_question_answer` once for `RVA` with `yes` or `no`. In the
   reasoning, name the findings your answer rests on and quote them.
5. Use only what is written in the notes of this visit. Nothing after
   discharge is known to you.
