# Pediatric Asthma Guideline-Adherence Chart Review

**Annotator Guideline (SOP) — for chart reviewers at participating sites**

## 1. What you are doing

For each patient you check the AI agent's answers to 18 asthma guideline-adherence questions against the patient's chart: the structured EHR data (diagnoses, medications, measurements, procedures, encounters) and the clinical notes. You work in the platform's review pane (SITE-GUIDE.md, step 3).

- 14 questions are answered once per patient, for the observation window: the 12 months ending on the patient's index date (the most recent pediatric outpatient visit, set by the cohort extraction). Spirometry looks back 24 months.
- 4 questions are answered per event row — at the patient's asthma visits, steroid courses and controller obligation (Section 3).
- The pane computes each guideline rule's result from the answers. You confirm those last (Section 4).

Your answers become the reference standard the agent is measured against, so do not discuss cases or answers with other reviewers while annotating.

### Order of work

The pane shows, top to bottom: eligibility (with its rule result), the event rows, the per-event rule results, the patient-level questions, and the period rule results. Work in this order:

- Eligibility questions first. If your answers make the patient ineligible, every rule becomes EXCLUDED; the patient still needs every question, row and rule saved to be complete.
- Before the event rows, check T1-SABAOveruse and T1-ExacerbationsCount against the chart: every row's control level depends on them (3.2, risk override).
- Event rows next, in date order.
- The remaining patient-level questions.
- Rule results last — skip the rule rows the pane shows between the sections until every answer is final. A result you overrode stays as you set it, and the causes depend on T2-ContraindicationDocumented, which comes late.

A patient is complete only when every question, every event row and every rule has been saved — including rows the pane already marks as not applying.

## 2. Core rules

- Answer only from what this chart documents. Do not infer beyond the documentation.
- A negative in the structured data is never final. Medication tables are often incomplete while the answer sits in a note — before answering 'false' to any medication question, check the notes' medication lists (progress notes, ED and discharge medication lists, pulmonary notes).
- Prescribing is what is measured, not taking. If a controller was prescribed, it counts even when the chart says it was never picked up, ran out, or is not being taken. Those are adherence findings about the family, not a missing clinician action. A controller the clinician stopped does not count.
- Missing records: a negative answer may mean 'not in the records available to us', not 'not done'. If you truly cannot tell, give the negative or absent answer.
- Citations: accepting a draft answer accepts the agent's citation (marked '· from agent draft'), so accept only when the cited text supports the answer. A note quote opens the note; a structured-data citation shows its table and concept; a quote dated more than a year from the row is marked ⚠. The pane does not take citations of your own: an answer you change is saved without one, unless you change it to another agent's answer, which brings that agent's citation.
- Ambiguous cases: when the chart is genuinely ambiguous or the data look incomplete, give your best answer and note the case for your site's study lead to adjudicate. Keep that note at your site — it names patients.

## 3. Event rows

### 3.1 What the rows are

The events are generated from the structured EHR data, so every reviewer and the AI agent judge exactly the same set. You do not build the list, and you cannot add to it.

| Event | What it is |
|---|---|
| Asthma visit (shown as 'Clinic visit' or 'ED visit') | An asthma-related encounter in the observation window that is not an inpatient stay. Several encounters on one day are one visit. |
| Steroid course | The start of an oral-steroid course attributable to asthma, in the observation window. A new course starts only more than 14 days after the previous one started. |
| Controller obligation (shown as 'Controller due' in the Events tab) | The first exacerbation in the window that is the second within 365 days (an exacerbation is an asthma steroid course, ED visit or admission). At most one per patient. Its deadline is the patient's next outpatient asthma visit after that date (a controller is started at an outpatient visit, not in the ED). |

The pane shows one row (card) per rule per date. A card shows the visit type and date; its questions are shown by ID (hover for the text), and the rule it belongs to is in its tooltip. Each card asks only the questions its rule needs:

| Rule (in the card tooltip) | Rows on | Asks |
|---|---|---|
| R-T1-ControllerAtUncontrolledVisit | each asthma visit | Control level · Controller prescribed |
| R-T2-StepTherapyMatches | each asthma visit | Control level · Step therapy |
| R-T2-FollowupScheduled | each asthma visit, and each steroid course not on the same day as a visit | Control level · Follow-up |
| R-T1-ControllerForPersistent | the controller obligation | Controller prescribed |

- So one visit can appear on up to three cards that look alike except for their questions (four if the controller obligation falls on that day), each asking its control level. Answers are stored per card and nothing checks that they agree — give the same answer for the same visit on every card.
- Answer every question on every row. The scoring decides which rows count (ED visits are not scored for step therapy or for the controller-at-visit rule; follow-up is not scored after a visit judged well controlled).
- Rows the pane marks as not applying (the rule's condition is not met, or the row is censored) say so in their badge. Answer and save them like any other row; do not tick 'Not evaluable' for them.
- Not evaluable: tick it only when YOU judge that the chart has nothing at or around a row's date to judge it on, and give the reason (required). This is not a negative answer. It also removes that row's control level from the worst control level (3.3). A row the agent marked not evaluable shows the box ticked with the agent's reason; saving it confirms that judgment, unticking it undoes it.
- Censored rows: when there is no asthma visit after a controller obligation, or a follow-up row's 3 months run past the index date with no follow-up seen, the pane marks the row censored and it is not scored. Answer it anyway.
- A visit or steroid course the chart documents but the list lacks: answer the listed rows only, and note the missing event for your study lead.
- Evidence for a row must come from documentation at or around that row's date. A quote from a different visit does not support a judgment about this one.

### 3.2 How to answer each event-level question

**Control level (T1-ControlLevel).** 

The control picture as of that row's date. Judge each visit on its own — do not copy the most recent visit's level to every row.

- If an age-appropriate control test total is documented (ACT ages 12-17, C-ACT ages 5-11): ≥ 20 = well_controlled, 16-19 = not_well_controlled, < 16 = very_poorly_controlled.
- Risk override: if T1-SABAOveruse is true or T1-ExacerbationsCount is ≥ 2, the level is at most not_well_controlled, even with a test total ≥ 20.
- No test total (common, and always for ages 2-4): derive the level from impairment and risk per EPR-3 Figures 3-5 / 4-2a / 4-2b. Daytime symptoms > 2 days/week, ≥ 1-2 nighttime awakenings/month, any activity limitation, SABA use for symptoms > 2 days/week, or ≥ 2 exacerbations in 12 months push toward not_well_controlled or very_poorly_controlled.
- A clinician's explicit 'well / not well / poorly controlled' statement is authoritative when present.
- undetermined only when neither a control test nor any impairment or risk documentation is available.

**Controller prescribed (T1-ControllerPrescribed).** 

- At an asthma visit: is a daily controller (ICS, ICS-LABA, LTRA or biologic) prescribed, and not stopped by the clinician, as of that visit? One prescribed at that visit counts.
- At the controller obligation: was a controller prescribed at any point from the obligation date through its deadline, inclusive? One already prescribed before the obligation counts. One first started after the deadline does not.
- Albuterol alone is not a controller. Nasal fluticasone (Flonase) is not an asthma controller.
- Stale list: if the only evidence is a medication-list entry carried forward from before the observation window, with no mention of the controller inside the window, still answer true and note it for your study lead.

**Step therapy (T2-StepTherapyMatch).** 

- Take the ladder for the patient's age band (T0-AgeBand). If the patient is well controlled at this row (the level you gave it), the current step is acceptable; if not well controlled, at least one step above the current regimen is expected. Place the regimen active on the row's date on that ladder and answer matches / under_treated / over_treated, or unknown when there is not enough information.
- The full ladders and ICS dose bands are in .claude/skills/chart-review-asthma-adherence/references/criteria/T2-StepTherapyMatch.md; Section 5 has a summary.

**Follow-up (T2-FollowupScheduled).** 

- Was an asthma-related follow-up (in person or telehealth) arranged for the 3 months after this row's date? This is a span: a follow-up arranged at the visit counts, and so does one arranged three weeks later; one four months later does not.
- It must be for asthma: an asthma recheck, a pulmonology or allergy follow-up, or 'return to discuss asthma'. 'RTC PRN' is false. Unrelated follow-ups (well-child, orthopedics, endocrine) do not count.

### 3.3 A value you do not judge: worst control level

T1-WorstControlLevel is computed from the control levels on all event rows — the worst of them — and shown above the patient-level questions. Rows you marked not evaluable and 'undetermined' answers are left out; if no row has a level, it is not shown. Use it as shown; do not re-derive it.

- T1-ComorbidityAssessed: record what the chart shows. It has no not_applicable option — a patient whose worst level is well_controlled is excluded from that rule automatically.
- T2-SpecialtyReferral: answer not_indicated only when the worst level is well_controlled AND the patient is below Step 3 (ages 2-4) or below Step 4 (ages 5-17). The pane refuses not_indicated when the worst level is not well controlled, and re-opens the question if a later row edit makes it so.

## 4. Confirming rule results

The pane lists each guideline rule by its ID (for example R-T2-WrittenActionPlan) with the result the engine computed from the answers: CONCORDANT, NON_CONCORDANT or EXCLUDED. EXCLUDED means the rule does not count for this patient — it does not apply, the patient is ineligible, the chart is too short to judge it (spirometry), step therapy was answered unknown, or a question it needs is unanswered (the pane then shows UNANSWERED). For event-level rules it shows the rate across the rows.

- Check that each result follows from the answers. If it does not, the fix is usually an answer, not the result.
- A NON_CONCORDANT result carries a cause: DOCUMENTATION_GAP (the care may have happened but is not recorded), GUIDELINE_DEVIATION (documented care diverges from the guideline with no reason given), PATIENT_FACTOR (a documented clinical reason: contraindication, refusal, a plan to reassess) or SYSTEM_FACTOR (an access barrier: formulary, insurance, referral delay). Check it on the rule's own row and change it if it is wrong; pick the one that changes the intervention. The cause shown on individual event rows is computed and cannot be edited there.
- The rationale box appears only for a NON_CONCORDANT result. Use it to explain an override.
- If you accepted a result and an answer edit later changes the engine's result, the rule returns to unconfirmed and needs saving again. A result you overrode stays as you set it.

## 5. Question-by-question guide

| Question | Asked | Allowed answers | How to decide |
|---|---|---|---|
| T0-AsthmaDx | Patient | true / false | The cohort admits only patients with at least two asthma-coded encounters in the observation window (not inpatient, at least one outpatient), so this is normally true. Answer false only when the chart documents that asthma was ruled out or the diagnosis is wrong. 'Reactive airway disease' alone, or inhaler use alone, is not an asthma diagnosis. |
| T0-AgeOk | Patient | true / false | Age 2-17 inclusive at the index date. |
| T0-AgeBand | Patient | age_2_4 / age_5_11 / age_12_17 | NAEPP age band at the index date. Selects the control test (C-ACT 5-11, ACT 12-17, none for 2-4) and the stepwise table. |
| T0-LookbackHasNotes | Patient | true / false | Eligibility check, not a care measure. ≥ 2 asthma-related encounters in the window (primary care, specialty, urgent care or ED; not inpatient, telephone or administrative), at least one of them outpatient (non-ED). Failing excludes the patient; it is never a care gap. |
| T1-ACTScore | Patient | number, or blank | Most recent age-appropriate control test total in the window: ACT (12-17, 5-25) or C-ACT (5-11, 0-27). Blank for ages 2-4 or when no test is charted. Do not infer a number from prose. |
| T1-ExacerbationsCount | Patient | number, or blank | Exacerbations in the window. Exacerbation = oral-steroid course, ED visit, or hospitalization for asthma. Course = a NEW short (typically 3-10 day) systemic steroid script for asthma; a refill of a standing script counts only when a note documents use for a flare; telephone notes are valid evidence. 14-day rule: markers within 14 days of each other (two courses, or ED visit + discharge steroids) are one event. 0 = you reviewed meaningful documentation and found none. Blank only when there is essentially no documentation to review. |
| T1-ControllerPrescribed | Event | true / false | See Section 3.2. |
| T1-SABAOveruse | Patient | true / false / not_applicable / blank | Were ≥ 3 SABA canisters DISPENSED in the window? Dispensing fact only (one fill = one canister). not_applicable for patients on ICS-formoterol SMART (their reliever is the controller). False when you could review medication documentation and found fewer than 3, including none. Blank only when there is no reviewable medication documentation at all. Ages 2-5: rescue therapy is usually nebulized, with no canister equivalent — answer from what is documented and note the patient for your study lead. |
| T1-ControlLevel | Event | well_controlled / not_well_controlled / very_poorly_controlled / undetermined | See Section 3.2. There is no patient-level answer; the worst level across rows is computed (3.3). |
| T1-SpirometryDate | Patient | date (YYYY-MM-DD), or blank | Most recent spirometry in the 24 months before index (PFT / FEV1 reports in procedures, measurements or pulmonary notes). Blank if none. The pane refuses anything that is not a date, or a date outside the 24 months. |
| T1-ComorbidityAssessed | Patient | assessed_and_addressed / assessed_not_addressed / not_assessed | Was an asthma-relevant comorbidity (allergic rhinitis/sinusitis, GERD, obesity, OSA, stress/depression, tobacco or environmental exposure) assessed in the window? Assessment = documented clinician attention, not just presence on the problem list. Addressed = with a referral or treatment plan. Record what the chart shows (Section 3.3). |
| T2-StepTherapyMatch | Event | matches / under_treated / over_treated / unknown | Regimen vs the stepwise table for the age band and this event's control level. Ages 12-17: mild persistent = low-dose ICS; moderate-severe favors ICS-formoterol SMART or ICS-LABA; LAMA add-on is 12+. Ages 5-11 (EPR-3 Fig 4-1b/4-2b): low-dose ICS at Step 2, medium-dose ICS or ICS-LABA at Steps 3-4, or ICS-formoterol SMART (2020 Update). Ages 2-4 (Fig 4-1a): low-dose ICS at Step 2, LTRA/cromolyn alternative; SMART only at age 4; LABA not first-line. A 5-11 patient on SMART = matches. Well controlled on a high step with no step-down considered (≥ 3 months controlled) may be over_treated. |
| T2-WrittenActionPlan | Patient | true / false | True only if a written asthma action plan is documented as GIVEN or REVIEWED for this patient in the window. Generic printed instructions that mention action plans do not count. Not found = false. |
| T2-FollowupScheduled | Event | true / false | See Section 3.2. |
| T2-InhalerTechniqueChecked | Patient | assessed_correct / assessed_corrected / not_assessed | Inhaler technique assessed in the window (MDI with spacer, DPI or nebulizer). assessed_corrected = errors found and coaching given. |
| T2-SpecialtyReferral | Patient | referred / not_referred / not_indicated | For a patient not well controlled at some visit, or on Step 3+ (ages 2-4) / Step 4+ (ages 5-17): is a referral to allergy/immunology or pulmonology documented? An actual specialty visit counts as referred. not_indicated only when the worst control level is well_controlled and the patient is below that step (EPR-3: specialist consult at step 3+ for ages 0-4, step 4+ from age 5). |
| T2-ComorbidityAddressed | Patient | addressed / acknowledged_not_addressed / not_applicable | If a comorbidity was assessed: is there a management plan (referral, treatment such as PPI or intranasal steroid, counseling, influenza vaccination)? not_applicable when T1-ComorbidityAssessed = not_assessed. |
| T2-ContraindicationDocumented | Patient | contraindication / patient_refusal / pending_followup / system_barrier / not_documented / not_applicable | One answer per patient. When there is a gap — no controller prescribed where one was owed, or a regimen that does not match step therapy — is its reason documented? It supplies the cause for both controller rules and for step therapy. contraindication (e.g. intolerance), patient_refusal, pending_followup (clinician deferred, e.g. 'reassess next visit'), system_barrier (insurance, cost, formulary, prior authorization), not_documented (the chart is silent — not a default for 'did not look'). not_applicable only when there is no gap to explain; it does not mean 'no controller needed', and the pane refuses it when a row says no controller was prescribed. |
