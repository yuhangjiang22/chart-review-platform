# Pediatric Asthma Guideline-Adherence Chart Review

**Annotator Guideline (SOP) — for chart reviewers at participating sites**

## 1. What you are doing

For each patient you answer 18 asthma guideline-adherence questions from the patient's chart alone: the structured EHR data (diagnoses, medications, measurements, procedures, encounters) and the clinical notes.

- 14 questions are answered once per patient, for the observation window: the 12 months ending on the patient's index date (the most recent pediatric outpatient visit, set by the cohort extraction). Spirometry looks back 24 months.
- 4 questions are answered once per event — each asthma visit, steroid course or controller obligation in those 12 months (Section 3).

You work in the platform's review pane (SITE-GUIDE.md, step 3). For each patient it shows the AI agent's draft answer and citation for every question, the event list, and the computed values described in Section 3.3. Your job is to check each draft against the chart: accept it when the chart supports it, change it when it does not. The rules below are what you check against.

- Accepting a draft accepts its citation. Accept only when the cited text actually supports the answer.
- Your answers become the reference standard the agent is measured against, so do not discuss cases or answers with other reviewers while annotating.

## 2. Core rules

- Answer only from what this chart documents. Do not infer beyond the documentation.
- A negative in the structured data is never final. Medication tables are often incomplete while the answer sits in a note — before answering 'false' to any medication question, check the notes' medication lists (progress notes, ED and discharge medication lists, pulmonary notes).
- Prose diagnoses count. A condition such as 'Mild intermittent asthma' counts even when no ICD-10 code is attached.
- Prescribing is what is measured, not taking. If a controller was prescribed, it counts even when the chart says it was never picked up, ran out, or is not being taken. Those are adherence findings about the family, not a missing clinician action. A controller the clinician stopped does not count.
- Missing records: a negative answer may mean 'not in the records available to us', not 'not done'. If you truly cannot tell, give the negative or absent answer and flag it (next rule).
- Evidence: accept a draft only when its citation (the note text or structured-data row it points to) supports the answer. Changing an answer drops the agent's citation; when the reason for a change is not obvious from the chart, put it on the flag list.
- Ambiguous cases: when the chart is genuinely ambiguous or the data look incomplete, give your best answer and add the case to a flag list (patient, question or event date, one-line reason) for the study lead to adjudicate, instead of forcing a guess.

## 3. Event-level questions

### 3.1 The event list

Each patient's events are listed for you, with a date and a kind. They are generated from the structured EHR data, so that every reviewer and the AI agent judge exactly the same set. You do not build the list.

| Event kind | What it is | Questions asked |
|---|---|---|
| Asthma visit | An asthma-related primary-care, specialty, urgent-care or ED visit in the observation window. Inpatient stays are not events. Several encounters on one day are one event. | Control level · Controller prescribed · Step therapy · Follow-up |
| Steroid course | The start of an oral-steroid course for asthma in the observation window. Courses less than 14 days apart are one course. | Control level · Follow-up |
| Controller obligation | The date the patient became owed a daily controller: the second exacerbation (steroid course, asthma ED visit or asthma admission) within 365 days. At most one per patient. It carries a deadline: the patient's next asthma visit after that date. | Controller prescribed |

- Answer every question listed for every event. The scoring decides which events count for which measure (for example, ED visits are not scored for step therapy, and follow-up is scored only after a visit that was not well controlled or after a steroid course). Do not skip events yourself.
- Not evaluable: when the chart has nothing at or around an event's date to judge it on, tick 'Not evaluable' on that event and give the reason (required). This is not the same as a negative answer.
- You cannot add events. If the chart documents an asthma visit or steroid course that is not on the list, answer the listed events only and add the missing event (date, kind) to the flag list.
- Evidence for an event answer must come from documentation at or around that event's date. A quote from a different visit does not support a judgment about this one.

### 3.2 How to answer each event-level question

**Control level (T1-ControlLevel).** 

The control picture at that visit. Judge each visit on its own — do not copy one answer to every visit, and do not use the most recent visit for all of them.

- If an age-appropriate control test total is documented for that visit (ACT ages 12-17, C-ACT ages 5-11): ≥ 20 = well_controlled, 16-19 = not_well_controlled, < 16 = very_poorly_controlled.
- Risk override: if SABA overuse is true or there are ≥ 2 exacerbations in 12 months, the level is at most not_well_controlled, even with a test total ≥ 20.
- No test total (common, and always for ages 2-4): judge from documented impairment and risk (EPR-3 Figures 3-5 / 4-2a / 4-2b). Symptoms or SABA use > 2 days/week, night awakenings beyond the age norm, or activity limitation → not_well_controlled; symptoms throughout the day or extremely limited activity → very_poorly_controlled; documentation that none of these is present → well_controlled.
- A clinician's explicit 'well / not well / poorly controlled' statement at that visit is authoritative.
- undetermined only when the visit has neither a test total nor any impairment or risk documentation.

**Controller prescribed (T1-ControllerPrescribed).** 

- At an asthma visit: is a daily controller (ICS, ICS-LABA, LTRA or biologic) prescribed and not stopped by the clinician as of that visit?
- At a controller obligation: was a controller prescribed at any point from the obligation date through its deadline (the next asthma visit), inclusive? One already prescribed before the obligation counts. One first started after the deadline does not — the obligation is to be on a controller by that visit.
- Albuterol alone is not a controller. Nasal fluticasone (Flonase) is not an asthma controller.
- Stale list: if the only evidence is a medication-list entry carried forward from before the event, with no mention at or after it, answer true and flag it as 'stale list'.

**Step therapy (T2-StepTherapyMatch).** 

- Compare the controller regimen active on the event date with the EPR-3 stepwise table for the patient's age band (T0-AgeBand) and the control level you gave this same event.
- matches / under_treated / over_treated, or unknown when there is not enough information. Details of the tables are in Section 4.

**Follow-up (T2-FollowupScheduled).** 

- Was an asthma-related follow-up (in person or telehealth) arranged for the 3 months after this event? This is a span: a follow-up arranged at the visit counts, and so does one arranged three weeks later; one four months later does not.
- It must be for asthma: an asthma recheck, a pulmonology or allergy follow-up, or 'return to discuss asthma'. 'RTC PRN' is false. Unrelated follow-ups (well-child, orthopedics, endocrine) do not count.

### 3.3 A value you do not judge: worst control level

Two patient-level questions depend on whether the patient was well controlled, but control is judged per visit and can change during the year. The worst level recorded at any visit in the window (T1-WorstControlLevel) is computed from your per-visit answers and shown to you. Use it as shown; do not re-derive it.

- T1-ComorbidityAssessed: record what the chart shows. It has no not_applicable option — a patient well controlled at every visit is excluded from that measure automatically.
- T2-SpecialtyReferral: answer not_indicated only when the worst control level is well_controlled AND the patient is below Step 4.

## 4. Question-by-question guide

| Question | Asked | Allowed answers | How to decide |
|---|---|---|---|
| T0-AsthmaDx | Patient | true / false | Active asthma diagnosis (ICD-10 J45.x or equivalent prose) documented in the window, or active on the problem list at index. Prose names count without a code. Not from inhaler use alone. |
| T0-AgeOk | Patient | true / false | Age 2-17 inclusive at the index date. |
| T0-AgeBand | Patient | age_2_4 / age_5_11 / age_12_17 | NAEPP age band at the index date. Selects the control test (C-ACT 5-11, ACT 12-17, none for 2-4) and the stepwise table. |
| T0-LookbackHasNotes | Patient | true / false | Eligibility check, not a care measure. ≥ 2 asthma-related encounters in the window (primary care, specialty, urgent care or ED; not inpatient; not telephone/administrative), at least one of them outpatient (non-ED). Failing excludes the patient; it is never a care gap. |
| T1-ACTScore | Patient | number, or blank | Most recent age-appropriate control test total in the window: ACT (12-17, 5-25) or C-ACT (5-11, 0-27). Blank for ages 2-4 or when no test is charted. Do not infer a number from prose. |
| T1-ExacerbationsCount | Patient | number, or blank | Exacerbations in the window. Exacerbation = oral-steroid course, ED visit, or hospitalization for asthma. Course = a NEW short (typically 3-10 day) systemic steroid script for asthma; a refill of a standing script counts only when a note documents use for a flare; telephone notes are valid evidence. 14-day rule: markers within 14 days of each other (two courses, or ED visit + discharge steroids) are one event. 0 = you reviewed meaningful documentation and found none. Blank only when there is essentially no documentation to review. |
| T1-ControllerPrescribed | Event | true / false | See Section 3.2. |
| T1-SABAOveruse | Patient | true / false / not_applicable / blank | Were ≥ 3 SABA canisters DISPENSED in the window? Dispensing fact only (one fill = one canister). not_applicable for patients on ICS-formoterol SMART (their reliever is the controller). False when you could review medication documentation and found fewer than 3, including none. Blank (and flagged) only when there is no reviewable medication documentation at all. Ages 2-5: rescue therapy is usually nebulized, with no canister equivalent — answer from what is documented and always flag it. |
| T1-ControlLevel | Event | well_controlled / not_well_controlled / very_poorly_controlled / undetermined | See Section 3.2. There is no patient-level answer; the worst level across visits is computed. |
| T1-SpirometryDate | Patient | date (YYYY-MM-DD), or blank | Most recent spirometry in the 24 months before index (PFT / FEV1 reports in procedures, measurements or pulmonary notes). Blank if none. |
| T1-ComorbidityAssessed | Patient | assessed_and_addressed / assessed_not_addressed / not_assessed | Was an asthma-relevant comorbidity (allergic rhinitis/sinusitis, GERD, obesity, OSA, stress/depression, tobacco or environmental exposure) assessed in the window? Assessment = documented clinician attention, not just presence on the problem list. Addressed = with a referral or treatment plan. Record what the chart shows (Section 3.3). |
| T2-StepTherapyMatch | Event | matches / under_treated / over_treated / unknown | Regimen vs the stepwise table for the age band and this event's control level. Ages 12-17: mild persistent = low-dose ICS; moderate-severe favors ICS-formoterol SMART or ICS-LABA; LAMA add-on is 12+. Ages 5-11 (EPR-3 Fig 4-1b/4-2b): low-dose ICS at Step 2, medium-dose ICS or ICS-LABA at Steps 3-4, or ICS-formoterol SMART (2020 Update). Ages 2-4 (Fig 4-1a): low-dose ICS at Step 2, LTRA/cromolyn alternative; SMART only at age 4; LABA not first-line. A 5-11 patient on SMART = matches. Well controlled on a high step with no step-down considered (≥ 3 months controlled) may be over_treated. |
| T2-WrittenActionPlan | Patient | true / false | True only if a written asthma action plan is documented as GIVEN or REVIEWED for this patient in the window. Generic printed instructions that mention action plans do not count. Not found = false. |
| T2-FollowupScheduled | Event | true / false | See Section 3.2. |
| T2-InhalerTechniqueChecked | Patient | assessed_correct / assessed_corrected / not_assessed | Inhaler technique assessed in the window (any device: MDI + spacer, DPI or nebulizer). assessed_corrected = errors found and coaching given. |
| T2-SpecialtyReferral | Patient | referred / not_referred / not_indicated | For a patient not well controlled at some visit, or on Step 4+: is a referral to allergy/immunology or pulmonology documented? An actual specialty visit counts as referred. not_indicated only when the worst control level is well_controlled and the patient is below Step 4. |
| T2-ComorbidityAddressed | Patient | addressed / acknowledged_not_addressed / not_applicable | If a comorbidity was assessed: is there a management plan (referral, treatment such as PPI or intranasal steroid, counseling, influenza vaccination)? not_applicable when T1-ComorbidityAssessed = not_assessed. |
| T2-ContraindicationDocumented | Patient | contraindication / patient_refusal / pending_followup / system_barrier / not_documented / not_applicable | Only when the regimen does not match step therapy: is the reason documented? contraindication (e.g. intolerance), patient_refusal, pending_followup (clinician deferred, e.g. 'reassess next visit'), system_barrier (insurance, cost, formulary, prior authorization), not_documented (the chart is silent — not a default for 'did not look'). not_applicable when the regimen matches. not_applicable does not mean 'no controller needed'. |
