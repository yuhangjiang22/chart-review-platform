"""
csv_to_corpus.py — convert a flat "notes CSV" into the per-patient
corpus layout the chart-review-platform expects at
CHART_REVIEW_PATIENTS_ROOT.

Input CSV must have these columns (header row required):
    row_id, person_id, report_type, report_time, note_text

Output layout (matches what pipeline-extract-phenotype-direct's
list_notes / read_note tools walk):

    <out-dir>/
        patient_<person_id>/
            meta.json
            notes/
                <NNN>_<YYYY-MM-DD>_<slug>.txt

Filename convention mirrors the existing acts_pilot_corpus output:
  - NNN: zero-padded 3-digit index of the note within the patient
         (ordered by report_time ascending)
  - YYYY-MM-DD: date of the note
  - slug: report_type with non-alphanumerics → "_" and trimmed

The slug + date format is what the agent/direct extractor sees when it
calls list_notes; keeping it identical to the pilot corpus means the
read_criterion keyword-set retrieval returns the same shape of hits.

Usage:
    python csv_to_corpus.py <input.csv> <out-dir> [--only-pids FILE]

    --only-pids FILE: optional text file with one patient_id per line;
    patients not in that list are skipped. Useful when the CSV covers
    a superset of the cohort we want to process.
"""
from __future__ import annotations

import argparse
import csv
import json
import re
from collections import defaultdict
from pathlib import Path

CSV_FIELDS = {"row_id", "person_id", "report_type", "report_time", "note_text"}


def slugify(s: str) -> str:
    """Report-type → safe filename fragment. Collapses non-alphanumerics
    to underscores and trims; same shape as the pilot corpus filenames."""
    out = re.sub(r"[^A-Za-z0-9]+", "_", s or "untitled").strip("_")
    return out or "untitled"


def date_from_report_time(rt: str) -> str:
    """CSV stamps are 'YYYY-MM-DD HH:MM:SS'. We only keep the date in
    the filename; the full timestamp is preserved in meta.json."""
    return (rt or "")[:10] or "0000-00-00"


def convert(csv_path: Path, out_dir: Path, only_pids: set[str] | None) -> dict:
    with csv_path.open(newline="", encoding="utf-8") as f:
        rdr = csv.DictReader(f)
        missing = CSV_FIELDS - set(rdr.fieldnames or [])
        if missing:
            raise SystemExit(
                f"input CSV is missing required column(s): {sorted(missing)}"
            )
        by_pid: dict[str, list[dict]] = defaultdict(list)
        for row in rdr:
            pid = (row.get("person_id") or "").strip()
            if not pid:
                continue
            if only_pids is not None and pid not in only_pids:
                continue
            by_pid[pid].append(row)

    stats: dict[str, int] = {"patients": 0, "notes": 0, "skipped_empty": 0}
    out_dir.mkdir(parents=True, exist_ok=True)
    for pid, rows in by_pid.items():
        rows.sort(key=lambda r: r.get("report_time") or "")
        patient_dir = out_dir / f"patient_{pid}"
        notes_dir = patient_dir / "notes"
        notes_dir.mkdir(parents=True, exist_ok=True)

        manifest: list[dict] = []
        for idx, r in enumerate(rows, start=1):
            text = (r.get("note_text") or "").strip()
            if not text:
                stats["skipped_empty"] += 1
                continue
            d = date_from_report_time(r.get("report_time") or "")
            slug = slugify(r.get("report_type") or "")
            fname = f"{idx:03d}_{d}_{slug}.txt"
            (notes_dir / fname).write_text(text, encoding="utf-8")
            manifest.append({
                "filename": fname,
                "row_id": r.get("row_id"),
                "report_type": r.get("report_type"),
                "report_time": r.get("report_time"),
            })
            stats["notes"] += 1

        (patient_dir / "meta.json").write_text(
            json.dumps({
                "patient_id": f"patient_{pid}",
                "person_id": pid,
                "phi": True,
                "generated_by": "csv_to_corpus",
                "source_csv": csv_path.name,
                "note_count": len(manifest),
                "notes": manifest,
            }, indent=2),
            encoding="utf-8",
        )
        stats["patients"] += 1
    return stats


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("csv", type=Path, help="input CSV path")
    ap.add_argument("out_dir", type=Path, help="corpus output directory")
    ap.add_argument(
        "--only-pids", type=Path, default=None,
        help="optional file of patient_ids (one per line) to include",
    )
    args = ap.parse_args()

    only = None
    if args.only_pids is not None:
        only = {
            line.strip() for line in args.only_pids.read_text().splitlines()
            if line.strip() and not line.startswith("#")
        }

    stats = convert(args.csv, args.out_dir, only)
    print(json.dumps(stats, indent=2))


if __name__ == "__main__":
    main()
