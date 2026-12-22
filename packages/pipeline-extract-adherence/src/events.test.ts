import { describe, it, expect } from "vitest";
import type { RuleDefinition } from "@chart-review/rule-engine";
import {
  expandEventWorklist, toAnchorEntries, requiredAnchorLists, missingAnchorLists,
  type AnchorEntry,
} from "./events.js";

const anchoredRule: RuleDefinition = {
  rule_id: "R-Step",
  description: "d",
  verdict_if: "x == true",
  event_anchor: "visits",
};
const multiAnchorRule: RuleDefinition = {
  rule_id: "R-Followup",
  description: "d",
  verdict_if: "x == true",
  event_anchor: ["visits", "bursts"],
};
const windowRule: RuleDefinition = {
  rule_id: "R-Spiro",
  description: "d",
  verdict_if: "x == true",
};

const anchors: Record<string, AnchorEntry[]> = {
  visits: [
    { date: "2024-02-01", ref: "encounters:3", meta: { kind: "outpatient" } },
    { date: "2024-11-14", ref: "encounters:18", meta: { kind: "ed" } },
  ],
  bursts: [{ date: "2024-11-14", ref: "drugs:9" }],
};

describe("expandEventWorklist", () => {
  it("expands anchored rules over their lists and window rules to one event", () => {
    const wl = expandEventWorklist([anchoredRule, multiAnchorRule, windowRule], anchors);
    // NOTE the absent "R-Followup@2024-11-14@drugs:9". This expectation used to
    // include it — the fixture's burst falls on the same day as the ED visit, so
    // R-Followup got two events for one occasion and this test asserted that as
    // correct. First-wins by (rule, date) keeps the VISIT, which is where a
    // follow-up is actually arranged.
    expect(wl.map((e) => e.event_id)).toEqual([
      "R-Step@2024-02-01@encounters:3",
      "R-Step@2024-11-14@encounters:18",
      "R-Followup@2024-02-01@encounters:3",
      "R-Followup@2024-11-14@encounters:18",
      "R-Spiro@window",
    ]);
    expect(wl[1].anchor).toEqual({
      type: "visits", date: "2024-11-14", origin: "omop", ref: "encounters:18", meta: { kind: "ed" },
    });
  });

  it("a steroid fill 0-7 days AFTER a visit is that visit's occasion; one before a visit, or later, is its own", () => {
    const wl = expandEventWorklist([multiAnchorRule], {
      visits: [{ date: "2024-03-01", ref: "encounters:1" }, { date: "2024-06-10", ref: "encounters:2" }],
      bursts: [
        { date: "2024-03-02", ref: "drugs:1" },  // ED visit 3/1, prednisolone filled 3/2 -> same occasion
        { date: "2024-03-08", ref: "drugs:2" },  // 7 days after -> still that occasion
        { date: "2024-03-20", ref: "drugs:3" },  // 19 days after -> a new course
        { date: "2024-06-05", ref: "drugs:4" },  // 5 days BEFORE a visit -> its own (the visit is its follow-up)
      ],
    });
    expect(wl.map((e) => e.event_id)).toEqual([
      "R-Followup@2024-03-01@encounters:1",
      "R-Followup@2024-06-10@encounters:2",
      "R-Followup@2024-03-20@drugs:3",
      "R-Followup@2024-06-05@drugs:4",
    ]);
  });

  it("a missing anchor list yields zero anchored events (rollup will EXCLUDE), not a crash", () => {
    const wl = expandEventWorklist([anchoredRule], {});
    expect(wl).toEqual([]);
  });

  it("dedupes the same event_id across overlapping anchor lists, first-wins", () => {
    const rule: RuleDefinition = {
      rule_id: "R-Overlap",
      description: "d",
      verdict_if: "x == true",
      event_anchor: ["ocs_bursts", "obligation_points"],
    };
    const shared: AnchorEntry = { date: "2024-11-14", ref: "drugs:9", meta: { kind: "burst" } };
    const overlapping: Record<string, AnchorEntry[]> = {
      ocs_bursts: [shared],
      obligation_points: [shared],
    };
    const wl = expandEventWorklist([rule], overlapping);
    expect(wl).toHaveLength(1);
    expect(wl[0].event_id).toBe("R-Overlap@2024-11-14@drugs:9");
    // first list wins the anchor type
    expect(wl[0].anchor.type).toBe("ocs_bursts");
  });

  it("a ref-less anchor entry falls back to <name>:<index> in the event_id", () => {
    const rule: RuleDefinition = {
      rule_id: "R-Step",
      description: "d",
      verdict_if: "x == true",
      event_anchor: "visits",
    };
    const noRef: Record<string, AnchorEntry[]> = {
      visits: [{ date: "2024-03-01" }, { date: "2024-03-02" }],
    };
    const wl = expandEventWorklist([rule], noRef);
    expect(wl.map((e) => e.event_id)).toEqual([
      "R-Step@2024-03-01@visits:0",
      "R-Step@2024-03-02@visits:1",
    ]);
  });
});

describe("toAnchorEntries", () => {
  it("narrows raw JSON rows to just objects with a string date", () => {
    const rows: unknown[] = [
      "not an object",
      { ref: "encounters:1" }, // no date
      { date: "2024-01-01", ref: "encounters:2" },
    ];
    expect(toAnchorEntries(rows)).toEqual([{ date: "2024-01-01", ref: "encounters:2" }]);
  });
});

// ── The invariant, checked against the REAL rules and the REAL anchor lists ──
//
// The same-day duplicate survived three layers of checking, all shaped the same
// way. The unit fixture above put the SAME AnchorEntry object in both lists, so
// its ids collided and the dedup fired — a test of the dedup key against itself.
// A session diagnostic aggregated the seeded events by (anchor_type, rule_id),
// which puts the two colliding events in different rows. And the e2e asserted
// `seeded.events > 0`, which a duplicate satisfies.
//
// Each layer asked "are the ids unique / are there events at all". None asked
// "is each occasion counted once". So this suite asserts the occasion invariant
// directly, over the rubric's actual rules and a corpus patient's actual ETL
// output — the two things a hand-built fixture cannot represent.
describe("occasion invariant over the real rubric + corpus anchors", () => {
  const FIXTURES = ["patient_fake_asthma_01", "patient_fake_asthma_smart_01"];

  async function realWorklist(patientId: string) {
    const { loadAdherenceSkill } = await import("./skill-loader.js");
    const { readAnchors } = await import("@chart-review/patients");
    const skill = loadAdherenceSkill("asthma-adherence");
    const anchors: Record<string, AnchorEntry[]> = {};
    for (const [name, rows] of Object.entries(readAnchors(patientId))) {
      anchors[name] = toAnchorEntries(rows);
    }
    return { events: expandEventWorklist(skill.rules, anchors), skill, anchors };
  }

  it.each(FIXTURES)("%s: no rule is judged twice on one date", async (pid) => {
    const { events, anchors } = await realWorklist(pid);
    // Guard the guard: a fixture with no anchors would pass vacuously.
    expect(Object.values(anchors).flat().length).toBeGreaterThan(0);

    const byOccasion = new Map<string, string[]>();
    for (const e of events) {
      if (!e.anchor.date) continue;
      const k = `${e.rule_id}@${e.anchor.date}`;
      byOccasion.set(k, [...(byOccasion.get(k) ?? []), `${e.anchor.type}/${e.anchor.ref}`]);
    }
    const dupes = [...byOccasion].filter(([, v]) => v.length > 1)
      .map(([k, v]) => `${k} <- ${v.join(" + ")}`);
    expect(dupes, "one rule, one date, one event").toEqual([]);
  });

  it.each(FIXTURES)("%s: event_ids are unique too (identity, not just occasion)", async (pid) => {
    const { events } = await realWorklist(pid);
    const ids = events.map((e) => e.event_id);
    expect(ids.length).toBe(new Set(ids).size);
  });

  it("catches the real collision shape: same date, DIFFERENT ref across two lists", async () => {
    // The case the old fixture could not express, written out explicitly so it
    // survives any future change to the corpus fixtures.
    const rule: RuleDefinition = {
      rule_id: "R-Followup", description: "d", verdict_if: "x == true",
      event_anchor: ["asthma_encounters", "ocs_bursts"],
    };
    const wl = expandEventWorklist([rule], {
      asthma_encounters: [{ date: "2025-11-15", ref: "encounters:12201", meta: { kind: "ed" } }],
      ocs_bursts: [{ date: "2025-11-15", ref: "drugs:9103" }],
    });
    expect(wl).toHaveLength(1);
    // First-wins in DECLARATION order: the visit, not the pharmacy row.
    expect(wl[0]!.event_id).toBe("R-Followup@2025-11-15@encounters:12201");
    expect(wl[0]!.anchor.type).toBe("asthma_encounters");
  });

  it("a rule anchored on one list is still judged once per date", async () => {
    // Not reachable through today's ETL (asthma_encounters collapses same-day
    // rows), but the invariant should not depend on an upstream courtesy.
    const rule: RuleDefinition = {
      rule_id: "R-Step", description: "d", verdict_if: "x == true",
      event_anchor: "asthma_encounters",
    };
    const wl = expandEventWorklist([rule], {
      asthma_encounters: [
        { date: "2025-11-15", ref: "encounters:1" },
        { date: "2025-11-15", ref: "encounters:2" },
      ],
    });
    expect(wl.map((e) => e.event_id)).toEqual(["R-Step@2025-11-15@encounters:1"]);
  });
});

// A MISSING anchor list is not an EMPTY one, and only the first is an error.
//
// With no anchors at all, every anchored rule expands to zero events, rolls up
// EXCLUDED, and the run reports complete — every answer high-confidence, a
// third of the rubric gone, and nothing anywhere saying so. That is a
// denominator that collapsed silently. But a list the ETL produced as [] is a
// real fact about the patient (no exacerbations), and refusing it would fail
// every healthy child. The seed step refuses only the first.
describe("requiredAnchorLists / missingAnchorLists", () => {
  const rules = [anchoredRule, multiAnchorRule, windowRule];

  it("lists the anchor names the rules read, deduplicated and sorted", () => {
    expect(requiredAnchorLists(rules)).toEqual(["bursts", "visits"]);
  });

  it("a window-only rule set requires nothing", () => {
    expect(requiredAnchorLists([windowRule])).toEqual([]);
    expect(missingAnchorLists([windowRule], {})).toEqual([]);
  });

  it("reports a list whose key is absent", () => {
    expect(missingAnchorLists(rules, { visits: anchors.visits })).toEqual(["bursts"]);
    expect(missingAnchorLists(rules, {})).toEqual(["bursts", "visits"]);
  });

  it("does NOT report a list that is present but empty", () => {
    // The ETL ran and found nothing — a legitimate patient, not a broken corpus.
    expect(missingAnchorLists(rules, { visits: [], bursts: [] })).toEqual([]);
  });

  it("nothing missing when every list is present", () => {
    expect(missingAnchorLists(rules, anchors)).toEqual([]);
  });
});
