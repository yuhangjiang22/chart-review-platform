"""The drug extract keeps only products of the form the rubric means.

The class map works at RxNorm-ingredient level, so every fluticasone product
counted as an ICS controller (Flonase nasal spray included, which the rubric
excludes by name) and prednisolone eye drops counted as oral-steroid courses.
extracts.sql now rules a product out by the dose form in its name.
"""
import importlib.util
import os

import duckdb

HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location("etl", os.path.join(HERE, "etl.py"))
etl = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(etl)

# (drug_concept_id, product name, ingredient class id, expected kept)
PRODUCTS = [(101,'fluticasone propionate 0.044 MG/ACTUAT Metered Dose Inhaler',10,1),(102,'fluticasone propionate 0.05 MG/ACTUAT Nasal Spray',10,0),
 (103,'budesonide 0.25 MG/ML Inhalation Suspension',10,1),(104,'budesonide 3 MG Delayed Release Oral Capsule',10,0),(105,'fluticasone',10,1),
 (106,'budesonide 0.16 MG/ACTUAT / formoterol 0.0045 MG/ACTUAT Inhalation Powder for Oral Inhalation',10,1),
 (201,'prednisolone 3 MG/ML Oral Solution',20,1),(202,'prednisolone acetate 10 MG/ML Ophthalmic Suspension',20,0),(203,'dexamethasone 10 MG/ML Injectable Solution',20,1),
 (204,'dexamethasone 0.1 MG/ML Otic Suspension',20,0),
 (301,'albuterol 0.09 MG/ACTUAT Metered Dose Inhaler',30,1),(302,'albuterol 2 MG/5 ML Oral Solution',30,0),(303,'albuterol 0.83 MG/ML Inhalation Solution',30,1)]


def test_drug_extract_filters_by_dose_form():
    body = etl.named_blocks(open(os.path.join(HERE, "extracts.sql")).read())["drugs"]
    c = duckdb.connect()
    c.execute("CREATE TABLE cohort(person_id INT, index_date DATE); INSERT INTO cohort VALUES (1, DATE '2026-01-01')")
    c.execute("CREATE TABLE drug_class_map(ingredient_concept_id BIGINT, drug_class VARCHAR, is_controller BOOLEAN)")
    c.execute("INSERT INTO drug_class_map VALUES (10,'ICS',true),(20,'OCS',false),(30,'SABA',false)")
    c.execute("CREATE TABLE concept(concept_id BIGINT, concept_name VARCHAR, concept_code VARCHAR)")
    c.executemany("INSERT INTO concept VALUES (?,?,'x')", [(p, n) for p, n, _, _ in PRODUCTS])
    c.executemany("INSERT INTO concept VALUES (?,'ingredient','x')", [(10,), (20,), (30,)])
    c.execute("CREATE TABLE concept_ancestor(ancestor_concept_id BIGINT, descendant_concept_id BIGINT)")
    c.executemany("INSERT INTO concept_ancestor VALUES (?,?)", [(i, p) for p, _, i, _ in PRODUCTS])
    c.execute("CREATE TABLE drug_exposure(person_id INT, drug_exposure_id INT, drug_concept_id BIGINT,"
              " drug_exposure_start_date DATE, days_supply INT, quantity INT)")
    c.executemany("INSERT INTO drug_exposure VALUES (1,?,?,DATE '2025-06-01',30,1)", [(p, p) for p, _, _, _ in PRODUCTS])
    kept = {r[1] for r in c.execute(body.strip().rstrip(";")).fetchall()}
    wrong = [(n, bool(want)) for p, n, _, want in PRODUCTS if (p in kept) != bool(want)]
    assert wrong == []
