// @vitest-environment jsdom
//
// AdherenceReview — EXHAUSTIVE interaction tests.
//
// Exercises every control in client/src/ui/AdherenceReview.tsx in multiple
// situations, asserting (a) the right write hits the right URL with the right
// method + body (including ?session_id=), (b) the right UI change, (c) disabled
// controls don't fire, (d) errors surface without crashing, and (e) TYPE
// correctness of the `answer` field on the POST body.
//
// Conventions match SpanReview.test.tsx / AdherenceReview.test.tsx: mock
// ../auth's authFetch, build per-test mock implementations, render the pane
// with a fixed session id, and assert against mockAuthFetch.mock.calls.

import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import {
  render, screen, cleanup, waitFor, fireEvent, within, act,
} from "@testing-library/react";
import * as matchers from "@testing-library/jest-dom/matchers";
expect.extend(matchers);

vi.mock("../auth", () => ({
  authFetch: vi.fn(),
}));

// The event chronology renders in the SOURCE pane's Timeline tab now, not in
// this pane. Stubbing NoteViewer lets these tests assert on the contract
// AdherenceReview actually owns — the `adherenceDays` it hands over — instead
// of driving a tab in a component under test for other reasons. The shape of
// those days (blind emits no verdict, compare pairs A/H, not-evaluable stays
// distinct) is covered directly in ui/adherence/build-days.test.ts.
const noteViewerProps: { current: Record<string, unknown> | null } = { current: null };
vi.mock("../NoteViewer", () => ({
  NoteViewer: (props: Record<string, unknown>) => {
    noteViewerProps.current = props;
    return null;
  },
}));

/** The rule line the chronology would render for an event_id. */
function chronologyLine(eventId: string): { verdict?: string; muted?: boolean; validated?: boolean; label?: string } {
  const days = (noteViewerProps.current?.adherenceDays ?? []) as Array<{
    rules: Array<{ event_id: string; label: string; verdict?: string; muted?: boolean; validated?: boolean }>;
  }>;
  for (const d of days) {
    const hit = d.rules.find((r) => r.event_id === eventId);
    if (hit) return hit;
  }
  throw new Error(`no chronology line for ${eventId}`);
}

import { authFetch } from "../auth";
import { AdherenceReview } from "../ui/AdherenceReview";

const mockAuthFetch = authFetch as ReturnType<typeof vi.fn>;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

// ── Response helpers ────────────────────────────────────────────────────────
// Real `fetch().json()` deserializes fresh objects/arrays from response
// bytes on every call — no fixture, however deeply nested, ever survives a
// round trip with its identity intact. A mock that hands back `body` BY
// REFERENCE breaks that: a fixture reused across refetches (e.g. a
// module-level constant) would hand the SAME array/object back every time,
// silently hiding any bug whose root cause is "code assumed object identity
// is stable across a refetch" (see the C2 regression test below, which was
// vacuous before this clone was added). structuredClone reproduces the
// real "fresh graph every call" semantics.
function okJson(body: unknown) {
  return Promise.resolve({ ok: true, json: () => Promise.resolve(structuredClone(body)) } as Response);
}
function errJson(status: number, body: unknown) {
  return Promise.resolve({
    ok: false,
    status,
    statusText: `status ${status}`,
    json: () => Promise.resolve(body),
  } as Response);
}

// ── Parsing helpers over the mock call log ──────────────────────────────────
type Call = [string, RequestInit?];

/** All POSTs to a given write path (question-answer | rule-verdict | event-verdict). */
function postsTo(kind: "question-answer" | "rule-verdict" | "event-verdict"): Array<{ url: string; body: any }> {
  return (mockAuthFetch.mock.calls as Call[])
    .filter(([url, init]) => url.includes(`/adherence/${kind}`) && init?.method === "POST")
    .map(([url, init]) => ({ url, body: JSON.parse((init!.body as string) ?? "{}") }));
}
function lastPost(kind: "question-answer" | "rule-verdict" | "event-verdict") {
  const all = postsTo(kind);
  return all[all.length - 1];
}

// ── Fixtures ────────────────────────────────────────────────────────────────
// A framework with one question of each control variety across two tiers,
// plus three rules: one un-adjudicated, two with engine verdicts.
const FRAMEWORK = {
  ok: true,
  questions_by_tier: {
    "0": [
      {
        question_id: "q_eligible",
        text: "Patient eligible?",
        tier: 0,
        answer_schema: { type: "boolean" },
      },
      {
        question_id: "q_severity",
        text: "Severity band",
        tier: 0,
        answer_schema: { type: "string", enum: ["mild", "moderate", "severe"] },
      },
    ],
    "1": [
      {
        question_id: "q_act_band",
        text: "ACT score band",
        tier: 1,
        answer_schema: { type: "number", enum: [1, 2, 3] },
        retrieval_hints: "look in the pulmonology note",
      },
      {
        question_id: "q_visits",
        text: "Visits in last year",
        tier: 1,
        answer_schema: { type: "number" },
      },
      {
        question_id: "q_notes",
        text: "Free-text notes",
        tier: 1,
        // no answer_schema → text input
      },
    ],
  },
  rules: [
    {
      rule_id: "r_unadjudicated",
      description: "No engine verdict yet",
      verdict_if: "q_eligible == true",
      supporting_questions: ["q_eligible"],
    },
    {
      rule_id: "r_concordant",
      description: "Controller prescribed",
      verdict_if: "q_act_band <= 2",
      nuanced: true,
      supporting_questions: ["q_act_band"],
      // An anchored rule declares which of its questions are answered PER
      // EVENT; that set — not supporting_questions — is what the event form
      // renders, so the reviewer and the agent's work-list ask the same thing.
      event_anchor: "visits",
      event_scoped_questions: ["q_act_band"],
    },
    {
      rule_id: "r_excluded",
      description: "Spirometry follow-up",
      verdict_if: "q_visits >= 1",
      supporting_questions: ["q_visits"],
    },
  ],
  attribution_categories: [
    "DOCUMENTATION_GAP",
    "GUIDELINE_DEVIATION",
    "PATIENT_REFUSAL",
  ],
};

// Single-agent review state. Agent answered each question; r_concordant +
// r_excluded have engine verdicts, r_unadjudicated has none.
function baseState(overrides: Record<string, unknown> = {}) {
  return {
    patient_id: "p1",
    task_id: "asthma-adherence",
    version: 1,
    task_kind: "adherence",
    imported_from_run: "run-1", // guards seed-on-empty so no import POST fires
    question_answers: [
      { question_id: "q_eligible", tier: 0, answer: true, source: "agent" },
      { question_id: "q_severity", tier: 0, answer: "moderate", source: "agent" },
      { question_id: "q_act_band", tier: 1, answer: 2, source: "agent" },
      { question_id: "q_visits", tier: 1, answer: 3, source: "agent" },
      { question_id: "q_notes", tier: 1, answer: "stable", source: "agent" },
    ],
    rule_verdicts: [
      {
        rule_id: "r_concordant",
        verdict: "CONCORDANT",
        source: "rule_engine",
        supporting_questions: ["q_act_band"],
      },
      {
        rule_id: "r_excluded",
        verdict: "EXCLUDED",
        source: "rule_engine",
      },
    ],
    validated_questions: [],
    validated_rules: [],
    agent_question_answers: {
      agent_1: [
        { question_id: "q_eligible", tier: 0, answer: true, source: "agent" },
        { question_id: "q_severity", tier: 0, answer: "moderate", source: "agent" },
        { question_id: "q_act_band", tier: 1, answer: 2, source: "agent" },
        { question_id: "q_visits", tier: 1, answer: 3, source: "agent" },
        { question_id: "q_notes", tier: 1, answer: "stable", source: "agent" },
      ],
    },
    agent_rule_verdicts: {},
    ...overrides,
  };
}

// Rule-event fixture (event-concordance design): two anchored events (their
// answers reference question_ids that exist in FRAMEWORK) + one window event,
// with matching rollups. Layered onto baseState() only by tests that opt in
// via stateWithEvents() — plain baseState() (used by the other 42 tests)
// stays event-less, which doubles as the "legacy" fixture for parity test (d).
const RULE_EVENTS = [
  {
    event_id: "ev_1",
    rule_id: "r_concordant",
    anchor: { type: "encounter", date: "2025-03-01", origin: "note", ref: "note_12" },
    evaluable: true,
    // TWO committed answers, deliberately — see fix I8's test: editing only
    // one must post only that one, proving untouched answers are never
    // re-stamped source:"reviewer".
    answers: [
      { question_id: "q_act_band", tier: 1, answer: 2 },
      { question_id: "q_visits", tier: 1, answer: 5 },
    ],
    verdict: "CONCORDANT",
    source: "rule_engine",
  },
  {
    event_id: "ev_2",
    rule_id: "r_excluded",
    anchor: { type: "encounter", date: "2025-04-15", origin: "note", ref: "note_20" },
    evaluable: false,
    evaluable_reason: "no visit note found",
    answers: [{ question_id: "q_visits", tier: 1, answer: null }],
    // undefined, NOT "EXCLUDED" (Task 6 review, Important 1) — the engine
    // never emits a verdict for a not-evaluable event; a stray "EXCLUDED"
    // here was masking the "NE vs genuinely-absent vs a real EXCLUDED
    // verdict" distinction the compare-mode chip fix depends on. Review
    // mode is unaffected either way — its badge already branches on
    // `evaluable === false` BEFORE ever reading e.verdict.
    verdict: undefined,
    source: "rule_engine",
  },
  {
    event_id: "ev_window",
    rule_id: "r_unadjudicated",
    anchor: { type: "window", origin: "omop" },
    verdict: "NON_CONCORDANT",
    source: "rule_engine",
  },
];
const RULE_ROLLUPS = [
  { rule_id: "r_concordant", n_events: 1, n_evaluable: 1, n_concordant: 1, n_non_concordant: 0, n_excluded: 0, rate: 1, period_verdict: "CONCORDANT" },
  { rule_id: "r_excluded", n_events: 1, n_evaluable: 0, n_concordant: 0, n_non_concordant: 0, n_excluded: 1, rate: null, period_verdict: "EXCLUDED" },
  { rule_id: "r_unadjudicated", n_events: 1, n_evaluable: 1, n_concordant: 0, n_non_concordant: 1, n_excluded: 0, rate: 0, period_verdict: "NON_CONCORDANT" },
];
function stateWithEvents(overrides: Record<string, unknown> = {}) {
  return baseState({
    rule_events: RULE_EVENTS,
    rule_rollups: RULE_ROLLUPS,
    validated_events: [],
    ...overrides,
  });
}

// Build a mock impl. `state` is a function so callers can mutate between
// refreshes; `postResult` lets a test make a POST fail.
function setupMocks(opts: {
  state?: () => unknown;
  framework?: unknown;
  frameworkResult?: () => Promise<Response>;
  reviewResult?: () => Promise<Response>;
  postResult?: (kind: string) => Promise<Response> | undefined;
} = {}) {
  const getState = opts.state ?? (() => baseState());
  mockAuthFetch.mockImplementation((url: string, init?: RequestInit) => {
    if (url.includes("/api/tasks/") && url.includes("/adherence")) {
      return opts.frameworkResult ? opts.frameworkResult() : okJson(opts.framework ?? FRAMEWORK);
    }
    if (url.includes("/adherence/question-answer") && init?.method === "POST") {
      return opts.postResult?.("question-answer") ?? okJson({ ok: true });
    }
    if (url.includes("/adherence/rule-verdict") && init?.method === "POST") {
      return opts.postResult?.("rule-verdict") ?? okJson({ ok: true });
    }
    if (url.includes("/adherence/event-verdict") && init?.method === "POST") {
      return opts.postResult?.("event-verdict") ?? okJson({ ok: true, version: 2 });
    }
    if (url.includes("/api/reviews/")) {
      return opts.reviewResult ? opts.reviewResult() : okJson(getState());
    }
    if (url.includes("/api/runs")) return okJson([]);
    return okJson(null);
  });
}

function renderPane(props: Partial<Parameters<typeof AdherenceReview>[0]> = {}) {
  return render(
    <AdherenceReview
      patientId="p1"
      patientDisplay="Patient 1"
      taskId="asthma-adherence"
      onBack={() => {}}
      activeSessionId="sess-1"
      {...props}
    />,
  );
}

// Wait until the framework + state have loaded (the tier headers render).
async function waitLoaded() {
  await waitFor(() => expect(screen.getByText(/T0 · Eligibility/)).toBeInTheDocument());
}

// Find the enum / boolean / text / number control associated with a question
// by locating the QuestionRow containing its question_id then querying within
// it. A question_id can ALSO appear inside rule cards (Inputs: / fed by:
// provenance), so getByText is ambiguous — we walk each match up to its row and
// keep the one whose container is the .grid-cols-12 QuestionRow (not a rule
// card). The qid in a QuestionRow lives in a `font-mono text-[11px]` span.
function questionIdSpan(questionId: string): HTMLElement {
  const matches = screen
    .getAllByText(questionId)
    .filter((el) => el.tagName === "SPAN" && el.className.includes("font-mono"));
  // Prefer the one inside a grid-cols-12 row (the QuestionRow header span).
  const inRow = matches.find((el) => {
    let p: HTMLElement | null = el;
    while (p && !p.className.includes("grid-cols-12")) p = p.parentElement;
    return Boolean(p);
  });
  const chosen = inRow ?? matches[0];
  if (!chosen) throw new Error(`question id span not found for ${questionId}`);
  return chosen;
}
function rowFor(questionId: string): HTMLElement {
  let el: HTMLElement | null = questionIdSpan(questionId);
  while (el && !el.className.includes("grid-cols-12")) el = el.parentElement;
  if (!el) throw new Error(`row not found for ${questionId}`);
  return el;
}
/** Is a given question's QuestionRow currently rendered (tier expanded)? */
function questionRowPresent(questionId: string): boolean {
  const matches = screen
    .queryAllByText(questionId)
    .filter((el) => el.tagName === "SPAN" && el.className.includes("font-mono"));
  return matches.some((el) => {
    let p: HTMLElement | null = el;
    while (p && !p.className.includes("grid-cols-12")) p = p.parentElement;
    return Boolean(p);
  });
}
function controlIn(questionId: string): HTMLElement {
  const row = rowFor(questionId);
  const ctrl = row.querySelector("select, input") as HTMLElement | null;
  if (!ctrl) throw new Error(`control not found for ${questionId}`);
  return ctrl;
}
function saveBtnIn(questionId: string): HTMLButtonElement {
  const row = rowFor(questionId);
  return within(row).getByRole("button") as HTMLButtonElement;
}

// Find a rule card div by its rule_id.
function ruleCardFor(ruleId: string): HTMLElement {
  const idEl = screen.getByText(ruleId);
  let el: HTMLElement | null = idEl;
  // Walk up to the px-3 py-2 space-y-1.5 rule row container.
  while (el && !el.className.includes("space-y-1.5")) el = el.parentElement;
  if (!el) throw new Error(`rule card not found for ${ruleId}`);
  return el;
}
function verdictSelectIn(ruleId: string): HTMLSelectElement {
  const card = ruleCardFor(ruleId);
  const sel = within(card)
    .getAllByRole("combobox")
    .find((el) => within(el).queryByText("— select verdict —"));
  if (!sel) throw new Error(`verdict select not found for ${ruleId}`);
  return sel as HTMLSelectElement;
}
function ruleSaveBtn(ruleId: string): HTMLButtonElement {
  const card = ruleCardFor(ruleId);
  return within(card).getByRole("button", { name: /accept|save|✓/i }) as HTMLButtonElement;
}

// ────────────────────────────────────────────────────────────────────────────
// 1. Question override — ENUM
// ────────────────────────────────────────────────────────────────────────────
describe("Question override — enum", () => {
  it("(a) string-enum: selecting an option POSTs answer as the string", async () => {
    setupMocks();
    renderPane();
    await waitLoaded();

    const sel = controlIn("q_severity") as HTMLSelectElement;
    fireEvent.change(sel, { target: { value: "severe" } });
    fireEvent.click(saveBtnIn("q_severity"));

    await waitFor(() => expect(postsTo("question-answer").length).toBe(1));
    const post = lastPost("question-answer");
    expect(post.url).toContain("/api/reviews/p1/asthma-adherence/adherence/question-answer");
    expect(post.url).toContain("session_id=sess-1");
    expect(post.body.question_id).toBe("q_severity");
    expect(post.body.answer).toBe("severe");
    expect(typeof post.body.answer).toBe("string");
  });

  it("(b) NUMBER-enum: selecting '2' POSTs the NUMBER 2, not the string '2'", async () => {
    // Start the agent at band 1 so selecting "2" is a real change → dirty → Save.
    const state = baseState();
    (state.question_answers as any[]).find((a) => a.question_id === "q_act_band").answer = 1;
    (state.agent_question_answers as any).agent_1.find(
      (a: any) => a.question_id === "q_act_band",
    ).answer = 1;
    setupMocks({ state: () => state });
    renderPane();
    await waitLoaded();

    const sel = controlIn("q_act_band") as HTMLSelectElement;
    fireEvent.change(sel, { target: { value: "2" } });
    fireEvent.click(saveBtnIn("q_act_band"));

    await waitFor(() => expect(postsTo("question-answer").length).toBe(1));
    const post = lastPost("question-answer");
    expect(post.body.question_id).toBe("q_act_band");
    // Load-bearing: the wire value must be the NUMBER 2 (typeof number), not "2".
    expect(post.body.answer).toBe(2);
    expect(typeof post.body.answer).toBe("number");
  });

  it("(c) selecting the agent's exact value shows the '= A1' source match", async () => {
    setupMocks(); // agent answered band 2
    renderPane();
    await waitLoaded();

    // Agent answered 2; draft starts at 2 → already matches.
    const row = rowFor("q_act_band");
    expect(within(row).getByText(/=\s*A1/)).toBeInTheDocument();

    // Selecting a DIFFERENT value drops the match label.
    const sel = controlIn("q_act_band") as HTMLSelectElement;
    fireEvent.change(sel, { target: { value: "3" } });
    await waitFor(() => {
      expect(within(rowFor("q_act_band")).queryByText(/=\s*A1/)).not.toBeInTheDocument();
    });

    // Re-selecting the agent's number restores the match.
    fireEvent.change(sel, { target: { value: "2" } });
    await waitFor(() => {
      expect(within(rowFor("q_act_band")).getByText(/=\s*A1/)).toBeInTheDocument();
    });
  });

  it("(d) POST error surfaces the message without crashing", async () => {
    setupMocks({
      postResult: (k) => (k === "question-answer"
        ? errJson(409, { message: "conflict saving answer" })
        : undefined),
    });
    renderPane();
    await waitLoaded();

    const sel = controlIn("q_severity") as HTMLSelectElement;
    fireEvent.change(sel, { target: { value: "severe" } });
    fireEvent.click(saveBtnIn("q_severity"));

    await waitFor(() => expect(screen.getByText("conflict saving answer")).toBeInTheDocument());
    // The framework + rows are still present (no crash / unmount).
    expect(screen.getByText("q_severity")).toBeInTheDocument();
  });

  it("(e) clearing an enum to '—' POSTs answer:null", async () => {
    setupMocks();
    renderPane();
    await waitLoaded();

    const sel = controlIn("q_severity") as HTMLSelectElement;
    fireEvent.change(sel, { target: { value: "" } });
    fireEvent.click(saveBtnIn("q_severity"));

    await waitFor(() => expect(postsTo("question-answer").length).toBe(1));
    expect(lastPost("question-answer").body.answer).toBe(null);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// 1'. Question override — BOOLEAN select
// ────────────────────────────────────────────────────────────────────────────
describe("Question override — boolean", () => {
  it("selecting false POSTs the BOOLEAN false (distinct from null)", async () => {
    setupMocks(); // agent answered true
    renderPane();
    await waitLoaded();

    const sel = controlIn("q_eligible") as HTMLSelectElement;
    expect(sel.value).toBe("true");
    fireEvent.change(sel, { target: { value: "false" } });
    fireEvent.click(saveBtnIn("q_eligible"));

    await waitFor(() => expect(postsTo("question-answer").length).toBe(1));
    const post = lastPost("question-answer");
    expect(post.body.answer).toBe(false);
    expect(typeof post.body.answer).toBe("boolean");
  });

  it("selecting '—' POSTs answer:null", async () => {
    setupMocks();
    renderPane();
    await waitLoaded();

    const sel = controlIn("q_eligible") as HTMLSelectElement;
    fireEvent.change(sel, { target: { value: "" } });
    fireEvent.click(saveBtnIn("q_eligible"));

    await waitFor(() => expect(postsTo("question-answer").length).toBe(1));
    expect(lastPost("question-answer").body.answer).toBe(null);
  });

  it("re-selecting true after false POSTs true again", async () => {
    setupMocks();
    renderPane();
    await waitLoaded();

    const sel = controlIn("q_eligible") as HTMLSelectElement;
    fireEvent.change(sel, { target: { value: "false" } });
    fireEvent.change(sel, { target: { value: "true" } });
    // draft === agent answer (true) again → not dirty → button reads "Accept".
    const btn = saveBtnIn("q_eligible");
    fireEvent.click(btn);

    await waitFor(() => expect(postsTo("question-answer").length).toBe(1));
    expect(lastPost("question-answer").body.answer).toBe(true);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// 2. Question override — NUMBER input
// ────────────────────────────────────────────────────────────────────────────
describe("Question override — number input", () => {
  it("typing a number POSTs answer as a NUMBER", async () => {
    setupMocks();
    renderPane();
    await waitLoaded();

    const input = controlIn("q_visits") as HTMLInputElement;
    expect(input.getAttribute("type")).toBe("number");
    fireEvent.change(input, { target: { value: "7" } });
    fireEvent.click(saveBtnIn("q_visits"));

    await waitFor(() => expect(postsTo("question-answer").length).toBe(1));
    const post = lastPost("question-answer");
    expect(post.body.answer).toBe(7);
    expect(typeof post.body.answer).toBe("number");
  });

  it("clearing the number input to empty POSTs answer:null (unanswered)", async () => {
    setupMocks();
    renderPane();
    await waitLoaded();

    const input = controlIn("q_visits") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.click(saveBtnIn("q_visits"));

    await waitFor(() => expect(postsTo("question-answer").length).toBe(1));
    expect(lastPost("question-answer").body.answer).toBe(null);
  });

  it("typing a decimal POSTs the parsed float", async () => {
    setupMocks();
    renderPane();
    await waitLoaded();

    const input = controlIn("q_visits") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "2.5" } });
    fireEvent.click(saveBtnIn("q_visits"));

    await waitFor(() => expect(postsTo("question-answer").length).toBe(1));
    expect(lastPost("question-answer").body.answer).toBe(2.5);
  });

  it("non-numeric input is guarded: never POSTs NaN", async () => {
    setupMocks();
    renderPane();
    await waitLoaded();

    const input = controlIn("q_visits") as HTMLInputElement;
    // jsdom's number input rejects non-numeric and reports value "".
    fireEvent.change(input, { target: { value: "abc" } });
    fireEvent.click(saveBtnIn("q_visits"));

    await waitFor(() => expect(postsTo("question-answer").length).toBe(1));
    const ans = lastPost("question-answer").body.answer;
    // Must be null (empty → unanswered), and crucially never NaN. Note: even if
    // the component computed NaN, JSON.stringify serializes NaN → null, so we
    // additionally assert the raw wire bytes carry "answer":null (never "NaN").
    expect(ans).toBe(null);
    expect(Number.isNaN(ans)).toBe(false);
    const rawCall = (mockAuthFetch.mock.calls as Call[]).find(
      ([url, init]) => url.includes("/adherence/question-answer") && init?.method === "POST",
    );
    const rawBody = rawCall?.[1]?.body as string;
    expect(rawBody).toContain('"answer":null');
    expect(rawBody).not.toContain("NaN");
  });
});

// ────────────────────────────────────────────────────────────────────────────
// 3. Question override — TEXT input
// ────────────────────────────────────────────────────────────────────────────
describe("Question override — text input", () => {
  it("typing text POSTs answer as a string", async () => {
    setupMocks();
    renderPane();
    await waitLoaded();

    const input = controlIn("q_notes") as HTMLInputElement;
    expect(input.getAttribute("type")).toBe("text");
    fireEvent.change(input, { target: { value: "worsening cough" } });
    fireEvent.click(saveBtnIn("q_notes"));

    await waitFor(() => expect(postsTo("question-answer").length).toBe(1));
    const post = lastPost("question-answer");
    expect(post.body.answer).toBe("worsening cough");
    expect(typeof post.body.answer).toBe("string");
  });

  it("clearing text to empty POSTs answer:null", async () => {
    setupMocks();
    renderPane();
    await waitLoaded();

    const input = controlIn("q_notes") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.click(saveBtnIn("q_notes"));

    await waitFor(() => expect(postsTo("question-answer").length).toBe(1));
    expect(lastPost("question-answer").body.answer).toBe(null);
  });

  it("a long unicode value flows through unchanged", async () => {
    setupMocks();
    renderPane();
    await waitLoaded();

    const value = "héllo — 🚑 " + "x".repeat(500);
    const input = controlIn("q_notes") as HTMLInputElement;
    fireEvent.change(input, { target: { value } });
    fireEvent.click(saveBtnIn("q_notes"));

    await waitFor(() => expect(postsTo("question-answer").length).toBe(1));
    expect(lastPost("question-answer").body.answer).toBe(value);
  });

  it("whitespace-only text is preserved as-is (not trimmed to null)", async () => {
    setupMocks();
    renderPane();
    await waitLoaded();

    const input = controlIn("q_notes") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.click(saveBtnIn("q_notes"));

    await waitFor(() => expect(postsTo("question-answer").length).toBe(1));
    // The component only nulls the empty string; whitespace stays a string.
    expect(lastPost("question-answer").body.answer).toBe("   ");
  });
});

// ────────────────────────────────────────────────────────────────────────────
// 4. Rule verdict Save
// ────────────────────────────────────────────────────────────────────────────
describe("Rule verdict Save", () => {
  it("(a) un-adjudicated rule: verdict defaults to '', Save disabled, attribution hidden", async () => {
    setupMocks();
    renderPane();
    await waitLoaded();

    const sel = verdictSelectIn("r_unadjudicated");
    expect(sel.value).toBe("");

    const card = ruleCardFor("r_unadjudicated");
    expect(within(card).queryByText("— attribution —")).not.toBeInTheDocument();

    expect(ruleSaveBtn("r_unadjudicated").disabled).toBe(true);

    // Clicking the disabled button fires nothing.
    fireEvent.click(ruleSaveBtn("r_unadjudicated"));
    expect(postsTo("rule-verdict").length).toBe(0);
  });

  it("(b) picking CONCORDANT enables Save → POSTs verdict CONCORDANT", async () => {
    setupMocks();
    renderPane();
    await waitLoaded();

    const sel = verdictSelectIn("r_unadjudicated");
    fireEvent.change(sel, { target: { value: "CONCORDANT" } });
    const btn = ruleSaveBtn("r_unadjudicated");
    expect(btn.disabled).toBe(false);
    fireEvent.click(btn);

    await waitFor(() => expect(postsTo("rule-verdict").length).toBe(1));
    const post = lastPost("rule-verdict");
    expect(post.url).toContain("/api/reviews/p1/asthma-adherence/adherence/rule-verdict");
    expect(post.url).toContain("session_id=sess-1");
    expect(post.body.rule_id).toBe("r_unadjudicated");
    expect(post.body.verdict).toBe("CONCORDANT");
    // No NON_CONCORDANT → attribution undefined, rationale undefined.
    expect(post.body.attribution).toBeUndefined();
    expect(post.body.rationale).toBeUndefined();
  });

  it("(c) picking NON_CONCORDANT reveals attribution + rationale and POSTs both", async () => {
    setupMocks();
    renderPane();
    await waitLoaded();

    const sel = verdictSelectIn("r_unadjudicated");
    fireEvent.change(sel, { target: { value: "NON_CONCORDANT" } });

    const card = ruleCardFor("r_unadjudicated");
    // Attribution select + rationale textarea appear.
    await waitFor(() => expect(within(card).getByText("— attribution —")).toBeInTheDocument());
    // The attribution select is the one that has the "— attribution —" option.
    const attribution = within(card)
      .getAllByRole("combobox")
      .find((el) => within(el).queryByText("— attribution —")) as HTMLSelectElement;
    const rationale = within(card).getByPlaceholderText(/rationale/i) as HTMLTextAreaElement;

    fireEvent.change(attribution, { target: { value: "GUIDELINE_DEVIATION" } });
    fireEvent.change(rationale, { target: { value: "no controller despite poor control" } });
    fireEvent.click(ruleSaveBtn("r_unadjudicated"));

    await waitFor(() => expect(postsTo("rule-verdict").length).toBe(1));
    const post = lastPost("rule-verdict");
    expect(post.body.verdict).toBe("NON_CONCORDANT");
    expect(post.body.attribution).toBe("GUIDELINE_DEVIATION");
    expect(post.body.rationale).toBe("no controller despite poor control");
  });

  it("(d) picking EXCLUDED POSTs verdict EXCLUDED with no attribution row", async () => {
    setupMocks();
    renderPane();
    await waitLoaded();

    const sel = verdictSelectIn("r_unadjudicated");
    fireEvent.change(sel, { target: { value: "EXCLUDED" } });
    const card = ruleCardFor("r_unadjudicated");
    expect(within(card).queryByText("— attribution —")).not.toBeInTheDocument();
    fireEvent.click(ruleSaveBtn("r_unadjudicated"));

    await waitFor(() => expect(postsTo("rule-verdict").length).toBe(1));
    const post = lastPost("rule-verdict");
    expect(post.body.verdict).toBe("EXCLUDED");
    expect(post.body.attribution).toBeUndefined();
  });

  it("(e) POST error surfaces without crashing", async () => {
    setupMocks({
      postResult: (k) => (k === "rule-verdict"
        ? errJson(500, { error: "verdict write blew up" })
        : undefined),
    });
    renderPane();
    await waitLoaded();

    const sel = verdictSelectIn("r_unadjudicated");
    fireEvent.change(sel, { target: { value: "CONCORDANT" } });
    fireEvent.click(ruleSaveBtn("r_unadjudicated"));

    await waitFor(() => expect(screen.getByText("verdict write blew up")).toBeInTheDocument());
    expect(screen.getByText("r_unadjudicated")).toBeInTheDocument();
  });

  it("a rule WITH an engine verdict pre-selects it and Save reads 'Accept'", async () => {
    setupMocks();
    renderPane();
    await waitLoaded();

    const sel = verdictSelectIn("r_concordant");
    expect(sel.value).toBe("CONCORDANT");
    // Not dirty → button is "Accept" and enabled.
    const btn = ruleSaveBtn("r_concordant");
    expect(btn.disabled).toBe(false);
    expect(btn.textContent).toMatch(/Accept/);

    // Accepting the engine verdict re-POSTs the same verdict.
    fireEvent.click(btn);
    await waitFor(() => expect(postsTo("rule-verdict").length).toBe(1));
    expect(lastPost("rule-verdict").body.verdict).toBe("CONCORDANT");
  });

  it("changing an engine CONCORDANT → NON_CONCORDANT marks dirty (button 'Save')", async () => {
    setupMocks();
    renderPane();
    await waitLoaded();

    const sel = verdictSelectIn("r_concordant");
    fireEvent.change(sel, { target: { value: "NON_CONCORDANT" } });
    await waitFor(() => expect(ruleSaveBtn("r_concordant").textContent).toMatch(/Save/));
  });
});

// ────────────────────────────────────────────────────────────────────────────
// 5. Attribution dropdown
// ────────────────────────────────────────────────────────────────────────────
describe("Attribution dropdown", () => {
  it("only renders for NON_CONCORDANT", async () => {
    setupMocks();
    renderPane();
    await waitLoaded();

    const sel = verdictSelectIn("r_unadjudicated");
    const card = ruleCardFor("r_unadjudicated");

    // CONCORDANT / EXCLUDED → no attribution row.
    fireEvent.change(sel, { target: { value: "CONCORDANT" } });
    expect(within(card).queryByText("— attribution —")).not.toBeInTheDocument();
    fireEvent.change(sel, { target: { value: "EXCLUDED" } });
    expect(within(card).queryByText("— attribution —")).not.toBeInTheDocument();
    // NON_CONCORDANT → appears.
    fireEvent.change(sel, { target: { value: "NON_CONCORDANT" } });
    expect(within(card).getByText("— attribution —")).toBeInTheDocument();
  });

  it("lists every framework attribution category as an option", async () => {
    setupMocks();
    renderPane();
    await waitLoaded();

    fireEvent.change(verdictSelectIn("r_unadjudicated"), { target: { value: "NON_CONCORDANT" } });
    const card = ruleCardFor("r_unadjudicated");
    for (const cat of FRAMEWORK.attribution_categories) {
      expect(within(card).getByRole("option", { name: cat })).toBeInTheDocument();
    }
  });

  it("selecting then clearing attribution back to none POSTs attribution undefined", async () => {
    setupMocks();
    renderPane();
    await waitLoaded();

    fireEvent.change(verdictSelectIn("r_unadjudicated"), { target: { value: "NON_CONCORDANT" } });
    const card = ruleCardFor("r_unadjudicated");
    const attribution = within(card)
      .getAllByRole("combobox")
      .find((el) => within(el).queryByText("— attribution —")) as HTMLSelectElement;

    fireEvent.change(attribution, { target: { value: "PATIENT_REFUSAL" } });
    fireEvent.change(attribution, { target: { value: "" } });
    fireEvent.click(ruleSaveBtn("r_unadjudicated"));

    await waitFor(() => expect(postsTo("rule-verdict").length).toBe(1));
    expect(lastPost("rule-verdict").body.attribution).toBeUndefined();
  });

  it("a persisted NON_CONCORDANT attribution renders selected", async () => {
    const state = baseState({
      rule_verdicts: [
        {
          rule_id: "r_unadjudicated",
          verdict: "NON_CONCORDANT",
          attribution: "DOCUMENTATION_GAP",
          rationale: "missing note",
          source: "reviewer",
        },
      ],
    });
    setupMocks({ state: () => state });
    renderPane();
    await waitLoaded();

    const card = ruleCardFor("r_unadjudicated");
    const attribution = within(card)
      .getAllByRole("combobox")
      .find((el) => within(el).queryByText("— attribution —")) as HTMLSelectElement;
    expect(attribution.value).toBe("DOCUMENTATION_GAP");
  });
});

// ────────────────────────────────────────────────────────────────────────────
// 6. Rationale textarea
// ────────────────────────────────────────────────────────────────────────────
describe("Rationale textarea", () => {
  it("typed rationale flows into the POST body", async () => {
    setupMocks();
    renderPane();
    await waitLoaded();

    fireEvent.change(verdictSelectIn("r_unadjudicated"), { target: { value: "NON_CONCORDANT" } });
    const card = ruleCardFor("r_unadjudicated");
    const rationale = within(card).getByPlaceholderText(/rationale/i) as HTMLTextAreaElement;
    fireEvent.change(rationale, { target: { value: "see addendum" } });
    fireEvent.click(ruleSaveBtn("r_unadjudicated"));

    await waitFor(() => expect(postsTo("rule-verdict").length).toBe(1));
    expect(lastPost("rule-verdict").body.rationale).toBe("see addendum");
  });

  it("empty rationale POSTs rationale undefined (|| undefined coercion)", async () => {
    setupMocks();
    renderPane();
    await waitLoaded();

    fireEvent.change(verdictSelectIn("r_unadjudicated"), { target: { value: "NON_CONCORDANT" } });
    fireEvent.click(ruleSaveBtn("r_unadjudicated"));

    await waitFor(() => expect(postsTo("rule-verdict").length).toBe(1));
    expect(lastPost("rule-verdict").body.rationale).toBeUndefined();
  });

  it("long + unicode rationale survives intact", async () => {
    setupMocks();
    renderPane();
    await waitLoaded();

    const value = "rationale ✓ Ünicöde — long ".repeat(80);
    fireEvent.change(verdictSelectIn("r_unadjudicated"), { target: { value: "NON_CONCORDANT" } });
    const card = ruleCardFor("r_unadjudicated");
    const rationale = within(card).getByPlaceholderText(/rationale/i) as HTMLTextAreaElement;
    fireEvent.change(rationale, { target: { value } });
    fireEvent.click(ruleSaveBtn("r_unadjudicated"));

    await waitFor(() => expect(postsTo("rule-verdict").length).toBe(1));
    expect(lastPost("rule-verdict").body.rationale).toBe(value);
  });

  it("does NOT desync from props after a refresh (re-fetch reseeds the draft)", async () => {
    // After save the component refreshes; the new state carries the saved
    // rationale, and the textarea must reflect the persisted value.
    let saved: any = null;
    const state = baseState();
    mockAuthFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes("/api/tasks/") && url.includes("/adherence")) return okJson(FRAMEWORK);
      if (url.includes("/adherence/rule-verdict") && init?.method === "POST") {
        saved = JSON.parse((init!.body as string));
        return okJson({ ok: true });
      }
      if (url.includes("/api/reviews/")) {
        const s = baseState();
        if (saved) {
          (s.rule_verdicts as any[]) = [
            { rule_id: saved.rule_id, verdict: saved.verdict, attribution: saved.attribution, rationale: saved.rationale, source: "reviewer" },
          ];
        }
        return okJson(s);
      }
      if (url.includes("/api/runs")) return okJson([]);
      return okJson(null);
    });
    void state;
    renderPane();
    await waitLoaded();

    fireEvent.change(verdictSelectIn("r_unadjudicated"), { target: { value: "NON_CONCORDANT" } });
    const card = ruleCardFor("r_unadjudicated");
    const rationale = within(card).getByPlaceholderText(/rationale/i) as HTMLTextAreaElement;
    fireEvent.change(rationale, { target: { value: "persisted reason" } });
    fireEvent.click(ruleSaveBtn("r_unadjudicated"));

    // After refresh, the persisted verdict + rationale render in the row.
    await waitFor(() => {
      const c = ruleCardFor("r_unadjudicated");
      const ta = within(c).getByPlaceholderText(/rationale/i) as HTMLTextAreaElement;
      expect(ta.value).toBe("persisted reason");
    });
  });
});

// ────────────────────────────────────────────────────────────────────────────
// 7. Tier expand / collapse
// ────────────────────────────────────────────────────────────────────────────
describe("Tier expand / collapse", () => {
  it("tiers start expanded; collapsing T0 hides its questions but leaves T1 visible", async () => {
    setupMocks();
    renderPane();
    await waitLoaded();

    expect(questionRowPresent("q_eligible")).toBe(true);
    expect(questionRowPresent("q_act_band")).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: /T0 · Eligibility/ }));
    await waitFor(() => expect(questionRowPresent("q_eligible")).toBe(false));
    // T1 still open.
    expect(questionRowPresent("q_act_band")).toBe(true);
  });

  it("collapsing then re-expanding T1 restores its questions independently", async () => {
    setupMocks();
    renderPane();
    await waitLoaded();

    const t1 = screen.getByRole("button", { name: /T1 · Assessment/ });
    fireEvent.click(t1);
    await waitFor(() => expect(questionRowPresent("q_act_band")).toBe(false));
    // T0 unaffected.
    expect(questionRowPresent("q_eligible")).toBe(true);

    fireEvent.click(t1);
    await waitFor(() => expect(questionRowPresent("q_act_band")).toBe(true));
  });
});

// ────────────────────────────────────────────────────────────────────────────
// 8. Back
// ────────────────────────────────────────────────────────────────────────────
describe("Back button", () => {
  it("calls onBack exactly once per click", async () => {
    const onBack = vi.fn();
    setupMocks();
    renderPane({ onBack });
    await waitLoaded();

    fireEvent.click(screen.getByRole("button", { name: /back/i }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("Back is available during the loading state (before framework loads)", async () => {
    const onBack = vi.fn();
    // Framework never resolves; pane shows the loading header with Back.
    mockAuthFetch.mockImplementation((url: string) => {
      if (url.includes("/api/tasks/")) return new Promise<Response>(() => {}); // never settles
      return okJson(null);
    });
    renderPane({ onBack });

    const back = await screen.findByRole("button", { name: /back/i });
    fireEvent.click(back);
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// 9. Edge states
// ────────────────────────────────────────────────────────────────────────────
describe("Edge states", () => {
  it("(a1) framework OK but review fetch errors → error shown, no crash", async () => {
    setupMocks({ reviewResult: () => errJson(404, { message: "no review state" }) });
    renderPane();
    await waitLoaded();

    // The component sets a generic "review load failed: 404" message.
    await waitFor(() => expect(screen.getByText(/review load failed: 404/)).toBeInTheDocument());
    // Framework UI still renders.
    expect(screen.getByText("Question framework")).toBeInTheDocument();
  });

  it("(a2) review OK but framework fetch errors → framework error, stays on loading shell", async () => {
    setupMocks({ frameworkResult: () => errJson(500, { message: "framework load failed hard" }) });
    renderPane();

    await waitFor(() => expect(screen.getByText("framework load failed hard")).toBeInTheDocument());
    // No tier headers (meta never loaded) but Back is present (no crash).
    expect(screen.queryByText(/T0 · Eligibility/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /back/i })).toBeInTheDocument();
  });

  it("(b) an answer for a question_id NOT in the framework (orphan) does not crash", async () => {
    const state = baseState();
    (state.question_answers as any[]).push({
      question_id: "q_ghost", tier: 9, answer: "boo", source: "agent",
    });
    setupMocks({ state: () => state });
    renderPane();
    await waitLoaded();

    // The orphan answer is silently ignored; real rows still render.
    expect(screen.queryByText("q_ghost")).not.toBeInTheDocument();
    expect(questionRowPresent("q_eligible")).toBe(true);
  });

  it("(c) a rule_verdict for a rule_id NOT in the framework (orphan) does not crash", async () => {
    const state = baseState({
      rule_verdicts: [
        { rule_id: "r_ghost", verdict: "CONCORDANT", source: "rule_engine" },
        { rule_id: "r_concordant", verdict: "CONCORDANT", source: "rule_engine" },
      ],
    });
    setupMocks({ state: () => state });
    renderPane();
    await waitLoaded();

    expect(screen.queryByText("r_ghost")).not.toBeInTheDocument();
    expect(screen.getByText("r_concordant")).toBeInTheDocument();
  });

  it("(d) answer values false / 0 / '' / null render distinctly (false ≠ unanswered)", async () => {
    // Five text-schema questions so each value renders via JSON.stringify in
    // the Agent column and via the text control in the Reviewer column.
    const framework = {
      ok: true,
      questions_by_tier: {
        "0": [
          { question_id: "q_false", text: "bool false", tier: 0 },
          { question_id: "q_zero", text: "num zero", tier: 0 },
          { question_id: "q_empty", text: "empty str", tier: 0 },
          { question_id: "q_null", text: "null", tier: 0 },
        ],
      },
      rules: [],
      attribution_categories: [],
    };
    const state = baseState({
      question_answers: [
        { question_id: "q_false", tier: 0, answer: false, source: "agent" },
        { question_id: "q_zero", tier: 0, answer: 0, source: "agent" },
        { question_id: "q_empty", tier: 0, answer: "", source: "agent" },
        { question_id: "q_null", tier: 0, answer: null, source: "agent" },
      ],
      agent_question_answers: {
        agent_1: [
          { question_id: "q_false", tier: 0, answer: false, source: "agent" },
          { question_id: "q_zero", tier: 0, answer: 0, source: "agent" },
          { question_id: "q_empty", tier: 0, answer: "", source: "agent" },
          { question_id: "q_null", tier: 0, answer: null, source: "agent" },
        ],
      },
    });
    setupMocks({ framework, state: () => state });
    renderPane();
    await waitFor(() => expect(screen.getByText("q_false")).toBeInTheDocument());

    // Single-agent Agent column JSON.stringify renders each distinctly. Read
    // the Agent column's `.font-mono` cell directly (the same JSON also appears
    // in the Reasoning & evidence summary, so scope to the agent value cell).
    const agentValue = (qid: string) => {
      const row = rowFor(qid);
      // The Agent column is the col-span-3 block whose label is "Agent".
      const cells = Array.from(row.querySelectorAll<HTMLElement>("div.font-mono"));
      // The first .font-mono in the row is the agent value (qid header span is
      // font-mono too, but it is text-[11px]; the agent value div is plain).
      const valueCell = cells.find((c) => !c.className.includes("text-[11px]"));
      return valueCell?.textContent ?? "";
    };
    expect(agentValue("q_false")).toBe("false");
    expect(agentValue("q_zero")).toBe("0");
    expect(agentValue("q_empty")).toBe('""');
    expect(agentValue("q_null")).toBe("null");

    // The Reviewer text control: false / 0 / "" become non-empty (or empty)
    // string renderings via String(); null becomes an empty field. Crucially
    // q_false's input is "false" (not empty) so false is NOT confused with
    // unanswered.
    const falseInput = controlIn("q_false") as HTMLInputElement;
    expect(falseInput.value).toBe("false");
    const zeroInput = controlIn("q_zero") as HTMLInputElement;
    expect(zeroInput.value).toBe("0");
    const nullInput = controlIn("q_null") as HTMLInputElement;
    expect(nullInput.value).toBe("");
  });
});

// ────────────────────────────────────────────────────────────────────────────
// 10. session_id threading on the write URLs
// ────────────────────────────────────────────────────────────────────────────
describe("session_id threading", () => {
  it("every read + write carries ?session_id=", async () => {
    setupMocks();
    renderPane();
    await waitLoaded();

    // The initial review-state read carried the session id.
    const reviewReads = (mockAuthFetch.mock.calls as Call[]).filter(
      ([url]) => url.includes("/api/reviews/"),
    );
    expect(reviewReads.length).toBeGreaterThan(0);
    expect(reviewReads.every(([url]) => url.includes("session_id=sess-1"))).toBe(true);

    // A write also carries it.
    fireEvent.change(controlIn("q_severity"), { target: { value: "mild" } });
    fireEvent.click(saveBtnIn("q_severity"));
    await waitFor(() => expect(postsTo("question-answer").length).toBe(1));
    expect(lastPost("question-answer").url).toContain("session_id=sess-1");
  });

  it("with no activeSessionId the write URL omits the query string", async () => {
    setupMocks();
    renderPane({ activeSessionId: null });
    await waitLoaded();

    fireEvent.change(controlIn("q_severity"), { target: { value: "mild" } });
    fireEvent.click(saveBtnIn("q_severity"));
    await waitFor(() => expect(postsTo("question-answer").length).toBe(1));
    const url = lastPost("question-answer").url;
    expect(url).toContain("/adherence/question-answer");
    expect(url).not.toContain("session_id=");
  });
});

// jsdom has no scrollIntoView implementation. vi.spyOn requires the target
// property to already be a function, so seed a base no-op ONCE at module
// load; each test below wraps it with vi.spyOn(...).mockImplementation(), and
// the file's global afterEach (vi.restoreAllMocks()) unwraps back to this
// no-op rather than to "undefined".
if (typeof Element.prototype.scrollIntoView !== "function") {
  Element.prototype.scrollIntoView = () => {};
}

/** The EventRow container for a given event_id (id="event-row-<id>", set by
 *  the component so EventTimeline's onSelectEvent can scroll to it). */
function eventRowFor(eventId: string): HTMLElement {
  const row = document.getElementById(`event-row-${eventId}`);
  if (!row) throw new Error(`event row not found for ${eventId}`);
  return row as HTMLElement;
}
/** EventRow's Save button, by ACCESSIBLE NAME — not a single-match
 *  getByRole("button") assumption, because a row with a note-origin anchor
 *  ref also renders an "Open note" button (I10). */
function eventSaveBtn(row: HTMLElement): HTMLButtonElement {
  return within(row).getByRole("button", { name: /save|validated/i }) as HTMLButtonElement;
}

// ────────────────────────────────────────────────────────────────────────────
// 11. Event timeline + per-event validation (Task 4, event-concordance design)
// ────────────────────────────────────────────────────────────────────────────
describe("Event timeline + per-event validation", () => {
  it("(b) EventRow Save posts ONLY the CHANGED answer, never a re-stamp of the untouched one (I8)", async () => {
    setupMocks({ state: () => stateWithEvents() });
    renderPane();
    await waitLoaded();

    // ev_1 carries TWO committed answers (q_act_band, q_visits). Edit only
    // q_act_band (the number-enum <select>) and leave q_visits untouched.
    const row = eventRowFor("ev_1");
    const sel = within(row).getByRole("combobox") as HTMLSelectElement;
    fireEvent.change(sel, { target: { value: "3" } });

    const readsBefore = (mockAuthFetch.mock.calls as Call[]).filter(
      ([url]) => url.includes("/api/reviews/"),
    ).length;

    fireEvent.click(eventSaveBtn(row));

    await waitFor(() => expect(postsTo("event-verdict").length).toBe(1));
    const post = lastPost("event-verdict");
    expect(post.url).toContain("/api/reviews/p1/asthma-adherence/adherence/event-verdict");
    expect(post.url).toContain("session_id=sess-1");
    expect(post.body.event_id).toBe("ev_1");
    // This is the assertion that discriminates I8: q_visits (unchanged, still
    // 5) must NOT be in the payload — only the edited q_act_band.
    expect(post.body.answers).toEqual([{ question_id: "q_act_band", answer: 3 }]);
    // Always an explicit boolean (C3) — the event stayed evaluable throughout.
    expect(post.body.evaluable).toBe(true);

    // refreshState() re-fetches review state after a successful save.
    await waitFor(() => {
      const readsAfter = (mockAuthFetch.mock.calls as Call[]).filter(
        ([url]) => url.includes("/api/reviews/"),
      ).length;
      expect(readsAfter).toBeGreaterThan(readsBefore);
    });
  });

  it("(c) 'Not evaluable' with an empty reason disables Save; filling it in enables Save and posts evaluable:false", async () => {
    setupMocks({ state: () => stateWithEvents() });
    renderPane();
    await waitLoaded();

    // ev_1 starts evaluable (no reason) so the checkbox starts unchecked.
    const row = eventRowFor("ev_1");
    const checkbox = within(row).getByRole("checkbox") as HTMLInputElement;
    const saveBtn = eventSaveBtn(row);

    expect(checkbox.checked).toBe(false);
    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);
    expect(saveBtn.disabled).toBe(true);
    expect(within(row).getByText(/reason required/i)).toBeInTheDocument();

    const reasonInput = within(row).getByPlaceholderText(/reason/i) as HTMLInputElement;
    // aria-label is also present (fix 13) — assert both ways of finding it agree.
    expect(within(row).getByLabelText(/not evaluable reason/i)).toBe(reasonInput);
    fireEvent.change(reasonInput, { target: { value: "  chart unavailable for this encounter  " } });
    expect(eventSaveBtn(row).disabled).toBe(false);

    fireEvent.click(eventSaveBtn(row));

    await waitFor(() => expect(postsTo("event-verdict").length).toBe(1));
    const post = lastPost("event-verdict");
    expect(post.body.event_id).toBe("ev_1");
    expect(post.body.evaluable).toBe(false);
    // Trimmed before posting (fix 13).
    expect(post.body.evaluable_reason).toBe("chart unavailable for this encounter");
  });

  it("(d) a state WITHOUT rule_events renders no timeline and no Events section (legacy parity)", async () => {
    setupMocks(); // plain baseState() — no rule_events key
    renderPane();
    await waitLoaded();

    expect(screen.queryByRole("button", { name: /^Events/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/Events:.*validated/)).not.toBeInTheDocument();
    // Everything else renders exactly as before.
    expect(screen.getByText("Question framework")).toBeInTheDocument();
    expect(screen.getByText(/Rules judged once for the period/)).toBeInTheDocument();
  });

  it("drafts survive a refresh triggered by ANOTHER row's save (C2)", async () => {
    setupMocks({ state: () => stateWithEvents() });
    renderPane();
    await waitLoaded();

    // Edit ev_1's q_act_band but do NOT save it.
    const row1 = eventRowFor("ev_1");
    const sel1 = within(row1).getByRole("combobox") as HTMLSelectElement;
    fireEvent.change(sel1, { target: { value: "3" } });
    expect(sel1.value).toBe("3");

    // Fully edit + save a DIFFERENT row (ev_2) — its own real change.
    const row2 = eventRowFor("ev_2");
    const visitsInput = row2.querySelector('input[type="number"]') as HTMLInputElement;
    fireEvent.change(visitsInput, { target: { value: "4" } });
    fireEvent.click(eventSaveBtn(row2));

    await waitFor(() => expect(postsTo("event-verdict").length).toBe(1));
    // refreshState() re-fetches and re-renders with a BRAND NEW state object
    // (new array/object identities throughout) — ev_1's still-unsaved edit
    // must survive this, not silently revert to the canonical "2".
    await waitFor(() => {
      const freshSel1 = within(eventRowFor("ev_1")).getByRole("combobox") as HTMLSelectElement;
      expect(freshSel1.value).toBe("3");
    });
  });

  it("drafts survive the Events section collapsing and reopening (I5)", async () => {
    setupMocks({ state: () => stateWithEvents() });
    renderPane();
    await waitLoaded();

    const row1 = eventRowFor("ev_1");
    const sel1 = within(row1).getByRole("combobox") as HTMLSelectElement;
    fireEvent.change(sel1, { target: { value: "3" } });

    const eventsToggle = screen.getByRole("button", { name: /^Events/ });
    fireEvent.click(eventsToggle); // collapse
    await waitFor(() => expect(document.getElementById("event-row-ev_1")).not.toBeInTheDocument());
    fireEvent.click(eventsToggle); // reopen
    await waitFor(() => expect(document.getElementById("event-row-ev_1")).toBeInTheDocument());

    const freshSel1 = within(eventRowFor("ev_1")).getByRole("combobox") as HTMLSelectElement;
    expect(freshSel1.value).toBe("3");
  });

  it("selecting an event while the Events section is collapsed opens it and scrolls to the row (I6)", async () => {
    const scrollSpy = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    setupMocks({ state: () => stateWithEvents() });
    renderPane();
    await waitLoaded();

    fireEvent.click(screen.getByRole("button", { name: /^Events/ })); // collapse
    await waitFor(() => expect(document.getElementById("event-row-ev_1")).not.toBeInTheDocument());

    // The chronology now lives in the source pane and reports a selection
    // through onSelectAdherenceEvent. Invoking the prop this pane hands over
    // IS the contract under test — a window-rule chip would not do, since
    // window rules deliberately do not open the section (they have no
    // EventRow to scroll to).
    const onSelect = noteViewerProps.current!.onSelectAdherenceEvent as (id: string) => void;
    await act(async () => { onSelect("ev_1"); });

    // The section reopens (the row exists again)...
    await waitFor(() => expect(document.getElementById("event-row-ev_1")).toBeInTheDocument());
    // ...and only THEN does the scroll effect fire against it.
    await waitFor(() => expect(scrollSpy).toHaveBeenCalled());
    const scrolledEl = scrollSpy.mock.instances[scrollSpy.mock.instances.length - 1] as HTMLElement;
    expect(scrolledEl.id).toBe("event-row-ev_1");
  });

  it("I7: rules sit in the section for the scope they are judged at, per-event ones carrying a rate", async () => {
    // Replaces the window-rule chip strip, which duplicated rules the Rules
    // section already listed. Scope is now carried by WHICH section a rule
    // appears in — a badge in a mixed list was not legible.
    setupMocks({ state: () => stateWithEvents() });
    renderPane();
    await waitLoaded();

    const periodHeading = screen.getByText(/Rules judged once for the period/);
    const eventHeading = screen.getByText(/Rules judged per event/);
    const periodSection = periodHeading.closest("section")!;
    const eventSection = eventHeading.closest("section")!;

    // r_unadjudicated has no event_anchor; r_concordant does.
    expect(within(periodSection).getByText("r_unadjudicated")).toBeInTheDocument();
    expect(within(eventSection).getByText("r_concordant")).toBeInTheDocument();
    // A per-event rule has no single verdict — its readout is a rate.
    expect(within(eventSection).getByText(/\d+\/\d+ events/)).toBeInTheDocument();
    // No duplicate chip strip.
    expect(screen.queryByText(/Window rules/)).toBeNull();
  });

  it("I8: page order is eligibility gate, then events, then the period conclusions", async () => {
    // The order is the feature. T2-SpecialtyReferral's instruction tells the
    // annotator to read T1-WorstControlLevel, which the engine reduces from the
    // per-event control levels — with the period block first that value was
    // still empty when they reached the question needing it. Events therefore
    // sit ABOVE the period block. Eligibility stays first regardless: a patient
    // who fails the gate contributes nothing, so annotating their events before
    // checking it is the most wasteful order available.
    setupMocks({
      state: () => stateWithEvents(),
      framework: {
        ...FRAMEWORK,
        rules: [
          {
            rule_id: "R-T0-Eligible",
            description: "study eligibility gate",
            verdict_if: "q_eligible == true",
            supporting_questions: ["q_eligible"],
          },
          ...FRAMEWORK.rules,
        ],
      },
    });
    renderPane();
    await waitLoaded();

    // Headings by role — "Events" also appears in the completion strip
    // ("Events: 0 / 3"), so the accordion is matched as a button.
    const order = [
      screen.getByRole("heading", { name: /^Eligibility/ }),
      screen.getByRole("button", { name: /^Events/ }),
      screen.getByRole("heading", { name: /^Question framework/ }),
      screen.getByRole("heading", { name: /^Rules judged once for the period/ }),
    ];
    for (let i = 1; i < order.length; i++) {
      // Node.compareDocumentPosition: 4 = the argument FOLLOWS this node.
      expect(order[i - 1]!.compareDocumentPosition(order[i]!) & 4).toBe(4);
    }

    // The gate sits in the Eligibility block, not down in the period rules.
    const eligibilitySection = order[0]!.closest("section")!;
    expect(within(eligibilitySection).getByText("R-T0-Eligible")).toBeInTheDocument();
    const periodRulesSection = order[3]!.closest("section")!;
    expect(within(periodRulesSection).queryByText("R-T0-Eligible")).toBeNull();
  });

  it("a row the ENGINE ruled out is not pre-ticked, so an untouched Save does not strike it (2026-12-22 repro)", async () => {
    const events = RULE_EVENTS.map((e) => e.event_id === "ev_2"
      ? { ...e, evaluable_reason: "event_evaluable_if not met" } : e);
    setupMocks({ state: () => stateWithEvents({ rule_events: events }) });
    renderPane();
    await waitLoaded();
    const row = eventRowFor("ev_2");
    expect((within(row).getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
    fireEvent.click(eventSaveBtn(row));
    await waitFor(() => expect(postsTo("event-verdict").length).toBe(1));
    expect(lastPost("event-verdict").body.evaluable).toBe(true);
  });

  it("unchecking 'Not evaluable' posts evaluable:true, undoing a prior mis-marking (C3)", async () => {
    setupMocks({ state: () => stateWithEvents() });
    renderPane();
    await waitLoaded();

    // ev_2 starts evaluable:false with a preset reason.
    const row = eventRowFor("ev_2");
    const checkbox = within(row).getByRole("checkbox") as HTMLInputElement;
    expect(checkbox.checked).toBe(true);

    fireEvent.click(checkbox); // uncheck → evaluable again
    expect(checkbox.checked).toBe(false);

    fireEvent.click(eventSaveBtn(row));

    await waitFor(() => expect(postsTo("event-verdict").length).toBe(1));
    const post = lastPost("event-verdict");
    expect(post.body.event_id).toBe("ev_2");
    expect(post.body.evaluable).toBe(true);
    expect(post.body.evaluable_reason).toBeUndefined();
  });

  it("a failed event save preserves the draft and shows a row-scoped error, not the page banner (I12)", async () => {
    // Bespoke mock (not setupMocks' postResult) so ONLY ev_1's save fails —
    // ev_2's succeeds below to force a REAL refresh (fresh object identities
    // throughout `state`, thanks to okJson's clone) while ev_1's failed
    // draft + error are still pending. THAT is the assertion that actually
    // discriminates "draft preserved" from the old child-local pattern: a
    // single-row failure with no other activity preserves the draft either
    // way (no refetch ever happens), so it proves nothing on its own.
    const state = stateWithEvents();
    mockAuthFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes("/api/tasks/") && url.includes("/adherence")) return okJson(FRAMEWORK);
      if (url.includes("/adherence/event-verdict") && init?.method === "POST") {
        const body = JSON.parse((init!.body as string) ?? "{}");
        if (body.event_id === "ev_1") return errJson(500, { message: "event save blew up" });
        return okJson({ ok: true, version: 2 });
      }
      if (url.includes("/api/reviews/")) return okJson(state);
      if (url.includes("/api/runs")) return okJson([]);
      return okJson(null);
    });
    renderPane();
    await waitLoaded();

    const row = eventRowFor("ev_1");
    const sel = within(row).getByRole("combobox") as HTMLSelectElement;
    fireEvent.change(sel, { target: { value: "3" } });
    fireEvent.click(eventSaveBtn(row));

    await waitFor(() => expect(within(eventRowFor("ev_1")).getByText("event save blew up")).toBeInTheDocument());
    // Draft preserved — the select still shows the edited value, not reverted.
    expect((within(eventRowFor("ev_1")).getByRole("combobox") as HTMLSelectElement).value).toBe("3");
    // Row-scoped only — the page-level banner never shows this message.
    let outsideRow = screen
      .queryAllByText("event save blew up")
      .filter((el) => !eventRowFor("ev_1").contains(el));
    expect(outsideRow.length).toBe(0);

    // Now successfully save a DIFFERENT row (ev_2) — this is the forced
    // refresh. Under the old pattern this would (a) revert ev_1's draft
    // back to "2" (child-local state re-syncing off the now-different
    // `event.answers` identity) and (b) wipe the page-level error via
    // refreshState's own `setError(null)`, even though ev_1's failure was
    // never resolved.
    const row2 = eventRowFor("ev_2");
    const visitsInput = row2.querySelector('input[type="number"]') as HTMLInputElement;
    fireEvent.change(visitsInput, { target: { value: "4" } });
    fireEvent.click(eventSaveBtn(row2));
    await waitFor(() => expect(
      postsTo("event-verdict").filter((p) => p.body.event_id === "ev_2").length,
    ).toBe(1));

    await waitFor(() => {
      const freshRow1 = eventRowFor("ev_1");
      expect(within(freshRow1).getByText("event save blew up")).toBeInTheDocument();
      expect((within(freshRow1).getByRole("combobox") as HTMLSelectElement).value).toBe("3");
    });
    outsideRow = screen
      .queryAllByText("event save blew up")
      .filter((el) => !eventRowFor("ev_1").contains(el));
    expect(outsideRow.length).toBe(0);
  });

  it("'Events: N / M validated' counts only anchored events, excluding the window event", async () => {
    setupMocks({ state: () => stateWithEvents({ validated_events: ["ev_1"] }) });
    renderPane();
    await waitLoaded();

    // 2 anchored events (ev_1, ev_2); ev_window is excluded from both N and M.
    expect(screen.getByText("Events: 1 / 2 validated")).toBeInTheDocument();
  });

  it("I4: a validated row reads '✓ Validated' until edited, then flips to a dirty 'Save'", async () => {
    setupMocks({ state: () => stateWithEvents({ validated_events: ["ev_1"] }) });
    renderPane();
    await waitLoaded();

    const row = eventRowFor("ev_1");
    expect(eventSaveBtn(row).textContent).toMatch(/✓ Validated/);

    const sel = within(row).getByRole("combobox") as HTMLSelectElement;
    fireEvent.change(sel, { target: { value: "3" } });
    await waitFor(() => expect(eventSaveBtn(eventRowFor("ev_1")).textContent).toBe("Save"));
  });

  it("I9/I10: EventRow headlines what happened, keeps the rule text one click away, and the note ref actionable", async () => {
    setupMocks({ state: () => stateWithEvents() });
    renderPane();
    await waitLoaded();

    const row = eventRowFor("ev_1");
    // The headline says WHAT happened, not which rule id — the id and the
    // anchor row ref are machine handles and moved to the card's title.
    expect(within(row).queryByText("r_concordant")).toBeNull();
    // The rule's full text (guideline citation + worked definition) is behind a
    // disclosure so it doesn't sit between the reviewer and the controls.
    const disclosure = within(row).getByText(/What this rule asks/);
    expect(disclosure).toBeInTheDocument();
    fireEvent.click(disclosure);
    expect(within(row).getByText("Controller prescribed")).toBeInTheDocument();
    // The note-origin anchor ref is still a clickable button, not inert text.
    expect(within(row).getByRole("button", { name: "note_12" })).toBeInTheDocument();
  });

  it("I11: an anchored event with NO committed answers still renders its per-event controls plus a notice", async () => {
    const noAnswersState = stateWithEvents({
      rule_events: RULE_EVENTS.map((e) => (e.event_id === "ev_1" ? { ...e, answers: [] } : e)),
    });
    setupMocks({ state: () => noAnswersState });
    renderPane();
    await waitLoaded();

    const row = eventRowFor("ev_1");
    expect(within(row).getByText(/no answers committed/i)).toBeInTheDocument();
    // r_concordant declares q_act_band as its per-event question and reads it
    // in verdict_if — so it still gets an (empty) control rather than zero.
    expect(within(row).getByRole("combobox")).toBeInTheDocument();
  });
});

// ────────────────────────────────────────────────────────────────────────────
// 12. Compare mode (Task 6, agent-vs-human — spec 2026-08-24 event-concordance
//     design). EventTimeline's mode="compare" chip pairs / human-only strip
//     were already built and tested (see block 11 above) — this exercises
//     ONLY the host wiring: the session picker, the read-only compare fetch,
//     and the matched/agent-only/human-only summary.
// ────────────────────────────────────────────────────────────────────────────
describe("Compare mode (Task 6)", () => {
  // Three sessions for the picker: the ACTIVE one (sess-1, excluded by
  // activeSessionId), a compare target (sess-2, gold/blind), and one whose
  // cohort does NOT cover patient p1 (sess-3 — Task 6 review Critical 2:
  // must never even appear as a selectable option). Same response shape
  // GET /api/sessions/:taskId returns — { sessions: SessionListItem[] } —
  // see server/session-routes.ts buildSessionListing / SessionSwitcher.tsx.
  const SESSIONS_LIST = {
    sessions: [
      {
        session: {
          session_id: "sess-1", session_num: 1, name: "Main session", state: "active",
          started_at: "2025-01-01T00:00:00Z", cohort: { patient_ids: ["p1"] },
        },
        iter_count: 1, iter_ids: ["iter-1"],
      },
      {
        session: {
          session_id: "sess-2", session_num: 2, name: "Blind gold v1", state: "active",
          started_at: "2025-02-01T00:00:00Z", cohort: { patient_ids: ["p1"] }, blind: true,
        },
        iter_count: 1, iter_ids: ["iter-2"],
      },
      {
        session: {
          session_id: "sess-3", session_num: 3, name: "Other cohort", state: "active",
          started_at: "2025-03-01T00:00:00Z", cohort: { patient_ids: ["p2"] },
        },
        iter_count: 1, iter_ids: ["iter-3"],
      },
    ],
  };

  // ACTIVE-session fixture demonstrating the Critical-1 bug directly: ev_1's
  // CANONICAL entry (rule_events) has been REVIEWER-EDITED — source:
  // "reviewer", verdict flipped to NON_CONCORDANT — exactly "the normal
  // state after any validation" the review describes. agent_rule_events
  // preserves the frozen ORIGINAL agent draft (verdict CONCORDANT). Before
  // the fix, the "A:" chip read the canonical array and showed "A: NC" —
  // the reviewer's own edit mislabeled as the agent's opinion (and, since
  // the compare side below also happens to be NON_CONCORDANT, that would
  // have rendered as manufactured AGREEMENT with the human side). After the
  // fix, "A:" reads agent_rule_events.agent_1 and correctly shows "A: C".
  const ACTIVE_STATE_REVIEWER_EDITED = stateWithEvents({
    agent_rule_events: {
      agent_1: [
        { ...RULE_EVENTS[0], verdict: "CONCORDANT", source: "agent" },
        RULE_EVENTS[1],
        RULE_EVENTS[2],
      ],
    },
    rule_events: [
      { ...RULE_EVENTS[0], verdict: "NON_CONCORDANT", source: "reviewer" },
      RULE_EVENTS[1],
      RULE_EVENTS[2],
    ],
    validated_events: ["ev_1"],
  });

  // Compare-session review state: rule_events deliberately diverges from the
  // active session's RULE_EVENTS (ev_1, ev_2, ev_window) —
  //   - ev_1: present on BOTH sides, human's OWN verdict is NON_CONCORDANT
  //     (matches the reviewer's canonical edit above but NOT the agent's
  //     original CONCORDANT draft — the discriminating case for Critical 1).
  //   - ev_2, ev_window: agent-only (compare side lacks them; ev_window is a
  //     window stub, excluded from the anchored enumeration entirely).
  //   - ev_human_only: compare-only (agent side lacks it).
  // → anchored matched=1 (ev_1), agent only=1 (ev_2), human only=1 (ev_human_only);
  //   ev_window reported separately as "+1 window rules" (Important 2).
  const COMPARE_STATE = {
    ...stateWithEvents(),
    rule_events: [
      { ...RULE_EVENTS[0], verdict: "NON_CONCORDANT" },
      {
        event_id: "ev_human_only",
        rule_id: "r_concordant",
        anchor: { type: "encounter", date: "2025-05-01", origin: "note", ref: "note_30" },
        evaluable: true,
        answers: [],
        verdict: "NON_CONCORDANT",
        source: "reviewer",
      },
    ],
  };

  function setupCompareMocks() {
    mockAuthFetch.mockImplementation((url: string) => {
      if (url.includes("/api/tasks/") && url.includes("/adherence")) return okJson(FRAMEWORK);
      if (url.includes("/api/sessions/")) return okJson(SESSIONS_LIST);
      if (url.includes("/api/reviews/") && url.includes("session_id=sess-2")) return okJson(COMPARE_STATE);
      if (url.includes("/api/reviews/")) return okJson(ACTIVE_STATE_REVIEWER_EDITED);
      if (url.includes("/api/runs")) return okJson([]);
      return okJson(null);
    });
  }

  function optionTexts(select: HTMLSelectElement): string[] {
    return Array.from(select.querySelectorAll("option")).map((o) => o.textContent ?? "");
  }

  /** The picker <select>, waiting for a specific session's <option> to have
   *  arrived (the sessions-list fetch is async — this avoids racing a
   *  fireEvent.change against an <option> that doesn't exist in the DOM
   *  yet, which jsdom silently no-ops instead of erroring on). */
  async function selectCompareSession(sessionId: string): Promise<HTMLSelectElement> {
    const picker = (await screen.findByLabelText(/compare with session/i)) as HTMLSelectElement;
    await waitFor(() => expect(picker.querySelector(`option[value="${sessionId}"]`)).toBeTruthy());
    fireEvent.change(picker, { target: { value: sessionId } });
    return picker;
  }

  it("choosing a session issues the second review fetch (?session_id=<that id>), renders compare chips sourced from the agent draft (Critical 1), and excludes patient-uncovered sessions (Critical 2)", async () => {
    setupCompareMocks();
    renderPane();
    await waitLoaded();

    const picker = (await screen.findByLabelText(/compare with session/i)) as HTMLSelectElement;
    await waitFor(() => expect(optionTexts(picker)).toContain("Blind gold v1 (gold)"));
    // The ACTIVE session (sess-1) must never appear as a compare target.
    expect(optionTexts(picker)).not.toContain("Main session");
    // sess-3's cohort doesn't cover patient p1 — must never be offered, and
    // (Critical 2) never fetched at all.
    expect(optionTexts(picker).some((t) => t.includes("Other cohort"))).toBe(false);

    await selectCompareSession("sess-2");

    await waitFor(() => {
      expect(
        (mockAuthFetch.mock.calls as Call[]).some(
          ([url]) => url.includes("/api/reviews/p1/asthma-adherence") && url.includes("session_id=sess-2"),
        ),
      ).toBe(true);
    });
    expect(
      (mockAuthFetch.mock.calls as Call[]).some(([url]) => url.includes("session_id=sess-3")),
    ).toBe(false);

    // Compare chips render INSIDE ev_1's card — the FROZEN agent draft's
    // CONCORDANT ("A: C"), not the reviewer-edited canonical NON_CONCORDANT
    // that would otherwise (falsely) agree with the human side's own "H: NC".
    // This is the assertion that fails against the pre-fix code (which read
    // canonical rule_events and would show "A: NC" here instead).
    await waitFor(() => {
      expect(chronologyLine("ev_1").verdict).toBe("A: C · H: NC");
    });
    // The axis-naming row names which agent draft is in use — proves the
    // shadow-map path (not the fallback) was taken.
    expect(screen.getByText(/agent draft: agent_1/)).toBeInTheDocument();
    // ...and since the shadow map WAS available, the fallback warning must
    // NOT render (it's only for when there's nothing to fall back FROM but
    // the edited canonical array).
    expect(screen.queryByText(/carry your edits/)).not.toBeInTheDocument();
  });

  it("the fallback warning renders when there's no agent-draft shadow map (Critical 1, PLUS)", async () => {
    // No agent_rule_events key at all — ev_1 is reviewer-edited on the
    // canonical array with nothing to fall back FROM.
    const fallbackState = stateWithEvents({
      rule_events: [
        { ...RULE_EVENTS[0], verdict: "NON_CONCORDANT", source: "reviewer" },
        RULE_EVENTS[1],
        RULE_EVENTS[2],
      ],
    });
    mockAuthFetch.mockImplementation((url: string) => {
      if (url.includes("/api/tasks/") && url.includes("/adherence")) return okJson(FRAMEWORK);
      if (url.includes("/api/sessions/")) return okJson(SESSIONS_LIST);
      if (url.includes("/api/reviews/") && url.includes("session_id=sess-2")) return okJson(COMPARE_STATE);
      if (url.includes("/api/reviews/")) return okJson(fallbackState);
      if (url.includes("/api/runs")) return okJson([]);
      return okJson(null);
    });
    renderPane();
    await waitLoaded();
    await selectCompareSession("sess-2");

    // 1 of 3 events (ev_1) on the canonical array is reviewer-sourced.
    await waitFor(() => {
      expect(screen.getByText(/⚠ 1 of 3 events on the agent side carry your edits/)).toBeInTheDocument();
    });
    expect(screen.getByText(/\(includes your edits\)/)).toBeInTheDocument();
  });

  it("the compare summary counts ANCHORED events only and reports window rules separately (Important 2)", async () => {
    setupCompareMocks();
    renderPane();
    await waitLoaded();

    await selectCompareSession("sess-2");

    await waitFor(() => {
      expect(
        screen.getByText("matched: 1 · agent only: 1 · human only: 1 · +1 window rules"),
      ).toBeInTheDocument();
    });
  });

  it("setting the picker back to '—' clears compare mode (chips gone, back to the plain review-mode badge)", async () => {
    setupCompareMocks();
    renderPane();
    await waitLoaded();

    const picker = await selectCompareSession("sess-2");
    await waitFor(() => expect(chronologyLine("ev_1").verdict).toContain("A: C"));

    fireEvent.change(picker, { target: { value: "" } });

    await waitFor(() => {
      // No compare pair left...
      expect(chronologyLine("ev_1").verdict ?? "").not.toContain("A:");
      // ...and the plain review-mode verdict badge is back, reading the
      // CANONICAL (reviewer-edited) verdict — NON_CONCORDANT on
      // ACTIVE_STATE_REVIEWER_EDITED — not the agent draft the compare
      // chip used a moment ago. Review mode was never in scope for the
      // Critical-1 fix; it's correct for it to show the current, edited
      // truth.
      // ...and the plain review verdict is back, reading the CANONICAL
      // (reviewer-edited) value rather than the agent draft the compare pair
      // showed a moment ago.
      expect(chronologyLine("ev_1").verdict).toBe("NON_CONCORDANT");
    });
    // The summary disappears along with compare mode.
    expect(screen.queryByText(/matched:/)).not.toBeInTheDocument();
  });

  it("a compare session with rule_events: [] does NOT activate compare mode — 'no state for this patient' instead (Critical 2)", async () => {
    mockAuthFetch.mockImplementation((url: string) => {
      if (url.includes("/api/tasks/") && url.includes("/adherence")) return okJson(FRAMEWORK);
      if (url.includes("/api/sessions/")) return okJson(SESSIONS_LIST);
      if (url.includes("/api/reviews/") && url.includes("session_id=sess-2")) {
        return okJson({ patient_id: "p1", task_id: "asthma-adherence", version: 1, task_kind: "adherence", rule_events: [] });
      }
      if (url.includes("/api/reviews/")) return okJson(ACTIVE_STATE_REVIEWER_EDITED);
      if (url.includes("/api/runs")) return okJson([]);
      return okJson(null);
    });
    renderPane();
    await waitLoaded();

    await selectCompareSession("sess-2");

    await waitFor(() => {
      expect(screen.getByText("this session has no state for p1")).toBeInTheDocument();
    });
    // NOT total disagreement — no chips, no summary at all.
    expect(chronologyLine("ev_1").verdict ?? "").not.toContain("A:");
    expect(screen.queryByText(/matched:/)).not.toBeInTheDocument();
  });

  it("compareSessionId === activeSessionId never renders as a self-comparison (Important 3)", async () => {
    setupCompareMocks();
    const { rerender } = renderPane();
    await waitLoaded();

    await selectCompareSession("sess-2");
    await waitFor(() => expect(chronologyLine("ev_1").verdict).toContain("A: C"));

    // App can auto-select the EXACT session the reviewer picked as compare,
    // without remounting AdherenceReview — just a changed activeSessionId prop.
    rerender(
      <AdherenceReview
        patientId="p1"
        patientDisplay="Patient 1"
        taskId="asthma-adherence"
        onBack={() => {}}
        activeSessionId="sess-2"
      />,
    );

    await waitFor(() => {
      expect(chronologyLine("ev_1").verdict ?? "").not.toContain("A:");
    });
    expect(screen.queryByText(/matched:/)).not.toBeInTheDocument();
  });

  it("after saveEvent, the A: chip reflects the new canonical value when there's no agent-draft shadow (fallback mode; already worked — locked in)", async () => {
    let activeState: Record<string, unknown> = stateWithEvents();
    mockAuthFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes("/api/tasks/") && url.includes("/adherence")) return okJson(FRAMEWORK);
      if (url.includes("/api/sessions/")) return okJson(SESSIONS_LIST);
      if (url.includes("/adherence/event-verdict") && init?.method === "POST") {
        const body = JSON.parse((init!.body as string) ?? "{}");
        const newBand = body.answers?.find((a: { question_id: string }) => a.question_id === "q_act_band")?.answer;
        activeState = {
          ...activeState,
          rule_events: (activeState.rule_events as Array<Record<string, unknown>>).map((e) =>
            e.event_id === body.event_id
              ? {
                  ...e,
                  answers: (e.answers as Array<{ question_id: string; answer: unknown }>).map((a) =>
                    a.question_id === "q_act_band" ? { ...a, answer: newBand } : a),
                  verdict: newBand <= 2 ? "CONCORDANT" : "NON_CONCORDANT",
                  source: "reviewer",
                }
              : e,
          ),
        };
        return okJson({ ok: true, version: 2 });
      }
      if (url.includes("/api/reviews/") && url.includes("session_id=sess-2")) return okJson(COMPARE_STATE);
      if (url.includes("/api/reviews/")) return okJson(activeState);
      if (url.includes("/api/runs")) return okJson([]);
      return okJson(null);
    });
    renderPane();
    await waitLoaded();
    await selectCompareSession("sess-2");

    await waitFor(() => expect(chronologyLine("ev_1").verdict).toContain("A: C"));

    const row = eventRowFor("ev_1");
    const sel = within(row).getByRole("combobox") as HTMLSelectElement;
    fireEvent.change(sel, { target: { value: "3" } }); // q_act_band 2 -> 3, flips the rule
    fireEvent.click(eventSaveBtn(row));

    await waitFor(() => {
      expect(chronologyLine("ev_1").verdict).toContain("A: NC");
    });
    // The summary survives the refresh too — not blown away by the identity
    // change in `state` a successful save always triggers.
    expect(screen.getByText(/matched: /)).toBeInTheDocument();
  });

  it("NOT_EVALUABLE renders as NE on both sides, distinct from a genuinely absent '—' (Important 1)", async () => {
    const activeNE = stateWithEvents({
      rule_events: [
        {
          event_id: "ev_ne", rule_id: "r_concordant",
          anchor: { type: "encounter", date: "2025-06-01", origin: "note", ref: "note_40" },
          evaluable: false, evaluable_reason: "chart gap", answers: [], verdict: undefined, source: "rule_engine",
        },
        {
          event_id: "ev_agent_only", rule_id: "r_concordant",
          anchor: { type: "encounter", date: "2025-07-01", origin: "note", ref: "note_41" },
          evaluable: true, answers: [], verdict: "CONCORDANT", source: "rule_engine",
        },
      ],
      rule_rollups: [],
    });
    const compareNE = {
      rule_events: [
        {
          event_id: "ev_ne", rule_id: "r_concordant",
          anchor: { type: "encounter", date: "2025-06-01", origin: "note", ref: "note_40" },
          evaluable: false, evaluable_reason: "chart gap (human)", answers: [], verdict: undefined, source: "reviewer",
        },
      ],
    };
    mockAuthFetch.mockImplementation((url: string) => {
      if (url.includes("/api/tasks/") && url.includes("/adherence")) return okJson(FRAMEWORK);
      if (url.includes("/api/sessions/")) return okJson(SESSIONS_LIST);
      if (url.includes("/api/reviews/") && url.includes("session_id=sess-2")) return okJson(compareNE);
      if (url.includes("/api/reviews/")) return okJson(activeNE);
      if (url.includes("/api/runs")) return okJson([]);
      return okJson(null);
    });
    renderPane();
    await waitLoaded();
    await selectCompareSession("sess-2");

    await waitFor(() => {
      expect(chronologyLine("ev_ne").verdict).toBe("A: NE · H: NE");
    });
    expect(chronologyLine("ev_agent_only").verdict).toBe("A: C · H: —");
  });

  it("shows a work-list mismatch warning when the two sessions' rule_events_provenance hashes differ (Important 4)", async () => {
    const activeWithProv = stateWithEvents({
      rule_events_provenance: {
        seeded_by: "runner", ts: "2025-01-01T00:00:00Z",
        guideline_sha: "abcdef1234567890", anchor_lists: {}, worklist_hash: "hash-A",
      },
    });
    const compareWithProv = {
      ...COMPARE_STATE,
      rule_events_provenance: {
        seeded_by: "blind-seed-route", ts: "2025-02-01T00:00:00Z",
        guideline_sha: "1234567890abcdef", anchor_lists: {}, worklist_hash: "hash-B",
      },
    };
    mockAuthFetch.mockImplementation((url: string) => {
      if (url.includes("/api/tasks/") && url.includes("/adherence")) return okJson(FRAMEWORK);
      if (url.includes("/api/sessions/")) return okJson(SESSIONS_LIST);
      if (url.includes("/api/reviews/") && url.includes("session_id=sess-2")) return okJson(compareWithProv);
      if (url.includes("/api/reviews/")) return okJson(activeWithProv);
      if (url.includes("/api/runs")) return okJson([]);
      return okJson(null);
    });
    renderPane();
    await waitLoaded();
    await selectCompareSession("sess-2");

    await waitFor(() => {
      expect(screen.getByText("⚠ different work-lists (guideline abcdef1 vs 1234567)")).toBeInTheDocument();
    });
  });

  it("the human-only strip's id count stays in lockstep with the summary's human-only count (Important 3), even with a compare-side window event", async () => {
    const compareWithWindow = {
      ...COMPARE_STATE,
      rule_events: [
        ...COMPARE_STATE.rule_events,
        {
          event_id: "ev_window_human_only",
          rule_id: "r_unadjudicated",
          anchor: { type: "window", origin: "omop" },
          verdict: "NON_CONCORDANT",
          source: "reviewer",
        },
      ],
    };
    mockAuthFetch.mockImplementation((url: string) => {
      if (url.includes("/api/tasks/") && url.includes("/adherence")) return okJson(FRAMEWORK);
      if (url.includes("/api/sessions/")) return okJson(SESSIONS_LIST);
      if (url.includes("/api/reviews/") && url.includes("session_id=sess-2")) return okJson(compareWithWindow);
      if (url.includes("/api/reviews/")) return okJson(ACTIVE_STATE_REVIEWER_EDITED);
      if (url.includes("/api/runs")) return okJson([]);
      return okJson(null);
    });
    renderPane();
    await waitLoaded();
    await selectCompareSession("sess-2");

    // Summary still says human only: 1 — the window event never counts,
    // exactly as before adding it (Important 2's anchored-only fix).
    await waitFor(() => {
      expect(
        screen.getByText("matched: 1 · agent only: 1 · human only: 1 · +1 window rules"),
      ).toBeInTheDocument();
    });
    // The strip (a SEPARATE element from the summary, text starting
    // "human only:") names exactly one id — the anchored one — not two.
    const strip = screen.getByText(/^human only:/);
    expect(strip.textContent).toBe("human only: ev_human_only");
  });

  it("a stale agent shadow (event_ids that no longer intersect canonical) triggers a coverage warning, not a silent blank A column (Important 4)", async () => {
    // Simulates a rubric bump: agent_1's shadow event_ids belong to an
    // OLDER work-list, sharing nothing with the CURRENT canonical rule_events.
    const staleShadowState = stateWithEvents({
      agent_rule_events: {
        agent_1: [
          {
            event_id: "old_ev_1", rule_id: "r_concordant",
            anchor: { type: "encounter", date: "2024-01-01", origin: "note", ref: "old_note" },
            evaluable: true, verdict: "CONCORDANT", source: "agent",
          },
        ],
      },
    });
    mockAuthFetch.mockImplementation((url: string) => {
      if (url.includes("/api/tasks/") && url.includes("/adherence")) return okJson(FRAMEWORK);
      if (url.includes("/api/sessions/")) return okJson(SESSIONS_LIST);
      if (url.includes("/api/reviews/") && url.includes("session_id=sess-2")) return okJson(COMPARE_STATE);
      if (url.includes("/api/reviews/")) return okJson(staleShadowState);
      if (url.includes("/api/runs")) return okJson([]);
      return okJson(null);
    });
    renderPane();
    await waitLoaded();
    await selectCompareSession("sess-2");

    // 0 of the 2 anchored events (ev_1, ev_2) intersect agent_1's shadow.
    await waitFor(() => {
      expect(screen.getByText("⚠ agent draft covers 0 of 2 events (stale shadow?)")).toBeInTheDocument();
    });
    // The header still correctly names the (stale) shadow in use — the
    // warning is IN ADDITION to that, not a replacement for it.
    expect(screen.getByText(/agent draft: agent_1/)).toBeInTheDocument();
    // Every "A:" chip reads absent — never a fabricated verdict.
    expect(chronologyLine("ev_1").verdict).toContain("A: —");
  });

  it("an empty array under one agent key is skipped in favor of a non-empty one (Important 4, filter-before-pick)", async () => {
    const multiAgentState = stateWithEvents({
      agent_rule_events: {
        agent_1: [], // empty — must NOT win purely by sorting first
        agent_2: [
          { ...RULE_EVENTS[0], verdict: "CONCORDANT", source: "agent" },
          RULE_EVENTS[1],
          RULE_EVENTS[2],
        ],
      },
    });
    mockAuthFetch.mockImplementation((url: string) => {
      if (url.includes("/api/tasks/") && url.includes("/adherence")) return okJson(FRAMEWORK);
      if (url.includes("/api/sessions/")) return okJson(SESSIONS_LIST);
      if (url.includes("/api/reviews/") && url.includes("session_id=sess-2")) return okJson(COMPARE_STATE);
      if (url.includes("/api/reviews/")) return okJson(multiAgentState);
      if (url.includes("/api/runs")) return okJson([]);
      return okJson(null);
    });
    renderPane();
    await waitLoaded();
    await selectCompareSession("sess-2");

    // agent_2 wins (agent_1's empty array is skipped), not agent_1.
    await waitFor(() => {
      expect(screen.getByText(/agent draft: agent_2/)).toBeInTheDocument();
    });
    // Full coverage from agent_2's shadow — no stale-shadow warning.
    expect(screen.queryByText(/stale shadow/)).not.toBeInTheDocument();
    // ev_1's chip correctly reflects agent_2's CONCORDANT draft.
    expect(chronologyLine("ev_1").verdict).toContain("A: C");
  });

  it("blind mode never renders the compare picker", async () => {
    // A blind-safe (non-contaminated) fixture — reviewer-sourced rule_events,
    // no imported_from_run, no agent shadow maps — so this exercises the
    // REAL blind main-render path, not the contamination-refusal early
    // return (which trivially has no picker either way).
    const blindSafeState = {
      patient_id: "p1", task_id: "asthma-adherence", version: 1, task_kind: "adherence",
      question_answers: [], rule_verdicts: [], validated_questions: [], validated_rules: [],
      rule_events: RULE_EVENTS.map((e) => ({ ...e, source: "reviewer" as const })),
      rule_rollups: RULE_ROLLUPS, validated_events: [],
    };
    mockAuthFetch.mockImplementation((url: string) => {
      if (url.includes("/api/tasks/") && url.includes("/adherence")) return okJson(FRAMEWORK);
      if (url.includes("/api/sessions/")) return okJson(SESSIONS_LIST);
      if (url.includes("/api/reviews/")) return okJson(blindSafeState);
      if (url.includes("/api/runs")) return okJson([]);
      return okJson(null);
    });
    renderPane({ blind: true });

    await waitFor(() => expect(screen.getByText(/BLIND MODE/)).toBeInTheDocument());
    // Sanity: this really is the normal (non-refusal) blind render path.
    expect(screen.getByRole("button", { name: /^Events/ })).toBeInTheDocument();
    expect(screen.queryByLabelText(/compare with session/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/matched:/)).not.toBeInTheDocument();
  });

  it("a failed compare fetch shows a non-fatal message near the picker and leaves the main pane rendered", async () => {
    mockAuthFetch.mockImplementation((url: string) => {
      if (url.includes("/api/tasks/") && url.includes("/adherence")) return okJson(FRAMEWORK);
      if (url.includes("/api/sessions/")) return okJson(SESSIONS_LIST);
      if (url.includes("/api/reviews/") && url.includes("session_id=sess-2")) {
        return errJson(500, { message: "compare session blew up" });
      }
      if (url.includes("/api/reviews/")) return okJson(stateWithEvents());
      if (url.includes("/api/runs")) return okJson([]);
      return okJson(null);
    });
    renderPane();
    await waitLoaded();

    await selectCompareSession("sess-2");

    await waitFor(() => {
      expect(screen.getByText(/compare session load failed: 500/)).toBeInTheDocument();
    });
    // Non-fatal: the main pane (framework, timeline, rules) stays rendered —
    // the compare fetch's failure doesn't blow it away.
    expect(screen.getByText("Question framework")).toBeInTheDocument();
    expect(screen.getByText(/Rules judged once for the period/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Events/ })).toBeInTheDocument();
    // Compare mode never activated — no chips, timeline stayed in review mode.
    expect(chronologyLine("ev_1").verdict ?? "").not.toContain("A:");
  });
});

// Keep `act` imported-but-explicitly-referenced to avoid unused-import lint in
// strict TS configs (it is used implicitly by RTL but we reference it here).
void act;

describe("framework-question evidence (period-level)", () => {
  // The framework's rows used to render citations ONLY for per-AGENT shadow
  // drafts, so on a single-agent run the period-level questions showed no
  // evidence and nothing to click, while the event rows did. Both surfaces now
  // share one component.
  const withEvidence = (over: Record<string, unknown> = {}) => baseState({
    question_answers: [
      {
        question_id: "q_eligible", tier: 0, answer: true, source: "agent",
        evidence: [{ source: "note", note_id: "note_7", quote: "asthma, moderate persistent", start: 12, end: 39 }],
        reasoning: "problem list",
      },
      { question_id: "q_severity", tier: 0, answer: "moderate", source: "agent" },
    ],
    ...over,
  });

  it("a period-level question's citation opens the note at its offsets", async () => {
    setupMocks({ state: () => withEvidence() });
    renderPane();
    await waitLoaded();

    // Tiers start expanded (useState(new Set([0,1,2]))) — no click needed.
    const cite = screen.getByRole("button", { name: /note_7.*asthma, moderate persistent/s });
    fireEvent.click(cite);
    await waitFor(() => {
      expect(noteViewerProps.current?.noteFocus).toMatchObject({
        filename: "note_7", highlight: { start: 12, end: 39 },
      });
    });
  });

  it("says so when a period-level answer cited nothing", async () => {
    // Same reasoning as the event rows: an unevidenced answer is what a reviewer
    // needs to notice, and silence reads as "not looked at yet".
    setupMocks({ state: () => withEvidence() });
    renderPane();
    await waitLoaded();
    // q_severity has no evidence; q_eligible has one.
    expect(screen.getByText(/Evidence \(1\)/)).toBeInTheDocument();
    expect(screen.getByText(/— none cited/)).toBeInTheDocument();
  });

  it("shows no period-level citation in blind mode", async () => {
    // answersByQid is reviewer-only there, so an agent-sourced answer — and its
    // citation, which steers as much as the answer does — is absent entirely.
    setupMocks({ state: () => withEvidence() });
    renderPane({ blind: true });
    // A blind session handed a state carrying AGENT answers is contaminated, and
    // the pane refuses it rather than rendering — so waitLoaded() would hang.
    // Either way the citation must not reach the annotator.
    await waitFor(() => expect(screen.getByText(/BLIND MODE/)).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: /note_7/ })).toBeNull();
  });
});

describe("per-event evidence", () => {
  const withEvidence = () => stateWithEvents({
    rule_events: RULE_EVENTS.map((e) => (e.event_id === "ev_1" ? {
      ...e,
      answers: [
        {
          question_id: "q_act_band", tier: 1, answer: 2, source: "agent",
          evidence: [{ source: "note", note_id: "note_12", quote: "ACT 18", start: 40, end: 46 }],
          reasoning: "charted at this visit",
        },
      ],
    } : e)),
  });

  it("shows the quote the answer was determined from, and opens the note at its offsets", async () => {
    setupMocks({ state: withEvidence });
    renderPane();
    await waitLoaded();

    const row = eventRowFor("ev_1");
    const cite = within(row).getByRole("button", { name: /note_12.*ACT 18/s });
    expect(cite).toBeInTheDocument();
    fireEvent.click(cite);
    // The source pane receives the note AND the cited span, so the reviewer
    // lands on the text rather than the top of the file.
    await waitFor(() => {
      expect(noteViewerProps.current?.noteFocus).toMatchObject({
        filename: "note_12", highlight: { start: 40, end: 46 },
      });
    });
  });

  it("calls out an answer committed with NO evidence instead of leaving it blank", async () => {
    // An unevidenced answer is exactly what a reviewer needs to notice; silence
    // reads like there was nothing to show.
    setupMocks({ state: () => stateWithEvents({
      rule_events: RULE_EVENTS.map((e) => (e.event_id === "ev_1" ? {
        ...e,
        answers: [{ question_id: "q_act_band", tier: 1, answer: 2, source: "agent" }],
      } : e)),
    }) });
    renderPane();
    await waitLoaded();

    expect(within(eventRowFor("ev_1")).getByText("no evidence")).toBeInTheDocument();
  });

  it("shows NO agent evidence in blind mode — the cited line steers as much as the answer", async () => {
    setupMocks({ state: withEvidence });
    renderPane({ blind: true });
    // waitLoaded() keys on the framework heading, which the blind render does
    // not show; the blind banner is this path's ready signal.
    await waitFor(() => expect(screen.getByText(/BLIND MODE/)).toBeInTheDocument());

    // Asserted page-wide rather than through the event row: the blind path
    // auto-seeds its own events, so the row set is not the fixture's. What
    // matters is that the agent's cited line appears NOWHERE.
    expect(screen.queryByText(/ACT 18/)).toBeNull();
    expect(screen.queryByText("no evidence")).toBeNull();
  });
});
