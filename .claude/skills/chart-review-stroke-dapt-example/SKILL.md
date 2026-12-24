---
name: chart-review-stroke-dapt-example
description: >
  EXAMPLE question task. Dual antiplatelet therapy within 24 hours of the time
  last known well, after minor ischaemic stroke or high-risk TIA. Activate when
  answering the S1-S6 and C1-C2 questions for one emergency department visit
  from the visit's notes.
---

# Stroke dual antiplatelet therapy (example task)

You answer the questions in `references/questions/` for one emergency
department visit, from the notes of that visit only.

## Procedure

1. Call `list_questions` and read every question's `retrieval_hints`.
2. Call `list_notes`, then read the notes. The triage note, the emergency
   physician note, the neurology consult and the medication administration
   record usually hold the answers.
3. Answer S1 and S2 first (does the rule apply; is there a reason not to treat).
4. Answer S3 and S4 with the exact times written in the notes. Do not estimate
   a time that is not written; answer `not_documented` or `not_given`.
5. Answer S5 from your own S3 and S4, then S6.
6. Answer the control questions C1 and C2 from the recorded times.
7. Every answer needs its reasoning and a verbatim quote from the note.

## Answer formats

- Closed questions: one of the listed values.
- S3: `YYYY-MM-DDTHH:MM`, or `not_documented`.
- S4: `YYYY-MM-DDTHH:MM; <number> mg` (the time both agents were on board and
  the loading dose of the second agent), or `not_given`.
