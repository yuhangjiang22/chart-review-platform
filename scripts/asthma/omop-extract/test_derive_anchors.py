"""Unit tests for derive_anchors.py.

Run: python3 -m pytest scripts/asthma/omop-extract/test_derive_anchors.py -q

Originally written for the Task 6 code review (adjudicated item 10); extended
2026-08-27 for the four document-alignment fixes — observation window,
one-event-per-visit-day, merged exacerbation definition, and the obligation
grace deadline. See the module docstring in derive_anchors.py for the source
of each decision.
"""
from datetime import date

from derive_anchors import (
    parse_date,
    window_for,
    _clean_rows,
    asthma_encounter_anchors,
    asthma_encounter_dates,
    ocs_burst_anchors,
    exacerbation_anchors,
    obligation_point_anchors,
    OCS_ASTHMA_ATTRIBUTION_DAYS,
)

# Index 2025-12-31 -> window is (2024-12-31, 2025-12-31]. Every fixture date
# below sits in 2025 unless a test is specifically about the boundary.
INDEX = date(2025, 12, 31)
WIN = window_for(INDEX)


def _ocs(row_id, fill_date):
    return {"drug_class": "OCS", "row_id": row_id, "fills": [{"fill_date": fill_date}]}


# `dx_linked=None` OMITS the key, which is what an extract predating
# `asthma_dx_linked` looks like — the pre-decision-5b shape every test above
# relies on. Pass True/False only when a test is about decision 5b.
def _dx(row, dx_linked):
    if dx_linked is not None:
        row["asthma_dx_linked"] = dx_linked
    return row


def _enc(row_id, start_date, asthma_related=True, typ="Outpatient Visit", dx_linked=None):
    return _dx({"row_id": row_id, "start_date": start_date, "type": typ,
                "asthma_related": asthma_related}, dx_linked)


def _ed(row_id, start_date, asthma_related=True, dx_linked=None):
    return _dx({"row_id": row_id, "start_date": start_date, "type": "Emergency Room Visit",
                "is_ed": True, "asthma_related": asthma_related}, dx_linked)


def _inpatient(row_id, start_date, asthma_related=True, dx_linked=None, end_date=None):
    return _dx({"row_id": row_id, "start_date": start_date, "type": "Inpatient Visit",
                "end_date": end_date or start_date,
                "asthma_related": asthma_related}, dx_linked)


# --- (a) 14-day boundary: day-14 merges, day-15 splits -----------------

def test_burst_separation_day_14_merges():
    drugs = [_ocs("d1", "2025-01-01"), _ocs("d2", "2025-01-15")]  # +14 days
    bursts = ocs_burst_anchors(drugs, WIN)
    assert len(bursts) == 1
    assert bursts[0]["date"] == "2025-01-01"


def test_burst_separation_day_15_splits():
    drugs = [_ocs("d1", "2025-01-01"), _ocs("d2", "2025-01-16")]  # +15 days
    bursts = ocs_burst_anchors(drugs, WIN)
    assert len(bursts) == 2
    assert [b["date"] for b in bursts] == ["2025-01-01", "2025-01-16"]


# --- (b) same-date fills across two rows -> one burst ------------------

def test_same_date_fills_across_two_rows_collapse_to_one_burst():
    drugs = [_ocs("d1", "2025-02-01"), _ocs("d2", "2025-02-01")]
    bursts = ocs_burst_anchors(drugs, WIN)
    assert len(bursts) == 1
    # explicit tiebreak (date, str(row_id)) -> "d1" sorts before "d2"
    assert bursts[0]["ref"] == "drugs:d1"


# --- (c) null/None dates skipped and counted ---------------------------

def test_null_start_date_encounter_skipped_and_counted():
    stats = {}
    rows = asthma_encounter_anchors([_enc("e1", None), _enc("e2", "2025-03-01")], WIN, stats)
    assert [r["date"] for r in rows] == ["2025-03-01"]
    assert stats["skipped"] == 1


def test_none_fill_date_ocs_skipped_and_counted():
    stats = {}
    drugs = [{"drug_class": "OCS", "row_id": "d1",
              "fills": [{"fill_date": None}, {"fill_date": "2025-04-01"}]}]
    bursts = ocs_burst_anchors(drugs, WIN, stats)
    assert [b["date"] for b in bursts] == ["2025-04-01"]
    assert stats["skipped"] == 1


# --- (d) defensive row cleaning ----------------------------------------

def test_clean_rows_filters_non_dict_without_crash():
    assert _clean_rows([{"a": 1}, "junk", None, {"b": 2}], "encounters", "p1") == [{"a": 1}, {"b": 2}]


def test_clean_rows_non_list_input_returns_empty():
    assert _clean_rows({"not": "a list"}, "drugs", "p1") == []


def test_ocs_burst_anchors_skips_non_dict_fill_without_crash():
    drugs = [{"drug_class": "OCS", "row_id": "d1", "fills": ["junk", {"fill_date": "2025-05-01"}]}]
    assert [b["date"] for b in ocs_burst_anchors(drugs, WIN)] == ["2025-05-01"]


# --- (e) date normalization --------------------------------------------

def test_parse_date_normalizes_timestamp():
    assert parse_date("2025-06-01T14:30:00") == date(2025, 6, 1)


def test_encounter_anchor_date_normalized_from_timestamp():
    rows = asthma_encounter_anchors([_enc("e1", "2025-06-01T14:30:00")], WIN)
    assert rows[0]["date"] == "2025-06-01"


def test_ocs_burst_date_normalized_from_timestamp():
    bursts = ocs_burst_anchors([_ocs("d1", "2025-06-01T09:00:00")], WIN)
    assert bursts[0]["date"] == "2025-06-01"


def test_parse_date_invalid_returns_none():
    assert parse_date("not-a-date") is None
    assert parse_date(None) is None


# --- (f) encounter qualifying rules ------------------------------------

def test_ed_kind_inferred_from_type_when_is_ed_absent():
    rows = asthma_encounter_anchors(
        [{"row_id": "e1", "start_date": "2025-07-01", "type": "Emergency Room Visit",
          "asthma_related": True}], WIN)
    assert rows[0]["meta"]["kind"] == "ed"


def test_inpatient_excluded_even_if_asthma_related():
    assert asthma_encounter_anchors([_inpatient("e1", "2025-07-02")], WIN) == []


def test_non_asthma_encounter_excluded():
    assert asthma_encounter_anchors([_enc("e1", "2025-07-03", asthma_related=False)], WIN) == []


# --- (g) observation window (decision 1) -------------------------------

def test_encounter_before_window_excluded_and_counted():
    stats = {}
    rows = asthma_encounter_anchors(
        [_enc("e1", "2020-01-01"), _enc("e2", "2025-07-04")], WIN, stats)
    assert [r["date"] for r in rows] == ["2025-07-04"]
    assert stats["out_of_window"] == 1


def test_window_boundary_is_exclusive_at_lo_inclusive_at_index():
    # window is (2024-12-31, 2025-12-31]
    rows = asthma_encounter_anchors(
        [_enc("e1", "2024-12-31"), _enc("e2", "2025-01-01"), _enc("e3", "2025-12-31")], WIN)
    assert [r["date"] for r in rows] == ["2025-01-01", "2025-12-31"]


def test_burst_outside_window_excluded():
    bursts = ocs_burst_anchors([_ocs("d1", "2019-01-01")], WIN)
    assert bursts == []


def test_window_for_none_index_returns_none():
    assert window_for(None) is None


# --- (h) one anchor per visit-day (decision 2) -------------------------

def test_same_day_encounters_collapse_to_one_anchor():
    rows = asthma_encounter_anchors(
        [_enc("e3", "2025-08-01"), _enc("e1", "2025-08-01"), _enc("e2", "2025-08-01")], WIN)
    assert len(rows) == 1
    assert rows[0]["meta"]["n_encounters"] == 3
    # deterministic representative: lexicographically first row_id
    assert rows[0]["ref"] == "encounters:e1"


def test_distinct_days_stay_distinct():
    rows = asthma_encounter_anchors(
        [_enc("e1", "2025-08-01"), _enc("e2", "2025-08-02")], WIN)
    assert [r["date"] for r in rows] == ["2025-08-01", "2025-08-02"]


def test_day_with_ed_and_outpatient_is_outpatient():
    rows = asthma_encounter_anchors(
        [_ed("e1", "2025-08-03"), _enc("e2", "2025-08-03")], WIN)
    assert len(rows) == 1
    assert rows[0]["meta"]["kind"] == "outpatient"


def test_day_with_only_ed_is_ed():
    rows = asthma_encounter_anchors([_ed("e1", "2025-08-04")], WIN)
    assert rows[0]["meta"]["kind"] == "ed"


# --- (i) merged exacerbation definition (decision 3) -------------------

def test_exacerbation_includes_asthma_ed_visit_with_no_ocs():
    exac = exacerbation_anchors([], [_ed("e1", "2025-09-01")], WIN)
    assert [e["date"] for e in exac] == ["2025-09-01"]


def test_exacerbation_includes_asthma_inpatient():
    exac = exacerbation_anchors([], [_inpatient("e1", "2025-09-02")], WIN)
    assert [e["date"] for e in exac] == ["2025-09-02"]


def test_exacerbation_excludes_non_asthma_ed():
    assert exacerbation_anchors([], [_ed("e1", "2025-09-03", asthma_related=False)], WIN) == []


def test_exacerbation_excludes_routine_outpatient_visit():
    """An ordinary asthma clinic visit is a judgment point, not an exacerbation."""
    assert exacerbation_anchors([], [_enc("e1", "2025-09-04")], WIN) == []


def test_ed_visit_and_same_day_ocs_fill_are_one_exacerbation():
    exac = exacerbation_anchors([_ocs("d1", "2025-09-05")], [_ed("e1", "2025-09-05")], WIN)
    assert len(exac) == 1


def test_ocs_bursts_stay_ocs_only_when_an_ed_visit_exists():
    """The follow-up rule anchors on ocs_bursts; folding the ED visit in there
    would ask the follow-up question twice for the same day (it already has an
    asthma_encounters anchor)."""
    bursts = ocs_burst_anchors([], WIN)
    assert bursts == []
    assert len(exacerbation_anchors([], [_ed("e1", "2025-09-06")], WIN)) == 1


# --- (i2) decision 5b: encounter-level attribution on the ED/inpatient arms ---
#
# Decision 5 attributed OCS courses only. These two arms kept the DAY-level
# `asthma_related` flag and so kept the same shape of false positive: a same-day
# procedure admission inherits the flag from an asthma CLINIC visit and becomes a
# fabricated exacerbation. 71% of this cohort's in-window asthma-inpatient days
# share their date with a non-inpatient asthma encounter, so it is not rare.

def test_unlinked_inpatient_is_dropped_when_the_day_points_at_a_clinic_visit():
    """The false positive decision 5b exists to kill.

    A zero-day 'Inpatient Visit' (a procedure) on the same date as an asthma
    clinic visit that the diagnosis genuinely points at. Only the clinic visit is
    asthma; the admission is not an exacerbation.
    """
    encounters = [
        _enc("clinic", "2025-06-10", dx_linked=True),
        _inpatient("procedure", "2025-06-10", dx_linked=False),
    ]
    stats = {}
    assert exacerbation_anchors([], encounters, WIN, stats=stats) == []
    assert stats["exac_not_linked"] == 1


def test_linked_ed_visit_still_counts():
    encounters = [_ed("e1", "2025-06-10", dx_linked=True)]
    exac = exacerbation_anchors([], encounters, WIN)
    assert [e["date"] for e in exac] == ["2025-06-10"]


def test_unlinked_ed_visit_counts_when_nothing_that_day_is_linked():
    """The fallback's whole purpose: 5.7% of asthma-dx days carry no visit link
    at all, and there the day-level flag is the best evidence available."""
    encounters = [_ed("e1", "2025-06-10", dx_linked=False)]
    exac = exacerbation_anchors([], encounters, WIN)
    assert [e["date"] for e in exac] == ["2025-06-10"]


def test_a_linked_day_does_not_reach_back_to_other_days():
    """Attribution is decided per DAY. A linked clinic visit in June says nothing
    about an unlinked ED visit in September."""
    encounters = [
        _enc("clinic", "2025-06-10", dx_linked=True),
        _ed("ed", "2025-09-10", dx_linked=False),
    ]
    exac = exacerbation_anchors([], encounters, WIN)
    assert [e["date"] for e in exac] == ["2025-09-10"]


def test_5b_extract_predating_the_field_keeps_the_old_behaviour():
    """The regression guard. No row carries `asthma_dx_linked`, which is every
    corpus extracted before it existed — the arms must behave exactly as before
    rather than silently emptying.

    (Decision 6 has its own same-shaped guard for the SETTING label further down;
    the two are separate assertions about the same absent field.)"""
    encounters = [_enc("clinic", "2025-06-10"), _inpatient("adm", "2025-06-10")]
    exac = exacerbation_anchors([], encounters, WIN)
    assert [e["date"] for e in exac] == ["2025-06-10"]


def test_decision_5b_removes_the_fabricated_obligation_point():
    """The harm, end to end. Pre-5b the fabricated June admission was a second
    exacerbation within a rolling year, which established a controller
    OBLIGATION and scored a care gap that never happened."""
    encounters = [
        _enc("clinic", "2025-06-10", dx_linked=True),
        _inpatient("procedure", "2025-06-10", dx_linked=False),
    ]
    real_burst = [_ocs("d1", "2025-01-10")]

    exac = exacerbation_anchors(real_burst, encounters, WIN)
    assert [e["date"] for e in exac] == ["2025-01-10"]
    assert obligation_point_anchors(exac, [], WIN) == []

    # Same input with the admission genuinely asthma-linked: two exacerbations,
    # and the obligation is real.
    encounters[1]["asthma_dx_linked"] = True
    exac2 = exacerbation_anchors(real_burst, encounters, WIN)
    assert [e["date"] for e in exac2] == ["2025-01-10", "2025-06-10"]
    assert [p["date"] for p in obligation_point_anchors(exac2, [], WIN)] == ["2025-06-10"]


# --- (j) obligation point (decisions 3 + 4) ----------------------------

def _exac_on(*iso_dates):
    return [{"date": d, "ref": f"drugs:x{i}", "_in_window": True}
            for i, d in enumerate(iso_dates)]


def test_obligation_is_second_exacerbation_within_a_year():
    exac = _exac_on("2025-01-10", "2025-06-10")
    pts = obligation_point_anchors(exac, [], WIN)
    assert [p["date"] for p in pts] == ["2025-06-10"]


def test_obligation_empty_with_a_single_exacerbation():
    assert obligation_point_anchors(_exac_on("2025-01-10"), [], WIN) == []


def test_obligation_not_triggered_when_pair_more_than_a_year_apart():
    exac = [{"date": "2023-01-01", "ref": "drugs:a", "_in_window": False},
            {"date": "2025-06-10", "ref": "drugs:b", "_in_window": True}]
    assert obligation_point_anchors(exac, [], WIN) == []


def test_pre_window_first_exacerbation_still_establishes_the_pair():
    """First course predates the window, second falls inside it and within a
    rolling year — the patient is obliged, and the in-window date is emitted."""
    exac = [{"date": "2024-12-01", "ref": "drugs:a", "_in_window": False},
            {"date": "2025-03-01", "ref": "drugs:b", "_in_window": True}]
    pts = obligation_point_anchors(exac, [], WIN)
    assert [p["date"] for p in pts] == ["2025-03-01"]


def test_obligation_re_established_inside_the_window_after_an_older_one():
    """A patient first obliged years ago, who exacerbates twice again inside
    the window, is still owed a controller DURING the window under audit.

    Regression: scanning all history for the first qualifying pair and only
    then testing it for window membership dropped these patients entirely —
    on the real 33-patient set it cut the obliged group from 25 to 5.
    """
    exac = [{"date": "2020-01-01", "ref": "drugs:a", "_in_window": False},
            {"date": "2020-05-01", "ref": "drugs:b", "_in_window": False},
            {"date": "2025-03-01", "ref": "drugs:c", "_in_window": True},
            {"date": "2025-07-01", "ref": "drugs:d", "_in_window": True}]
    pts = obligation_point_anchors(exac, [], WIN)
    assert [p["date"] for p in pts] == ["2025-07-01"]


def test_obligation_point_outside_window_not_emitted():
    exac = [{"date": "2020-01-01", "ref": "drugs:a", "_in_window": False},
            {"date": "2020-06-01", "ref": "drugs:b", "_in_window": False}]
    assert obligation_point_anchors(exac, [], WIN) == []


def test_only_the_first_obligation_is_emitted():
    exac = _exac_on("2025-01-10", "2025-02-10", "2025-03-10")
    pts = obligation_point_anchors(exac, [], WIN)
    assert len(pts) == 1
    assert pts[0]["date"] == "2025-02-10"


def test_deadline_is_the_next_asthma_visit_after_the_obligation():
    exac = _exac_on("2025-01-10", "2025-06-10")
    encs = asthma_encounter_anchors(
        [_enc("e1", "2025-06-10"), _enc("e2", "2025-08-20"), _enc("e3", "2025-11-01")], WIN)
    pts = obligation_point_anchors(exac, encs, WIN)
    assert pts[0]["meta"]["deadline"] == "2025-08-20"
    assert pts[0]["meta"]["deadline_censored"] is False


def test_deadline_skips_an_ed_revisit():
    """Decision 7: a controller is started or stepped up at an OUTPATIENT visit,
    so an ED revisit between the obligation and the next clinic visit is not the
    deadline."""
    exac = _exac_on("2025-01-10", "2025-06-10")
    encs = asthma_encounter_anchors(
        [_ed("e1", "2025-07-01"), _enc("e2", "2025-08-20")], WIN)
    pts = obligation_point_anchors(exac, encs, WIN)
    assert pts[0]["meta"]["deadline"] == "2025-08-20"
    assert pts[0]["meta"]["deadline_censored"] is False


def test_only_ed_revisits_after_the_obligation_censor_the_deadline():
    exac = _exac_on("2025-01-10", "2025-06-10")
    encs = asthma_encounter_anchors([_ed("e1", "2025-07-01")], WIN)
    pts = obligation_point_anchors(exac, encs, WIN)
    assert pts[0]["meta"]["deadline"] == INDEX.isoformat()
    assert pts[0]["meta"]["deadline_censored"] is True


def test_visit_on_the_obligation_date_is_not_the_deadline():
    """The obligation-day visit is an opportunity to start the controller, so
    it must not also be the deadline — that would give a zero-length window."""
    exac = _exac_on("2025-01-10", "2025-06-10")
    encs = asthma_encounter_anchors([_enc("e1", "2025-06-10")], WIN)
    pts = obligation_point_anchors(exac, encs, WIN)
    assert pts[0]["meta"]["deadline"] == INDEX.isoformat()
    assert pts[0]["meta"]["deadline_censored"] is True


def test_deadline_censored_at_index_when_no_later_visit():
    exac = _exac_on("2025-01-10", "2025-06-10")
    pts = obligation_point_anchors(exac, [], WIN)
    assert pts[0]["meta"]["deadline"] == INDEX.isoformat()
    assert pts[0]["meta"]["deadline_censored"] is True


# --- (f) decision 5: an OCS course counts only when attributable to asthma ---
#
# Before this, every systemic-steroid fill became an exacerbation regardless of
# indication. In the real cohort dexamethasone is 40.7% of all OCS rows and only
# 35.7% of it is asthma-linked, because in paediatrics it is the standard
# treatment for CROUP — peak incidence ages 2-5, this study's lower age band.


def test_ocs_with_no_asthma_encounter_nearby_is_dropped_and_counted():
    stats = {}
    drugs = [_ocs("d1", "2025-06-01")]
    assert ocs_burst_anchors(drugs, WIN, stats, asthma_dates=set()) == []
    assert stats["ocs_not_asthma"] == 1


def test_ocs_on_an_asthma_visit_day_is_kept():
    encounters = [_enc("e1", "2025-06-01")]
    dates = asthma_encounter_dates(encounters)
    bursts = ocs_burst_anchors([_ocs("d1", "2025-06-01")], WIN, {}, dates)
    assert [b["date"] for b in bursts] == ["2025-06-01"]


def test_attribution_window_boundary_inclusive_at_7_exclusive_at_8():
    assert OCS_ASTHMA_ATTRIBUTION_DAYS == 7
    dates = asthma_encounter_dates([_enc("e1", "2025-06-01")])
    # A discharge prescription filled a week later still attributes.
    assert [b["date"] for b in ocs_burst_anchors([_ocs("d1", "2025-06-08")], WIN, {}, dates)] \
        == ["2025-06-08"]
    assert ocs_burst_anchors([_ocs("d1", "2025-06-09")], WIN, {}, dates) == []
    # Symmetric: a fill BEFORE the visit that documented the flare.
    assert [b["date"] for b in ocs_burst_anchors([_ocs("d1", "2025-05-25")], WIN, {}, dates)] \
        == ["2025-05-25"]
    assert ocs_burst_anchors([_ocs("d1", "2025-05-24")], WIN, {}, dates) == []


def test_inpatient_asthma_stay_attributes_a_discharge_course():
    # Decision 2 excludes inpatient rows from step-therapy DECISION POINTS;
    # decision 5 still accepts them as attributing evidence, because a steroid
    # course written at discharge from an asthma admission is an asthma course.
    dates = asthma_encounter_dates([_inpatient("e1", "2025-06-01")])
    assert [b["date"] for b in ocs_burst_anchors([_ocs("d1", "2025-06-03")], WIN, {}, dates)] \
        == ["2025-06-03"]


def test_non_asthma_encounter_does_not_attribute():
    dates = asthma_encounter_dates([_enc("e1", "2025-06-01", asthma_related=False)])
    assert dates == set()
    assert ocs_burst_anchors([_ocs("d1", "2025-06-01")], WIN, {}, dates) == []


def test_attribution_absent_means_everything_passes():
    # asthma_dates=None is "no encounter table at all" — refusing every course
    # would be an artefact of a missing file, not a finding about the patient.
    assert [b["date"] for b in ocs_burst_anchors([_ocs("d1", "2025-06-01")], WIN, {}, None)] \
        == ["2025-06-01"]


def test_croup_scenario_produces_no_burst_no_exacerbation_no_obligation():
    # The case that motivated decision 5: a well-controlled 3-year-old with two
    # croup episodes (single-dose dexamethasone, no asthma dx on either) and one
    # asthma check-up where no daily controller is indicated. Previously this
    # produced 2 ocs_bursts + an obligation_points event, and the controller rule
    # has no event_evaluable_if — so three non-concordances that never happened.
    drugs = [_ocs("d1", "2025-02-10"), _ocs("d2", "2025-09-03")]
    encounters = [
        _ed("e1", "2025-02-10", asthma_related=False),   # croup in the ED
        _enc("e2", "2025-09-03", asthma_related=False),  # croup in clinic
        _enc("e3", "2025-11-20"),                        # the asthma check-up
    ]
    dates = asthma_encounter_dates(encounters)
    stats = {}
    bursts = ocs_burst_anchors(drugs, WIN, stats, dates)
    exac = exacerbation_anchors(drugs, encounters, WIN, stats, dates)
    enc_anchors = asthma_encounter_anchors(encounters, WIN, {})
    obligation = obligation_point_anchors(exac, enc_anchors, WIN)

    assert bursts == []
    assert exac == []
    assert obligation == []
    assert stats["ocs_not_asthma"] == 4  # two fills, read once per caller
    # The asthma check-up is still a step-therapy decision point.
    assert [a["date"] for a in enc_anchors] == ["2025-11-20"]


def test_two_real_asthma_courses_still_establish_the_obligation():
    # The mirror of the croup test: decision 5 must not suppress a genuine
    # obligation. Same two dates, now with asthma-flagged encounters.
    drugs = [_ocs("d1", "2025-02-10"), _ocs("d2", "2025-09-03")]
    encounters = [
        _ed("e1", "2025-02-10"),
        _enc("e2", "2025-09-03"),
        _enc("e3", "2025-11-20"),
    ]
    dates = asthma_encounter_dates(encounters)
    exac = exacerbation_anchors(drugs, encounters, WIN, {}, dates)
    enc_anchors = asthma_encounter_anchors(encounters, WIN, {})
    obligation = obligation_point_anchors(exac, enc_anchors, WIN)

    assert [e["date"] for e in exac] == ["2025-02-10", "2025-09-03"]
    assert [o["date"] for o in obligation] == ["2025-09-03"]
    assert obligation[0]["meta"]["deadline"] == "2025-11-20"


# --- (g) decision 6: the setting is decided from LINKED encounters only ------
#
# `asthma_related` is a DAY-level flag by design (8.0% of J45 condition rows have
# no visit_occurrence_id), so every unrelated visit sharing a day with an asthma
# diagnosis inherits it. Same-day collapsing absorbs that into one anchor, but the
# anchor's OUTPATIENT-vs-ED label was computed over all of them: an asthma ED
# visit sharing a date with an orthopedics appointment came out OUTPATIENT.
# 6,322 of the 30,257 ED-only asthma days in the real extract (21%).


def _linked(row, linked=True):
    row["asthma_dx_linked"] = linked
    return row


def test_ed_asthma_day_is_not_relabelled_by_an_unrelated_same_day_clinic_visit():
    encounters = [
        _linked(_ed("e1", "2025-06-12")),                       # the asthma ED visit
        _linked(_enc("e2", "2025-06-12"), linked=False),        # orthopedics, flag inherited
    ]
    a = asthma_encounter_anchors(encounters, WIN, {})
    assert len(a) == 1
    assert a[0]["meta"]["kind"] == "ed"
    assert a[0]["meta"]["kind_from"] == "linked_dx"
    assert a[0]["meta"]["n_encounters"] == 2       # both still collapse into the day


def test_a_genuinely_linked_clinic_visit_still_makes_the_day_outpatient():
    encounters = [
        _linked(_ed("e1", "2025-06-12")),
        _linked(_enc("e2", "2025-06-12")),          # a real asthma clinic visit
    ]
    a = asthma_encounter_anchors(encounters, WIN, {})
    assert a[0]["meta"]["kind"] == "outpatient"
    assert a[0]["meta"]["kind_from"] == "linked_dx"


def test_no_linked_encounter_falls_back_to_every_flagged_one():
    # The 5.7% of asthma-dx days whose diagnosis row had no visit link at all.
    # Discarding the day would throw away a real asthma visit, so the fallback
    # decides the setting — and says so.
    encounters = [
        _linked(_ed("e1", "2025-06-12"), linked=False),
        _linked(_enc("e2", "2025-06-12"), linked=False),
    ]
    a = asthma_encounter_anchors(encounters, WIN, {})
    assert a[0]["meta"]["kind"] == "outpatient"
    assert a[0]["meta"]["kind_from"] == "date_fallback"


def test_extract_predating_the_field_keeps_the_old_behaviour():
    # No asthma_dx_linked key at all: read as not-linked, so the fallback applies
    # and nothing changes silently for an un-regenerated extract.
    a = asthma_encounter_anchors([_ed("e1", "2025-06-12"), _enc("e2", "2025-06-12")], WIN, {})
    assert a[0]["meta"]["kind"] == "outpatient"
    assert a[0]["meta"]["kind_from"] == "date_fallback"


def test_linked_ed_only_day_stays_ed():
    a = asthma_encounter_anchors([_linked(_ed("e1", "2025-06-12"))], WIN, {})
    assert a[0]["meta"] == {"kind": "ed", "n_encounters": 1, "kind_from": "linked_dx",
                            "days_to_index": (INDEX - date(2025, 6, 12)).days}


# --- (h) days_to_index: how much observation is left after an anchor ---------
#
# Only the ETL knows the index date; only the rule knows the length of its
# judgment span. The engine compares the two (`_window_censored`), so the ETL has
# to stamp the remaining days. Without it a rule with a 90-day span judged an
# event 30 days before index as if the whole 90 had been observed.


def test_days_to_index_on_encounter_and_burst_anchors():
    enc = asthma_encounter_anchors([_enc("e1", "2025-12-01")], WIN, {})
    assert enc[0]["meta"]["days_to_index"] == 30      # 2025-12-01 -> 2025-12-31
    b = ocs_burst_anchors([_ocs("d1", "2025-12-01")], WIN, {}, None)
    assert b[0]["meta"]["days_to_index"] == 30


def test_days_to_index_is_zero_on_the_index_date_itself():
    # The window is (lo, index] — an anchor ON the index date has no observation
    # left after it, so any declared span is censored.
    enc = asthma_encounter_anchors([_enc("e1", INDEX.isoformat())], WIN, {})
    assert enc[0]["meta"]["days_to_index"] == 0
