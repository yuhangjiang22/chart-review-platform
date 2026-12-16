/**
 * Agent batch-run primitive — manifest/status types + read helpers +
 * filesystem layout. The actual driver (`startBatchRun`) lives below.
 *
 * Spec: docs/superpowers/specs/2026-05-01-agent-batch-run-design.md
 *
 * Layout:
 *   runs/<run_id>/
 *     manifest.json            # immutable run-level provenance
 *     status.json              # mutable; updated atomically as patients complete
 *     per_patient/<pid>/
 *       agent_draft.json       # review_state.json shape; lock_task_sha = manifest.guideline_sha
 *       audit.jsonl            # tool_use + assistant message events
 *       error.txt              # only if state == "error"
 *
 * `run_id` is an ISO timestamp with `:` and `.` replaced by `-`. An optional
 * `label` is recorded in manifest.json but does NOT appear in the path.
 */

import fs from "fs";
import path from "path";
import { PLATFORM_ROOT } from "@chart-review/patients";
import type { AgentSpec } from "@chart-review/agent-specs";
import { defaultProviderName, type ProviderName } from "@chart-review/agent-provider";

export type RunState =
  | "running"
  | "complete"
  | "complete_with_errors"
  | "aborted_cost_cap"
  | "failed";

export type PerPatientState = "pending" | "running" | "complete" | "error";

export interface ConfidenceSummary {
  low: number;
  medium: number;
  high: number;
  unknown: number;
}

export interface PerPatientStatus {
  state: PerPatientState;
  started_at?: string;
  completed_at?: string;
  duration_ms?: number;
  cost_usd?: number;
  field_count?: number;
  /** Counts of agent-emitted confidence values across this patient's
   *  field_assessments. Populated on completion. */
  confidence_summary?: ConfidenceSummary;
  error?: string;
  /** The draft was PROMOTED but is not complete: rules whose own question the
   *  agent never committed, so the engine could not judge them.
   *
   *  `state` stays "complete" — the draft is real work and a reviewer can use
   *  it — but a half-finished round must not read as a clean one. Measured
   *  case: a model wrote 8 of 14 period answers, called set_review_status, and
   *  reported "Completed chart review"; the platform named the 6 unjudged rules
   *  in the transcript and the run still said complete with zero errors. From
   *  the outside that is indistinguishable from a full round.
   *
   *  Model-independent: the gap predates any model change and is only exposed
   *  by whichever model happens to stop early. */
  incomplete_rules?: string[];
}

export interface RunManifest {
  run_id: string;
  label?: string;
  task_id: string;
  guideline_sha: string;
  started_at: string;
  started_by: string;
  patient_ids: string[];
  max_concurrency: number;
  max_turns_per_patient: number;
  model: string;
  cost_cap_usd: number;
  /** Discriminator for kinds of runs. CohortRunManifest narrows this to
   *  "cohort_batch_run". Future kinds (pilot, validation-only, etc.) widen
   *  this further. */
  kind: "agent_batch_run" | "cohort_batch_run";
  /** When set, this run belongs to a cohort (deployment-stage validation).
   *  The value is the cohort_id from cohorts/<cohort_id>/manifest.json. */
  cohort_id?: string;
  /** Agent role configurations for this run. When absent, a single default
   *  agent is implied for backwards compatibility. */
  agent_specs?: AgentSpec[];
  /**
   * Criterion-focused mode — when set, each agent invocation answers ONLY
   * these field_ids. The pilot orchestrator merges the partial draft with
   * the prior iteration's draft for carried criteria.
   *
   * Absent for whole-guideline runs (default behavior).
   */
  target_field_ids?: string[];
  /** The review session this run belongs to (when started from a session). Drives
   *  the session-scoped rubric fork the agent reads. Absent for cohort/lock-test
   *  runs with no session. */
  session_id?: string;
  /** The session rubric version active when this run executed (e.g. "s2") —
   *  provenance pinning which rubric the iter ran against. */
  rubric_version?: string;
  /** Agent provider used for this run. Per-run override of the
   *  AGENT_PROVIDER env var. Absent on manifests written before
   *  v0.7.1 — readers should fall back to the env-var default. */
  provider?: ProviderName;
  /** When true, this run labels each note individually (per-note phenotype
   *  mode). Copied from the session manifest at run-start. */
  per_note?: boolean;
}

export interface RunStatus {
  run_id: string;
  state: RunState;
  started_at: string;
  updated_at: string;
  completed_at: string | null;
  total_cost_usd: number;
  n_patients: number;
  n_complete: number;
  n_error: number;
  n_running: number;
  per_patient: Record<string, PerPatientStatus>;
  /** pid of the process driving this run. Absent on runs written before
   *  owner-liveness landed; see reconcileOrphanedRunsOnStartup. */
  owner_pid?: number;
  /** Written on a timer while the run is live (NOT on state transitions —
   *  a single patient takes minutes, so transitions are too sparse to prove
   *  liveness). Absent on legacy runs. */
  heartbeat_at?: string;
  /** Why the startup reconciler declared this run dead. The per-patient
   *  entries carry their own message, but a run whose patients were already
   *  terminal gets none, and the startup log scrolls away — so a run dir
   *  that outlives the session should still explain itself. */
  reaped_reason?: string;
}

/** Heartbeat cadence while a run is live. */
const HEARTBEAT_MS = 30_000;
/** A heartbeat older than this is not trusted even if the pid is alive —
 *  guards against the recorded pid having been recycled by an unrelated
 *  process. Generous: over-reaping destroys live work, under-reaping only
 *  leaves a stale RUNNING badge. */
const HEARTBEAT_STALE_MS = 10 * 60_000;

/** Is the process that owns this run still running? */
function ownerAlive(pid: number | undefined): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0); // signal 0 = existence check, delivers nothing
    return true;
  } catch (e) {
    // EPERM means the pid exists but belongs to another user — still alive.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface RunListing {
  run_id: string;
  task_id: string;
  label?: string;
  state: RunState;
  started_at: string;
  n_patients: number;
  n_complete: number;
  n_error: number;
  /** Agent provider used for this run. Absent on manifests written
   *  before per-run provider support; readers should display "default"
   *  or fall back to the env-var default in that case. */
  provider?: ProviderName;
}

// ── manifest normalizer ───────────────────────────────────────────────────────

/** Backwards-compatibility normalizer: injects an implicit single-agent
 *  default when reading manifests written before `agent_specs` was added. */
export function normalizeManifest(m: RunManifest): RunManifest {
  if (!m.agent_specs || m.agent_specs.length === 0) {
    return { ...m, agent_specs: [{ id: "agent_1", role_preset: "default", role_version: "v1" }] };
  }
  return m;
}

// ── filesystem layout ────────────────────────────────────────────────────────

export function runsRoot(): string {
  return process.env.CHART_REVIEW_RUNS_ROOT ?? path.join(PLATFORM_ROOT, "var", "runs");
}

export function runDir(runId: string): string {
  return path.join(runsRoot(), runId);
}

export function manifestPath(runId: string): string {
  return path.join(runDir(runId), "manifest.json");
}

export function statusPath(runId: string): string {
  return path.join(runDir(runId), "status.json");
}

export function perPatientDir(runId: string, patientId: string): string {
  return path.join(runDir(runId), "per_patient", patientId);
}

export function draftPath(runId: string, patientId: string): string {
  return path.join(perPatientDir(runId, patientId), "agent_draft.json");
}

export function auditPath(runId: string, patientId: string): string {
  return path.join(perPatientDir(runId, patientId), "audit.jsonl");
}

/** Path for multi-agent draft. agentId is e.g., "agent_1". */
export function agentDraftPath(runId: string, patientId: string, agentId: string): string {
  return path.join(perPatientDir(runId, patientId), "agents", `${agentId}.json`);
}

/** Path for per-agent transcript (AgentEvent JSONL). Captures every
 *  tool_use / tool_result / text / result event emitted by the
 *  provider — provider-agnostic, so we can verify what the agent
 *  actually read / called even when the SDK hooks don't fire (e.g.
 *  the codex provider). Sits next to the agent draft. */
export function agentTranscriptPath(runId: string, patientId: string, agentId: string): string {
  return path.join(perPatientDir(runId, patientId), "agents", `${agentId}_transcript.jsonl`);
}

/** Returns true if the patient has at least one agent draft from this run. */
export function hasAnyAgentDraft(runId: string, patientId: string): boolean {
  const dir = path.join(perPatientDir(runId, patientId), "agents");
  if (!fs.existsSync(dir)) return false;
  return fs.readdirSync(dir).some((f) => f.endsWith(".json") && !f.endsWith(".error.json"));
}

// ── read helpers ─────────────────────────────────────────────────────────────

export function getRunManifest(runId: string): RunManifest | null {
  const p = manifestPath(runId);
  if (!fs.existsSync(p)) return null;
  try {
    return normalizeManifest(JSON.parse(fs.readFileSync(p, "utf8")) as RunManifest);
  } catch {
    return null;
  }
}

export function getRunStatus(runId: string): RunStatus | null {
  const p = statusPath(runId);
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, "utf8")) as RunStatus;
  } catch {
    return null;
  }
}

export function listRuns(filter?: { task_id?: string }): RunListing[] {
  const root = runsRoot();
  if (!fs.existsSync(root)) return [];
  const out: RunListing[] = [];
  for (const name of fs.readdirSync(root)) {
    if (name.startsWith("_") || name.startsWith(".")) continue;
    const m = getRunManifest(name);
    const s = getRunStatus(name);
    if (!m || !s) continue;
    if (filter?.task_id && m.task_id !== filter.task_id) continue;
    out.push({
      run_id: m.run_id,
      task_id: m.task_id,
      label: m.label,
      state: s.state,
      started_at: m.started_at,
      n_patients: s.n_patients,
      n_complete: s.n_complete,
      n_error: s.n_error,
      ...(m.provider ? { provider: m.provider } : {}),
    });
  }
  return out.sort((a, b) => b.started_at.localeCompare(a.started_at));
}

export function readDraft(runId: string, patientId: string): unknown | null {
  const p = draftPath(runId, patientId);
  if (fs.existsSync(p)) {
    try {
      return JSON.parse(fs.readFileSync(p, "utf8"));
    } catch {
      return null;
    }
  }
  // Multi-agent runs don't write `agent_draft.json` (there's no canonical
  // single answer when two agents disagree). Fall back to the
  // lowest-numbered agent's draft so the existing review-import flow
  // (POST /api/runs/:runId/patients/:patientId/import) still has
  // something to materialize into review_state.
  const agentsDir = path.join(perPatientDir(runId, patientId), "agents");
  if (!fs.existsSync(agentsDir)) return null;
  const agentFiles = fs
    .readdirSync(agentsDir)
    .filter((f) => f.endsWith(".json") && !f.endsWith(".error.json"))
    .sort();
  if (agentFiles.length === 0) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(agentsDir, agentFiles[0]), "utf8"));
  } catch {
    return null;
  }
}

export function readAuditLines(runId: string, patientId: string): string[] {
  const p = auditPath(runId, patientId);
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, "utf8").split("\n").filter(Boolean);
}

// ── write helpers ────────────────────────────────────────────────────────────
// atomicWriteJson is imported above from ../../storage.js. Re-exported
// here so callers that import via the batch-run barrel keep working.
export { atomicWriteJson };

export function deleteRun(runId: string): boolean {
  const dir = runDir(runId);
  if (!fs.existsSync(dir)) return false;
  // Refuse to delete a run that is still running.
  const s = getRunStatus(runId);
  if (s && s.state === "running") {
    throw new Error(`run ${runId} is still running; abort it before deleting`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
  return true;
}

/**
 * One-shot reconcile at server startup. `driveRun` is an IN-PROCESS,
 * fire-and-forget loop — it cannot survive a server restart and runs are never
 * resumed. So any run still marked `running` at boot is, by definition,
 * orphaned: its driver died with the previous process and will never finalize
 * `status.json`. Left alone, the UI shows a phantom "RUNNING" badge forever
 * (the bug a server restart mid-run produces).
 *
 * For each orphaned run we recompute a terminal state from its per-patient
 * statuses (mirroring `driveRun`'s finalize): any patient still `pending` /
 * `running` becomes `error` (the agent never finished); already-terminal
 * patients are preserved so a run that completed most of its cohort before the
 * crash keeps those drafts. The run is then `complete` (all done),
 * `complete_with_errors` (some done), or `failed` (none done).
 *
 * Returns the run_ids it reconciled, for the boot log + tests. Run this BEFORE
 * `reconcilePilotStatesOnStartup` so a now-terminal run cascades: the pilot
 * reconciler advances the owning iter out of "running" too.
 */
export function reconcileOrphanedRunsOnStartup(now: Date = new Date()): string[] {
  const root = runsRoot();
  if (!fs.existsSync(root)) return [];
  const iso = now.toISOString();
  const reconciled: string[] = [];
  for (const name of fs.readdirSync(root)) {
    if (name.startsWith("_") || name.startsWith(".")) continue;
    const status = getRunStatus(name);
    if (!status || status.state !== "running") continue;

    // A "running" run at boot is NOT necessarily a phantom: standalone
    // drivers (scripts/*-realtest/run.ts) own their own process and keep
    // running across server restarts. Reaping one kills live work — it cost
    // five LCN/asthma runs before this check existed. Only reap when the
    // owning process is demonstrably gone.
    if (status.owner_pid !== undefined) {
      const beat = status.heartbeat_at ? Date.parse(status.heartbeat_at) : NaN;
      const fresh = Number.isFinite(beat) && now.getTime() - beat < HEARTBEAT_STALE_MS;
      if (ownerAlive(status.owner_pid) && fresh) continue; // live run — hands off
    }

    const perPatient: Record<string, PerPatientStatus> = {};
    for (const [pid, pp] of Object.entries(status.per_patient)) {
      perPatient[pid] =
        pp.state === "pending" || pp.state === "running"
          ? {
              ...pp,
              state: "error",
              completed_at: pp.completed_at ?? iso,
              error:
                pp.error ??
                "run orphaned — server restarted while this patient was in progress",
            }
          : pp;
    }
    const nComplete = Object.values(perPatient).filter((p) => p.state === "complete").length;
    const nError = Object.values(perPatient).filter((p) => p.state === "error").length;
    const finalState: RunState =
      nComplete === 0 && nError > 0 ? "failed" : nError > 0 ? "complete_with_errors" : "complete";

    const why =
      status.owner_pid === undefined
        ? "reconciled at startup: run predates owner tracking, so liveness could not be checked"
        : !ownerAlive(status.owner_pid)
          ? `reconciled at startup: owner pid ${status.owner_pid} is gone` +
            (status.heartbeat_at ? `, last heartbeat ${status.heartbeat_at}` : "")
          : `reconciled at startup: owner pid ${status.owner_pid} is alive but its last heartbeat ` +
            `(${status.heartbeat_at ?? "none"}) is stale beyond ${HEARTBEAT_STALE_MS / 60_000} min — ` +
            "treated as a recycled pid";

    atomicWriteJson(statusPath(name), {
      ...status,
      state: finalState,
      updated_at: iso,
      completed_at: status.completed_at ?? iso,
      n_running: 0,
      n_complete: nComplete,
      n_error: nError,
      per_patient: perPatient,
      reaped_reason: why,
    } satisfies RunStatus);
    reconciled.push(name);
  }
  return reconciled;
}

// ── id generation ────────────────────────────────────────────────────────────

export function generateRunId(now = new Date()): string {
  return now.toISOString().replace(/[:.]/g, "-");
}

// ── driver ───────────────────────────────────────────────────────────────────
//
// `startBatchRun` is fire-and-forget: it writes the manifest+initial status
// synchronously, kicks off an async loop that schedules per-patient query()
// invocations under a semaphore, and returns the run_id immediately.
//
// The async loop redirects review_state.json + audit-log writes into a
// per-run scratch tree via `withReviewsRoot`, then promotes the agent's
// final review_state.json to `runs/<run_id>/per_patient/<pid>/agent_draft
// .json`. Errors per patient are isolated; the run keeps going.

import { withReviewsRoot, type ReviewState } from "@chart-review/domain-review";
import { runAgent, type AgentEvent } from "@chart-review/agent-provider";
import { modelFor } from "@chart-review/model-config";
import { atomicWriteJson } from "@chart-review/storage";
import { buildMcpServersConfig } from "@chart-review/mcp-server-anthropic";
import { toolProfileFor, mcpAllowlist } from "@chart-review/task-tools";
import { buildAuditHooks } from "@chart-review/audit-trail";
import { loadCompiledTask, type CompiledTask } from "@chart-review/tasks";
import type { QuestionAnswer, RuleVerdict, RuleEvent, RuleRollup } from "@chart-review/platform-types";
import { computeTaskSha } from "@chart-review/lock";
import { guidelineDir, phenotypeSkillDir, resolveRubricRoot, baselineRubricRoot } from "@chart-review/rubric";
import { getActiveVersion, snapshotVersion, draftDiffersFromActive } from "@chart-review/rubric-versions";
import {
  patientDir, listNotes, isPhiPatient, patientPersonId, readAnchors,
  patientDaysObservedBeforeIndex,
} from "@chart-review/patients";
import { resolveRolePrompt, validateAgentSpec } from "@chart-review/agent-specs";
import { extractSpansDirect } from "@chart-review/pipeline-extract-ner";
import { extractFieldsDirect } from "@chart-review/pipeline-extract-phenotype-direct";
import { extractLabelsForNote, parseVaccineTables, type VaccineCatalog } from "@chart-review/pipeline-extract-pernote";
import { writePerNoteAssessments } from "@chart-review/domain-review";
import { pathFor } from "@chart-review/storage";
// server/lib is the deployment's app code; packages reach into it via a
// relative path (same pattern as pipeline-validate's v1-judge). This is the
// SECRET-BEARING endpoint resolver — it reads python/models.json + env to
// return the LLM connection details the direct-LLM NER extractor needs. It is
// never wired into an Express route (unlike the presence-only `listModels`).
import { resolveModelEndpoint, listModels } from "../../../server/lib/model-registry.js";

/** Load the per-note labeling prompt body from the task's skill bundle
 *  (references/pernote_prompt.md). Falls back to a minimal instruction when the
 *  task ships no per-note prompt file. */
function loadPerNotePrompt(taskId: string): string {
  const fp = path.join(guidelineDir(taskId), "references", "pernote_prompt.md");
  try { return fs.readFileSync(fp, "utf8"); }
  catch { return "You label one clinical note at a time. Answer each field only from THIS note, using only the allowed values."; }
}

/** Load the CDC + amyloid/tau reference tables from the task's skill bundle and
 *  parse them into a vaccine-category lookup. Returns undefined when the task
 *  ships no CDC table (non-vaccine tasks), so per-note extraction stays
 *  table-driven only where the tables exist. */
function loadVaccineCatalog(taskId: string): VaccineCatalog | undefined {
  const dir = path.join(guidelineDir(taskId), "references");
  try {
    const cdc = fs.readFileSync(path.join(dir, "CDC_Vaccine_Reference_Table.md"), "utf8");
    let amyloid = "";
    try { amyloid = fs.readFileSync(path.join(dir, "Active_Amyloid_Tau_Immunization_Reference_Table.md"), "utf8"); }
    catch { /* amyloid table optional */ }
    return parseVaccineTables(cdc, amyloid);
  } catch {
    return undefined; // no CDC table → leave the model's category untouched
  }
}

/** Fold one AgentEvent into the running tally for an agent run. Counts
 *  set_field_assessment writes from the EVENT STREAM (not the SDK PostToolUse
 *  hook) — the deepagents subprocess provider emits events on stdout and never
 *  fires the JS hooks, so hook-based counting marked every successful deepagents
 *  agent as "no writes". The event stream fires for every provider. */
export function applyAgentEventToTally(
  tally: { agentError: string | null; writeCount: number },
  event: AgentEvent,
): { agentError: string | null; writeCount: number } {
  if (event.type === "error") {
    return { ...tally, agentError: event.error ?? "agent error" };
  }
  // Primary write tools per task kind: phenotype commits via
  // set_field_assessment; adherence via set_question_answer (patient-level)
  // and/or set_event_answer (per-event, event-anchored rules). Each run is
  // one task kind, so counting all three is safe (the others never fire).
  if (
    event.type === "tool_use" &&
    (event.tool_name === "set_field_assessment" ||
      event.tool_name === "set_question_answer" ||
      event.tool_name === "set_event_answer")
  ) {
    return { ...tally, writeCount: tally.writeCount + 1 };
  }
  return tally;
}

/** Decide whether an agent run succeeded. An agent that emitted an error event,
 *  or that made zero set_field_assessment writes THIS run, did not produce a
 *  draft — promoting the seeded/carried-forward scratch would be a stale-answer
 *  bug (see the session-isolated-review-state spec). */
export function classifyAgentOutcome(
  o: { agentError: string | null; writeCount: number },
): { status: "ok" } | { status: "error"; error: string } {
  if (o.agentError) return { status: "error", error: o.agentError };
  if (o.writeCount === 0) {
    return { status: "error", error: "agent made no set_field_assessment writes this run" };
  }
  return { status: "ok" };
}

/** Per-patient status from its agents' outcomes:
 *  all agents failed → "failed"; some failed → "complete_with_errors"; all ok → "complete". */
export function rollupPatientStatus(
  outcomes: Array<{ status: "ok" | "error" }>,
): "complete" | "complete_with_errors" | "failed" {
  const ok = outcomes.filter((o) => o.status === "ok").length;
  if (ok === 0) return "failed";
  if (ok < outcomes.length) return "complete_with_errors";
  return "complete";
}

// ── NER helpers (run-loop NER branch) ─────────────────────────────────────────

/** The empty NER draft synthesized when a NER agent legitimately finds ZERO
 *  entities across all notes. mcp-core-ner only writes review_state.json once a
 *  span is persisted, so an honest empty result leaves no scratch file. The
 *  shape mirrors what persistState writes for an empty state (span_labels: []).
 *  An empty result is VALID — we promote this rather than force-failing. */
export function emptyNerDraft(patientId: string, taskId: string): {
  schema_version: string;
  patient_id: string;
  task_id: string;
  task_kind: "ner";
  review_status: "draft";
  version: number;
  updated_at: string;
  updated_by: "agent";
  span_labels: [];
} {
  return {
    schema_version: "1",
    patient_id: patientId,
    task_id: taskId,
    task_kind: "ner",
    review_status: "draft",
    version: 0,
    updated_at: new Date().toISOString(),
    updated_by: "agent",
    span_labels: [],
  };
}

/**
 * Resolve the concepts.json path for an NER task. Inlined here because concur
 * lacks v2's `mcp-server-ner-anthropic.resolveOntologyPath` (the NER MCP server
 * stack is deferred in concur's MVP). Walks candidates in order, returning the
 * first that exists on disk:
 *   1. `task.ontology_pin` of the form `<id>@<version>` → the pinned snapshot
 *      under `var/ontologies/<id>/<version>/concepts.json` (locked / immutable).
 *   2. `<guidelineDir(task_id)>/references/ontology/concepts.json` — vendored in
 *      the skill bundle (self-contained pre-lock; where N3 places the bso-ad
 *      ontology).
 * Falls back to the skill-dir path when none exist, deferring the ENOENT to the
 * read site (loadOntology) so the error is clear and synchronous resolution stays
 * predictable.
 */
export function resolveNerOntologyPath(task: CompiledTask): string {
  const candidates: string[] = [];
  const pin = (task as { ontology_pin?: string }).ontology_pin;
  if (pin && pin.includes("@")) {
    const [id, version] = pin.split("@");
    candidates.push(pathFor.ontologySnapshot(id!, version!));
  }
  const skillDirPath = path.join(
    guidelineDir(task.task_id),
    "references",
    "ontology",
    "concepts.json",
  );
  candidates.push(skillDirPath);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return skillDirPath;
}

// #47 — env-driven defaults so a deployment can lock in a cost ceiling
// without code changes. Falls back to sensible bounds for the bench.
const envInt = (k: string, fallback: number) => {
  const raw = process.env[k];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
const DEFAULT_MAX_CONCURRENCY = envInt("CHART_REVIEW_MAX_CONCURRENCY", 3);

// Per-task tool surface now lives in @chart-review/task-tools (toolProfileFor +
// mcpAllowlist): the CHART_REVIEW_MCP_TOOLS allowlist each run pins is computed
// from the task's profile. See the adherence + phenotype paths below.
// Empirically: 30 turns is too tight for the chart-review skill on a typical
// The agent reads the guideline + all notes + all criterion YAMLs (8-15 turns)
// before it ever calls set_field_assessment. Reasoning models (e.g. Qwen3) burn
// extra turns thinking, and on long charts 60 turns (recursion_limit 130) hit
// the ceiling and failed without committing — so the default is 90
// (recursion_limit = 90*2+10 = 190). Override with CHART_REVIEW_MAX_TURNS_PER_PATIENT.
const DEFAULT_MAX_TURNS_PER_PATIENT = envInt("CHART_REVIEW_MAX_TURNS_PER_PATIENT", 90);
const DEFAULT_COST_CAP_USD = envInt("CHART_REVIEW_COST_CAP_USD", 50);

/** #47 — per-task cumulative cost across all completed runs. The UI
 *  surfaces this as a "spent so far" pill in PilotsPanel / Studio so
 *  methodologists notice budget drift without scraping run-by-run. */
export function cohortSpend(taskId: string): {
  task_id: string;
  total_cost_usd: number;
  n_runs: number;
  defaults: {
    cost_cap_usd: number;
    max_turns_per_patient: number;
    max_concurrency: number;
  };
} {
  const dir = runsRoot();
  let total = 0;
  let n = 0;
  if (fs.existsSync(dir)) {
    for (const rid of fs.readdirSync(dir)) {
      if (rid.startsWith(".")) continue;
      const m = path.join(dir, rid, "manifest.json");
      const s = path.join(dir, rid, "status.json");
      if (!fs.existsSync(m) || !fs.existsSync(s)) continue;
      try {
        const mj = JSON.parse(fs.readFileSync(m, "utf8")) as { task_id?: string };
        if (mj.task_id !== taskId) continue;
        const sj = JSON.parse(fs.readFileSync(s, "utf8")) as { total_cost_usd?: number };
        total += sj.total_cost_usd ?? 0;
        n += 1;
      } catch {
        /* skip */
      }
    }
  }
  return {
    task_id: taskId,
    total_cost_usd: total,
    n_runs: n,
    defaults: {
      cost_cap_usd: DEFAULT_COST_CAP_USD,
      max_turns_per_patient: DEFAULT_MAX_TURNS_PER_PATIENT,
      max_concurrency: DEFAULT_MAX_CONCURRENCY,
    },
  };
}

export interface StartBatchRunOptions {
  task_id: string;
  patient_ids: string[];
  started_by: string;
  label?: string;
  max_concurrency?: number;
  max_turns_per_patient?: number;
  cost_cap_usd?: number;
  /** N-agent configuration. Default: implicit single-agent default. */
  agent_specs?: AgentSpec[];
  /**
   * Criterion-focused mode — when set, the agent is instructed to answer
   * ONLY these field_ids and stop. Other fields are carried forward from
   * a prior iteration's draft by the pilot orchestrator (draft merging).
   *
   * When absent (undefined), the agent runs in whole-guideline mode
   * (default behavior, unchanged from MVP).
   */
  target_field_ids?: string[];
  /** When set, the run manifest records this cohort linkage so the run
   *  can be retrieved by cohort. No change to the run filesystem layout. */
  cohort_id?: string;
  /** The review session this run belongs to. When set, the run reads (and pins)
   *  this session's rubric fork; when omitted, the baseline. */
  session_id?: string;
  /** Per-run agent provider override. When omitted, falls back to the
   *  AGENT_PROVIDER env var resolved at server start. */
  provider?: ProviderName;
  /** Per-note phenotype mode (read from the session manifest by the caller). */
  per_note?: boolean;
  /** Optional callback invoked after each status mutation. The driver
   *  calls this with the latest status; the route layer can broadcast
   *  on WS. */
  onStatus?: (status: RunStatus) => void;
}

export interface StartBatchRunResult {
  run_id: string;
  manifest: RunManifest;
}

/** Minimal semaphore: acquire to enter the critical section, call
 *  release() exactly once to free a slot. */
function makeSemaphore(limit: number) {
  let inFlight = 0;
  const waiters: Array<() => void> = [];
  return {
    acquire(): Promise<() => void> {
      return new Promise((resolve) => {
        const enter = () => {
          inFlight++;
          let released = false;
          const release = () => {
            if (released) return;
            released = true;
            inFlight--;
            const next = waiters.shift();
            if (next) next();
          };
          resolve(release);
        };
        if (inFlight < limit) enter();
        else waiters.push(enter);
      });
    },
  };
}

/** The rubric root a run reads from = the session's fork (or the baseline for a
 *  session-less run). Exposed for callers/tests that need to know which rubric a
 *  given (task, session) run resolves to. */
export function rubricRootForRun(taskId: string, sessionId?: string): string {
  return resolveRubricRoot(taskId, sessionId);
}

/** The status a run is born with — including the OWNER LIVENESS fields the
 *  startup reconciler uses to tell a live run from a phantom
 *  (`reconcileOrphanedRunsOnStartup`).
 *
 *  Extracted from `startBatchRun` so the wiring can be tested. The reconciler had
 *  four tests that hand-construct status.json, and none asserting that anything
 *  ever WRITES owner_pid — the same shape that produced the bug those tests were
 *  added for: the original reconciler had five green tests asserting its BEHAVIOUR
 *  and none asserting the PREMISE it rested on ("a run still marked running at
 *  boot is orphaned by definition", true only while every run was hosted in the
 *  server process, and false the moment scripts/*-realtest ran batches in their
 *  own). Drop owner_pid here and the reconciler's own tests stay green while every
 *  standalone run silently becomes reapable again.
 *
 *  MUST remain the ONLY place a run's initial status is built. If a caller
 *  reintroduces its own literal alongside this, the test proves this function sets
 *  owner_pid while that caller writes a status without it — a green suite over the
 *  original bug. */
export function initialRunStatus(
  runId: string,
  startedAt: string,
  patientIds: string[],
): RunStatus {
  return {
    run_id: runId,
    state: "running",
    started_at: startedAt,
    updated_at: startedAt,
    completed_at: null,
    total_cost_usd: 0,
    n_patients: patientIds.length,
    n_complete: 0,
    n_error: 0,
    n_running: 0,
    per_patient: Object.fromEntries(
      patientIds.map((pid) => [pid, { state: "pending" } as PerPatientStatus]),
    ),
    // Liveness, for the reconciler. process.pid is the process that will DRIVE
    // this run: the dev server for an API-launched batch, the standalone
    // scripts/*-realtest process for a driver-launched one. Both need it.
    owner_pid: process.pid,
    heartbeat_at: startedAt,
  };
}

/** A patient_id becomes a DIRECTORY NAME under var/runs/<run>/per_patient/, and
 *  that path does not go through `patientDir`, whose resolve-and-compare guard
 *  would have caught this. So the shape is checked here, at the entry.
 *
 *  A single path-safe component: letters, digits, underscore, hyphen. No
 *  whitespace (the bug this exists for), no separators, no dots — so `..` cannot
 *  appear. All 284 ids in the corpus today are [a-z0-9_]+, so the allowlist costs
 *  nothing and leaves room for a site that uses hyphens or capitals. */
const PATIENT_ID_SHAPE = /^[A-Za-z0-9_-]+$/;

export function startBatchRun(opts: StartBatchRunOptions): StartBatchRunResult {
  if (!opts.patient_ids || opts.patient_ids.length === 0) {
    throw new Error("patient_ids must be non-empty");
  }
  // Only non-emptiness was checked here, and a run died with ENAMETOOLONG after
  // THIRTY ids arrived as one whitespace-joined string (a caller quoting its
  // whole argument list) and the platform tried to mkdir a directory named after
  // all of them. The message names that cause, because it is by far the likeliest
  // and the raw ENAMETOOLONG points at the filesystem rather than the caller.
  for (const pid of opts.patient_ids) {
    if (typeof pid !== "string" || !PATIENT_ID_SHAPE.test(pid)) {
      const hint = typeof pid === "string" && /\s/.test(pid)
        ? " — it contains whitespace; did you pass a quoted list as ONE argument?"
        : "";
      throw new Error(
        `invalid patient_id ${JSON.stringify(String(pid).slice(0, 80))}${hint}`,
      );
    }
  }
  const task = loadCompiledTask(opts.task_id);
  if (!task) {
    throw new Error(`task ${opts.task_id} not found`);
  }

  // Validate and default agent_specs — N=1 default when caller omits it.
  const specs: AgentSpec[] = opts.agent_specs && opts.agent_specs.length > 0
    ? opts.agent_specs
    : [{ id: "agent_1", role_preset: "default", role_version: "v1" }];
  validateAgentSpec(specs);

  const guidelinePath = guidelineDir(opts.task_id);
  const guidelineSha = computeTaskSha(guidelinePath);

  // Resolve "server default" to the concrete provider name so the manifest
  // is self-describing forever. Without this, a null `provider` is ambiguous
  // after the operator restarts the server with a different AGENT_PROVIDER.
  const resolvedProvider: ProviderName = opts.provider ?? defaultProviderName();

  const runId = generateRunId();
  // The session rubric version this run executes against (provenance pin). For a
  // session run this resolves the fork's active version; baseline otherwise.
  const rubricRoot = resolveRubricRoot(opts.task_id, opts.session_id);
  // Snapshot-if-dirty: a run must cite a real version SHA, so if the working
  // draft has uncommitted edits, checkpoint it first (session fork → "s",
  // baseline → "v"). Content-SHA dedup means a clean draft reuses the active
  // version with no churn.
  if (draftDiffersFromActive(rubricRoot)) {
    const prefix = rubricRoot === baselineRubricRoot(opts.task_id) ? "v" : "s";
    snapshotVersion(rubricRoot, {
      prefix,
      source: `run:${runId}`,
      by: opts.started_by ?? "system",
      now: new Date().toISOString(),
    });
  }
  const rubricVersion = getActiveVersion(rubricRoot) ?? undefined;
  const manifest: RunManifest = {
    run_id: runId,
    label: opts.label,
    task_id: opts.task_id,
    guideline_sha: guidelineSha,
    started_at: new Date().toISOString(),
    started_by: opts.started_by,
    patient_ids: opts.patient_ids,
    max_concurrency: opts.max_concurrency ?? DEFAULT_MAX_CONCURRENCY,
    max_turns_per_patient: opts.max_turns_per_patient ?? DEFAULT_MAX_TURNS_PER_PATIENT,
    model: modelFor("default") ?? "(unset)",
    cost_cap_usd: opts.cost_cap_usd ?? DEFAULT_COST_CAP_USD,
    kind: "agent_batch_run",
    agent_specs: specs,
    provider: resolvedProvider,
    ...(opts.target_field_ids && opts.target_field_ids.length > 0
      ? { target_field_ids: opts.target_field_ids }
      : {}),
    ...(opts.cohort_id ? { cohort_id: opts.cohort_id } : {}),
    ...(opts.session_id ? { session_id: opts.session_id } : {}),
    ...(rubricVersion ? { rubric_version: rubricVersion } : {}),
    ...(opts.per_note ? { per_note: true } : {}),
  };

  fs.mkdirSync(runDir(runId), { recursive: true });
  atomicWriteJson(manifestPath(runId), manifest);

  const status = initialRunStatus(runId, manifest.started_at, opts.patient_ids);
  atomicWriteJson(statusPath(runId), status);
  opts.onStatus?.(status);

  // Fire-and-forget async loop. Errors land in status.json as a "failed" run.
  driveRun(manifest, status, opts).catch((err) => {
    const failed: RunStatus = {
      ...status,
      state: "failed",
      updated_at: new Date().toISOString(),
      completed_at: new Date().toISOString(),
    };
    atomicWriteJson(statusPath(runId), failed);
    opts.onStatus?.(failed);
    console.error(`run ${runId} failed:`, err);
  });

  return { run_id: runId, manifest };
}

async function driveRun(
  manifest: RunManifest,
  status: RunStatus,
  opts: StartBatchRunOptions,
): Promise<void> {
  const { run_id: runId, task_id: taskId } = manifest;
  const sem = makeSemaphore(manifest.max_concurrency);
  let aborted = false;

  // Atomic mutator. The manifest is immutable; only `status` mutates.
  const mutate = (fn: (s: RunStatus) => void) => {
    fn(status);
    status.updated_at = new Date().toISOString();
    status.heartbeat_at = status.updated_at;
    atomicWriteJson(statusPath(runId), status);
    opts.onStatus?.(status);
  };

  // Liveness heartbeat. State transitions are minutes apart (one patient can
  // take 25 min), so they cannot carry liveness on their own — a startup
  // reconciler needs a signal that ticks while the run is merely working.
  // unref'd so it never holds the process open.
  const heartbeat: ReturnType<typeof setInterval> = setInterval(() => {
    // Self-terminating: if driveRun exits abnormally the explicit
    // clearInterval below is skipped, so the beat must stop itself once the
    // run is no longer running (an unref'd stray beat would otherwise keep
    // refreshing liveness for a finished run).
    if (status.state !== "running") {
      clearInterval(heartbeat);
      return;
    }
    try {
      status.heartbeat_at = new Date().toISOString();
      atomicWriteJson(statusPath(runId), status);
    } catch { /* best-effort — a missed beat only risks a stale badge */ }
  }, HEARTBEAT_MS);
  heartbeat.unref?.();

  await Promise.all(
    manifest.patient_ids.map(async (pid) => {
      const release = await sem.acquire();
      if (aborted) {
        release();
        return;
      }
      try {
        mutate((s) => {
          s.per_patient[pid] = {
            state: "running",
            started_at: new Date().toISOString(),
          };
          s.n_running = (s.n_running ?? 0) + 1;
        });

        const t0 = Date.now();
        const out = await runOnePatient(manifest, pid);
        const ms = Date.now() - t0;

        mutate((s) => {
          // patient_status drives per-patient state and error counters:
          //   "failed"               → all agents errored; state="error", only n_error++
          //   "complete_with_errors" → some agents errored; state="complete", n_complete++ and n_error++
          //   "complete"             → all agents ok; state="complete", only n_complete++
          const perState: PerPatientState =
            out.patient_status === "failed" ? "error" : "complete";
          s.per_patient[pid] = {
            state: perState,
            started_at: s.per_patient[pid]?.started_at,
            completed_at: new Date().toISOString(),
            duration_ms: ms,
            cost_usd: out.cost_usd,
            field_count: out.field_count,
            confidence_summary: out.confidence_summary,
            ...(out.patient_status === "failed"
              ? { error: "all agents failed to produce a draft" }
              : {}),
            ...(out.incomplete_rules?.length
              ? { incomplete_rules: out.incomplete_rules }
              : {}),
          };
          s.n_running = Math.max(0, s.n_running - 1);
          if (out.patient_status !== "failed") s.n_complete += 1;
          if (out.patient_status !== "complete") s.n_error += 1;
          // A PROMOTED BUT INCOMPLETE DRAFT COUNTS AGAINST THE RUN.
          //
          // The patient stays "complete" — the draft is real work a reviewer can
          // use, and failing it would discard answers the faithfulness gate
          // already verified. But the RUN must not report clean: n_error is what
          // decides `complete` vs `complete_with_errors` below, and a round where
          // the agent stopped early is not a clean round. Without this, a model
          // that writes 8 of 14 answers and declares itself done is
          // indistinguishable from one that finished.
          else if (out.incomplete_rules?.length) s.n_error += 1;
          s.total_cost_usd = +(s.total_cost_usd + (out.cost_usd ?? 0)).toFixed(6);
        });

        if (status.total_cost_usd >= manifest.cost_cap_usd) {
          aborted = true;
        }
      } catch (e) {
        const message = (e as Error).message ?? String(e);
        try {
          fs.mkdirSync(perPatientDir(runId, pid), { recursive: true });
          fs.writeFileSync(path.join(perPatientDir(runId, pid), "error.txt"), message);
        } catch { /* best-effort */ }
        mutate((s) => {
          s.per_patient[pid] = {
            state: "error",
            started_at: s.per_patient[pid]?.started_at,
            completed_at: new Date().toISOString(),
            error: message,
          };
          s.n_running = Math.max(0, s.n_running - 1);
          s.n_error += 1;
        });
      } finally {
        release();
      }
    }),
  );

  clearInterval(heartbeat);

  // Finalize
  // If every patient failed (n_complete === 0 and n_error > 0), the run is
  // "failed". If some patients failed or had partial errors, "complete_with_errors".
  // Otherwise "complete".
  const finalState: RunState = aborted
    ? "aborted_cost_cap"
    : status.n_complete === 0 && status.n_error > 0
      ? "failed"
      : status.n_error > 0
        ? "complete_with_errors"
        : "complete";
  mutate((s) => {
    s.state = finalState;
    s.completed_at = new Date().toISOString();
  });
  void taskId; // currently unused but reserved for future per-task index
}

/** One agent's result for one patient. `status:"error"` means the agent
 *  errored or made no writes (B1) — no draft was promoted. */
interface OneAgentOutput {
  status: "ok" | "error";
  cost_usd?: number;
  field_count?: number;
  confidence_summary?: ConfidenceSummary;
  error?: string;
  /** Rules this agent left unjudged because their question was never committed.
   *  Not an error — the draft is promoted — but see PerPatientStatus. */
  incomplete_rules?: string[];
}

/** A patient's rolled-up result across all its agents (B2). `patient_status`
 *  drives the driver's PerPatientState + the run's final RunState. */
interface OnePatientOutput {
  patient_status: "complete" | "complete_with_errors" | "failed";
  cost_usd?: number;
  field_count?: number;
  confidence_summary?: ConfidenceSummary;
  incomplete_rules?: string[];
}

async function runOnePatient(
  manifest: RunManifest,
  patientId: string,
): Promise<OnePatientOutput> {
  const specs = manifest.agent_specs ?? [{ id: "agent_1", role_preset: "default", role_version: "v1" }];
  let totalCost = 0;
  let totalFieldCount = 0;
  let mergedConfidence: ConfidenceSummary | undefined;
  // Union across agents: if ANY agent left a rule unjudged, the patient's draft
  // is incomplete for that rule, whichever agent was supposed to cover it.
  const incompleteRules = new Set<string>();
  const agentOutcomes: Array<{ status: "ok" | "error" }> = [];
  for (const spec of specs) {
    const out = await runOneAgent(manifest, patientId, spec);
    agentOutcomes.push({ status: out.status });
    for (const r of out.incomplete_rules ?? []) incompleteRules.add(r);
    totalCost += out.cost_usd ?? 0;
    totalFieldCount += out.field_count ?? 0;
    // Combine confidence summaries by summing buckets across agents.
    if (out.confidence_summary) {
      mergedConfidence = mergedConfidence ?? { low: 0, medium: 0, high: 0, unknown: 0 };
      mergedConfidence.low += out.confidence_summary.low;
      mergedConfidence.medium += out.confidence_summary.medium;
      mergedConfidence.high += out.confidence_summary.high;
      mergedConfidence.unknown += out.confidence_summary.unknown;
    }
  }
  maybeWriteLegacyDraft(manifest, patientId);
  const patient_status = rollupPatientStatus(agentOutcomes);
  return {
    patient_status, cost_usd: totalCost, field_count: totalFieldCount,
    confidence_summary: mergedConfidence,
    ...(incompleteRules.size > 0 ? { incomplete_rules: [...incompleteRules].sort() } : {}),
  };
}

/**
 * Compliance-aware model selection. PHI patients (meta.phi=true) MUST run on the
 * HIPAA-eligible model (modelFor("phi") — e.g. the Azure gpt-4o deployment), never
 * the default backend (here vLLM = OpenRouter, an external relay). Fail loudly if
 * a patient is PHI but no PHI model is configured: refuse to send PHI out rather
 * than silently fall back to the default.
 */
export function resolveAgentModel(
  isPhi: boolean,
  phiModel: string | undefined,
  specModel: string | undefined,
): string | undefined {
  if (!isPhi) return specModel;
  if (!phiModel) {
    throw new Error(
      "patient is PHI (meta.phi=true) but no PHI model is configured — set " +
        "CHART_REVIEW_PHI_MODEL to a HIPAA-eligible model key (e.g. gpt-4o) so PHI " +
        "is never sent to the default backend",
    );
  }
  return phiModel;
}

async function runOneAgent(
  manifest: RunManifest,
  patientId: string,
  spec: AgentSpec,
): Promise<OneAgentOutput> {
  const { run_id: runId, task_id: taskId } = manifest;
  const task = loadCompiledTask(taskId);
  if (!task) throw new Error(`task ${taskId} not found at runtime`);

  // Rules left unjudged because their own question was never committed. Computed
  // deep in the adherence branch below; held at function scope so it can reach
  // this agent's result, where it becomes the run's honest status. Before this
  // it existed only as a transcript line, so a half-finished round reported
  // exactly like a complete one.
  let incompleteRules: string[] = [];

  // PHI patients run on the HIPAA-eligible model, never the default backend.
  // Throws (patient errors loudly) if PHI but CHART_REVIEW_PHI_MODEL is unset.
  const effectiveModel = resolveAgentModel(isPhiPatient(patientId), modelFor("phi"), spec.model);

  // The rubric root the agent's MCP criteria reads must resolve to: this session's
  // fork (or the baseline for legacy/session-less runs). Threaded into the
  // subprocess via CHART_REVIEW_RUBRIC_ROOT (buildMcpServersConfig) so read_criteria
  // hits the session rubric, not the baseline.
  const rubricRoot = resolveRubricRoot(taskId, manifest.session_id);

  const isNerTask = task.task_kind === "ner";
  const isAdherenceTask = task.task_kind === "adherence";
  const isPerNote = !!manifest.per_note && task.task_kind === "phenotype";
  // Opt-in server-driven per-field extraction: meta.yaml declares
  // `extract_mode: direct`. The deepagents agent loop never runs for these
  // tasks — see the dispatch block further down and
  // pipeline-extract-phenotype-direct for the rationale (ACTS Nov-2026
  // pilots showed ~33% drafting rate under the agent loop with Qwen3-32B).
  const isPhenotypeDirect =
    task.task_kind === "phenotype" && task.extract_mode === "direct" && !isPerNote;

  const ppDir = perPatientDir(runId, patientId);
  fs.mkdirSync(path.join(ppDir, "agents"), { recursive: true });

  const scratchRoot = path.join(runDir(runId), `_scratch_state_${spec.id}`);
  const sessionId = `batch-${patientId}-${spec.id}-${Date.now()}`;

  const rolePrompt = resolveRolePrompt(spec);
  const skillDir = phenotypeSkillDir(taskId);
  const usingSkillFormat = fs.existsSync(skillDir);
  const guidelinePathLine = usingSkillFormat
    ? `Active guideline: ${taskId} (skill: ${path.relative(PLATFORM_ROOT, skillDir)})`
    : `Active guideline: ${taskId} (legacy path: ${path.relative(PLATFORM_ROOT, guidelineDir(taskId))})`;

  const targetFieldIds = manifest.target_field_ids;
  const targetFieldsLine =
    targetFieldIds && targetFieldIds.length > 0
      ? [
          "",
          `--- Criterion-focused mode ---`,
          `This run targets ONLY the following criteria (changed since the prior iteration):`,
          targetFieldIds.map((fid) => `  - ${fid}`).join("\n"),
          `Emit set_field_assessment ONLY for those fields and stop. Other fields are`,
          `carried forward from the prior iteration's draft — do NOT re-assess them.`,
          `--- End criterion-focused mode ---`,
        ].join("\n")
      : "";

  const phenotypePrompt = [
    `You are running in batch mode. Activate the \`chart-review\` skill.`,
    `If a skill named \`chart-review-${taskId}-phenotype\` exists, activate it as well — it provides the rubric scope.`,
    "",
    `Active patient: ${patientId}`,
    guidelinePathLine,
    "",
    `--- Role framing ---`,
    rolePrompt,
    `--- End role framing ---`,
    targetFieldsLine,
    "",
    "TOOL DISCIPLINE",
    "- BATCH reads first. To read all notes in one round-trip: `read_notes(filenames)`.",
    "  To read all rubric criteria in one round-trip: `read_criteria(field_ids)`.",
    "  Single-item variants (`read_note`, `read_criterion`) are for targeted",
    "  follow-up — not for the initial chart-walking step.",
    "- For ANY chart content (clinical notes): use the chart_review_state",
    "  MCP tools — `list_notes`, `read_notes` / `read_note`. Do NOT",
    "  `cat`/`sed`/`ls`/`rg` the filesystem to read patient files.",
    "- For EHR STRUCTURED DATA (OMOP tables — diagnoses, procedures, labs,",
    "  meds, observations): `list_structured_data` (no args) to see which",
    "  tables exist, then `read_structured_data({table})` for the relevant",
    "  ones. An empty list means this patient has no structured data — use",
    "  notes only; never `cat` the omop files.",
    "- For criterion definitions: use `list_criteria` + `read_criteria(field_ids)`.",
    "  Do NOT `cat criteria/*.md` or `for f in …; do cat $f; done` via shell.",
    "- Shell file-reads echo entire file bytes into every subsequent turn's",
    "  conversation history, blowing up token cost.",
    "- For writes: `set_field_assessment` (one per leaf criterion), `find_quote_offsets`",
    "  BEFORE citing any note quote (faithfulness gate), then `set_summary` and",
    "  `set_review_status` when done.",
    "- Use shell ONLY for operations no MCP tool exposes.",
    "",
    "First call `list_structured_data` (no args); if it returns non-empty",
    "tables, `read_structured_data({table})` the ones relevant to the criteria",
    "(e.g. conditions/observations for the diagnosis, conditions for distant",
    "metastasis or local recurrence). Then read the patient's notes via",
    "`list_notes` + `read_note`. Notes are the PRIMARY source; structured rows",
    "corroborate them or fill gaps. Then commit one",
    "assessment per",
    targetFieldIds && targetFieldIds.length > 0
      ? `targeted criterion via set_field_assessment (and select_evidence as needed).`
      : `leaf criterion via set_field_assessment (and select_evidence as needed).`,
    "Use find_quote_offsets BEFORE citing any note quote so faithfulness validation",
    "passes.",
    "",
    "EVIDENCE DISCIPLINE — cite the SMALLEST span that supports the answer:",
    "- Quote only the sentence or phrase that justifies the answer (≈1–2",
    "  sentences, well under 300 characters). Do NOT cite the whole note — a",
    "  citation spanning the entire document is not acceptable evidence.",
    "- ALWAYS cite at least one span, including for a 'no_info' answer: quote the",
    "  short section you checked where this information WOULD appear if present",
    "  (e.g. the Assessment/Plan, Diagnosis, or relevant History line). This",
    "  shows where you looked. Do NOT leave the evidence list empty, and do NOT",
    "  paste the full note to 'prove' absence.",
    "- When a STRUCTURED-DATA row supports the answer, cite it as evidence with",
    "  source:\"omop\", the `table` name, and the row's `row_id` (structured",
    "  evidence needs no note quote — the faithfulness gate only checks notes).",
    "",
    "After all leaf criteria are answered, you are done — emit a brief",
    "summary line and stop.",
  ].join("\n");

  const userPrompt = phenotypePrompt;

  let cost: number | undefined;
  let agentError: string | null = null;
  let writeCount = 0;
  // NER runs as a direct per-note LLM loop, not an agent loop, so it never
  // emits the `set_field_assessment` events `applyAgentEventToTally` counts.
  // A legitimately empty NER result (zero entities in every note) has
  // writeCount === 0 with no error — which `classifyAgentOutcome` would wrongly
  // fail. `nerCompleted` records that the per-note loop ran to the end without a
  // thrown/returned error, so we can treat an honest empty result as `ok`.
  let nerCompleted = false;
  // Adherence writes its own draft inline (question_answers + rule_verdicts)
  // rather than promoting the scratch review_state, so the post-loop promote
  // block must skip it. `adherenceDraftWritten` records that the inline draft
  // was produced on a successful outcome.
  let adherenceDraftWritten = false;
  const auditHooks = buildAuditHooks({ patientId, taskId, sessionId });

  await withReviewsRoot(scratchRoot, async () => {
    if (isPhenotypeDirect) {
      // Direct-LLM phenotype extraction. Server drives the 26-field loop
      // (one scoped LLM call per field with criterion body + pre-retrieved
      // keyword-set hits); writes go through mcp-core's setFieldAssessment,
      // same gates as the agent path. The deepagents loop never runs for
      // these tasks. See pipeline-extract-phenotype-direct for details.
      const endpoint = resolveModelEndpoint(effectiveModel ?? "");
      if (!endpoint) {
        agentError = `phenotype-direct: model '${effectiveModel ?? "(unset)"}' has no python/models.json entry`;
        return;
      }
      const transcriptFp = agentTranscriptPath(runId, patientId, spec.id);
      let r: Awaited<ReturnType<typeof extractFieldsDirect>>;
      try {
        r = await extractFieldsDirect({
          patientId,
          task,
          sessionId,
          baseUrl: endpoint.baseUrl,
          apiKey: endpoint.apiKey,
          model: endpoint.model,
          mode: endpoint.mode,
          transcriptPath: transcriptFp,
        });
      } catch (e) {
        agentError = `phenotype-direct extractor threw: ${(e as Error).message ?? String(e)}`;
        return;
      }
      writeCount += r.fields_written;
      if (r.estimated_cost_usd > 0) cost = (cost ?? 0) + r.estimated_cost_usd;
      if (r.error) {
        agentError = r.error;
      } else if (r.fields_written === 0 && r.fields_errored > 0) {
        // Every field failed — classify as error so salvage-on-error kicks
        // in (though with 0 writes there's nothing to salvage).
        agentError =
          `phenotype-direct wrote 0 fields; first per-field reason: ${r.errors[0]?.reason ?? "unknown"}`;
      }
      return;
    }
    if (isNerTask) {
      // NER: direct LLM call per note, no agent loop, no MCP tool calls.
      // One round-trip per note (identify spans) plus a per-span normalize
      // call, instead of the ~50-tool-call agent loop. The endpoint is
      // resolved from the model registry (spec.model is a python/models.json
      // KEY); vllm entries map to OpenRouter, azure entries to the Responses
      // API. extractSpansDirect writes spans to the scratch reviewsRoot via
      // the mcp-core-ner disk-write helpers (same path the agent flow uses).
      const endpoint = resolveModelEndpoint(effectiveModel ?? "");
      if (!endpoint) {
        // Fail loudly — never guess an endpoint for an unknown model key.
        agentError = `NER: model '${effectiveModel ?? "(unset)"}' has no python/models.json entry`;
        return;
      }
      const ontologyPath = resolveNerOntologyPath(task);
      const notes = listNotes(patientId);
      const transcriptFp = agentTranscriptPath(runId, patientId, spec.id);
      // Best-effort transcript header so the existing log poll doesn't see an
      // empty file.
      try {
        fs.mkdirSync(path.dirname(transcriptFp), { recursive: true });
        fs.appendFileSync(transcriptFp, JSON.stringify({
          ts: new Date().toISOString(), type: "text",
          text: `direct-llm-ner: ${notes.length} note(s) for ${patientId}`,
        }) + "\n");
      } catch { /* ignore */ }

      for (const n of notes) {
        const noteId = n.filename.replace(/\.txt$/, "");
        let r: Awaited<ReturnType<typeof extractSpansDirect>>;
        try {
          r = await extractSpansDirect({
            patientId,
            task,
            noteId,
            ontologyPath,
            reviewsRoot: scratchRoot,
            sessionId,
            baseUrl: endpoint.baseUrl,
            apiKey: endpoint.apiKey,
            model: endpoint.model,
            mode: endpoint.mode,
            rolePreset: spec.role_preset,
          });
        } catch (e) {
          // A thrown error from the direct-LLM extractor is a loud-fail.
          agentError = (e as Error).message ?? String(e);
          break;
        }
        // Fold the structured result into the same tally the phenotype path
        // uses: spans_written counts as writes; r.error is a loud-fail.
        if (r.error) {
          agentError = r.error || "NER extractor error";
          break;
        }
        writeCount += r.spans_written ?? 0;
        try {
          fs.appendFileSync(transcriptFp, JSON.stringify({
            ts: new Date().toISOString(), type: "text",
            text: `note ${noteId}: ${r.spans_written} spans written, ${r.candidates_rejected} rejected`,
            usage: r.usage,
          }) + "\n");
        } catch { /* ignore */ }
        // Rough cost estimate from usage tokens (placeholder rates; the
        // manifest's cost_cap_usd just gates total spend).
        if (r.usage?.input_tokens) {
          const inT = r.usage.input_tokens ?? 0;
          const cachedT = r.usage.cached_input_tokens ?? 0;
          const outT = r.usage.output_tokens ?? 0;
          const est = ((inT - cachedT) * 2 + cachedT * 0.5 + outT * 10) / 1e6;
          cost = (cost ?? 0) + est;
        }
      }
      // Reaching here without an error means every note was processed (an
      // empty span list is a valid result).
      if (!agentError) nerCompleted = true;
      return;
    }

    if (isAdherenceTask) {
      // Adherence: agent loop via the stdio MCP server's adherence tools.
      // The agent commits one QuestionAnswer per question through
      // set_question_answer; after the loop the platform runs the
      // deterministic rule engine over the collected answers to produce
      // rule_verdicts (no LLM judge in concur's MVP). Mirrors the phenotype
      // agent-loop, NOT the NER direct-LLM path.
      //
      // The MCP config is the SAME stdio subprocess phenotype uses, but we
      // restrict the exposed tools to the adherence surface via the
      // CHART_REVIEW_MCP_TOOLS allowlist injected on the subprocess env. The
      // stdio server only registers the adherence write/read tools when the
      // task is task_kind:"adherence" AND the tool is in the allowlist.
      const adherenceTools = mcpAllowlist(toolProfileFor(task));
      const adherenceMcp = buildMcpServersConfig(
        patientId, task, sessionId, { onStateUpdate: () => {} },
        { reviewsRoot: scratchRoot, rubricRoot, provider: manifest.provider },
      ) as Record<string, { env?: Record<string, string> }>;
      // Inject the per-run tool allowlist into the subprocess env so only the
      // adherence tools are exposed (phenotype's set_field_assessment etc. stay
      // hidden). buildMcpServersConfig spreads process.env, so we override the
      // single key on the returned config rather than mutating process.env.
      for (const cfg of Object.values(adherenceMcp)) {
        cfg.env = { ...(cfg.env ?? {}), CHART_REVIEW_MCP_TOOLS: adherenceTools };
      }

      // Event work-list (spec 2026-08-24): expand rules × ETL anchors, seed
      // the stubs into the scratch review_state so set_event_answer can
      // upsert by event_id, and render the prompt block (empty for tasks
      // with no anchored rules — legacy prompt unchanged). `skill` and
      // `scratchStateFp` are reused by the post-agent engine pass below —
      // same lexical scope, no need to re-load/re-derive.
      const {
        loadAdherenceSkill, expandEventWorklist, toAnchorEntries, buildEventWorklistBlock,
        computeWorklistHash, missingAnchorLists,
      } = await import("@chart-review/pipeline-extract-adherence");
      const skill = loadAdherenceSkill(taskId);
      const rawAnchors = readAnchors(patientId);
      const anchorEntries = Object.fromEntries(
        Object.entries(rawAnchors).map(([k, v]) => [k, toAnchorEntries(v)]),
      );
      // REFUSE TO RUN WITHOUT THE ANCHOR LISTS THE RULES READ. Same shape as the
      // PHI-model check above: fail this patient loudly before any model time is
      // spent, rather than produce an artifact that is wrong in a way nothing
      // downstream can see.
      //
      // What happened without this, measured on a stripped copy of a real
      // patient: readAnchors returned {} in silence, every anchored rule expanded
      // to zero events and rolled up EXCLUDED, the per-event step dropped out of
      // the prompt while the instructions still pointed at it, and the run
      // reported complete — 14 answers, all high confidence, a third of the
      // rubric gone. The `incomplete_rules` check does not catch it, because it
      // counts questions never committed, not rules that had nothing to judge.
      // A site whose ETL did not write anchors would ship that as a clean run.
      //
      // Only ABSENT lists refuse. A list the ETL produced as [] is a fact about
      // the patient (no exacerbations, no obligation point) and its rules are
      // correctly EXCLUDED — see missingAnchorLists.
      const missingAnchors = missingAnchorLists(skill.rules, anchorEntries);
      if (missingAnchors.length > 0) {
        // Count RULES, not lists: four rules read these three lists.
        const affected = skill.rules.filter((r) => {
          const lists = Array.isArray(r.event_anchor) ? r.event_anchor : r.event_anchor ? [r.event_anchor] : [];
          return lists.some((l) => missingAnchors.includes(l));
        });
        throw new Error(
          `patient ${patientId} has no anchor list(s) ${missingAnchors.join(", ")} but ` +
            `task ${taskId} has rules anchored on them — ${affected.length} of ` +
            `${skill.rules.length} rules would silently roll up EXCLUDED. Run the ETL ` +
            "(derive_anchors.py writes anchors/<name>.json); check " +
            "rule_events_provenance.anchor_lists on any existing draft to see what the " +
            "seed actually received.",
        );
      }
      const eventWorklist = expandEventWorklist(skill.rules, anchorEntries);
      // Provenance stamp (spec 2026-08-24 Task 5 review, Important 2): an
      // ETL re-run or rubric bump between THIS agent seed and a later
      // blind-gold seed (server/adherence-routes.ts seed-events route)
      // would otherwise silently shift the denominator, and Task 7's
      // enumeration axis would misreport the shift as human-vs-agent
      // disagreement instead of a seed mismatch. Reuses manifest's own
      // guideline_sha (computed once at run-start) rather than re-hashing
      // the guideline bundle per patient/agent.
      const rule_events_provenance = {
        seeded_by: "runner" as const,
        ts: new Date().toISOString(),
        guideline_sha: manifest.guideline_sha,
        anchor_lists: Object.fromEntries(
          Object.entries(anchorEntries).map(([name, entries]) => [name, entries.length]),
        ),
        worklist_hash: computeWorklistHash(eventWorklist),
      };
      const scratchStateFp = path.join(scratchRoot, patientId, taskId, "review_state.json");
      {
        // Seed stubs into the scratch state BEFORE the agent subprocess
        // starts — the MCP subprocess reads/writes the same path via its
        // CHART_REVIEW_REVIEWS_ROOT override (buildMcpServersConfig's
        // reviewsRoot:scratchRoot above). Typed via `satisfies ReviewState`
        // so a shape drift from the domain-review type is compiler-visible.
        const freshSeed = {
          schema_version: "1",
          patient_id: patientId,
          task_id: taskId,
          task_kind: "adherence",
          review_status: "draft",
          version: 0,
          updated_at: new Date().toISOString(),
          updated_by: "system",
          field_assessments: [],
          rule_events: eventWorklist,
          rule_events_provenance,
        } satisfies ReviewState;
        if (!fs.existsSync(scratchStateFp)) {
          fs.mkdirSync(path.dirname(scratchStateFp), { recursive: true });
          atomicWriteJson(scratchStateFp, freshSeed);
        } else {
          // A corrupt/unparseable existing scratch file falls back to the
          // fresh seed rather than throwing — same recovery the rest of
          // this branch gives a missing file.
          let st: ReviewState;
          try {
            st = JSON.parse(fs.readFileSync(scratchStateFp, "utf8")) as ReviewState;
          } catch {
            st = freshSeed;
          }
          st.rule_events = eventWorklist;
          st.rule_events_provenance = rule_events_provenance;
          atomicWriteJson(scratchStateFp, st);
        }
      }
      const eventBlock = buildEventWorklistBlock(eventWorklist, skill.rules, listNotes(patientId));

      const adherenceUserPrompt = [
        `Adherence chart review for patient \`${patientId}\` on task \`${taskId}\`.`,
        "",
        `--- Role framing ---`,
        rolePrompt,
        `--- End role framing ---`,
        "",
        "FIRST ACTIONS — do these IMMEDIATELY before any reasoning. Do NOT call",
        "any generic discovery tool — the catalog you need is in your tool list.",
        "",
        "Step 1: call `list_questions` (no args) to see every question_id, its",
        "        tier / answer_schema / retrieval_hints. Each question's hint",
        "        tells you WHERE to look (OMOP structured table vs notes).",
        "Step 2: call `list_structured_data` (no args) ONCE to see which OMOP",
        "        tables this patient has and their row counts. Then call",
        "        `read_structured_data({table})` for EACH non-empty table the",
        "        questions reference — typically drugs, measurements, encounters,",
        "        observations, conditions, procedures. If a table is missing or",
        "        empty, fall back to the notes — do NOT fail.",
        "Step 3: call `list_notes` (no args) to see filenames, then read them",
        "        with `read_notes({filenames:[...]})` (one note per call) OR use",
        "        `search_notes({keyword})` to jump to a phrase (ACT, action plan,",
        "        fluticasone, spirometry, …) returning filename + offset + snippet.",
        "Step 4: For each question from step 1 that is NOT marked",
        "        `event_scoped`, call `set_question_answer({",
        "        question_id, answer, confidence, evidence, reasoning})` exactly",
        "        once. An `event_scoped` question describes ONE event, not the",
        "        period, so it has no single period answer — commit it per event",
        "        in Step 4b instead; set_question_answer rejects it here. Use structured data when the question's retrieval_hints",
        "        say 'STRUCTURED FIRST' — that's the source of truth; notes are",
        "        the fallback. The platform coerces `answer` to the question's",
        "        schema; pass `null` when the chart doesn't support an answer.",
        "        Every NOTE evidence quote is faithfulness-checked — quote the",
        "        text VERBATIM from the note (use read_note to confirm). A quote",
        "        not found in the note is rejected; do not invent quotes.",
        "        EVIDENCE SOURCE — when your answer is DETERMINED from a structured",
        "        OMOP row (drugs, encounters, measurements, conditions,",
        "        observations), cite THAT row: evidence:[{source:'omop', table,",
        "        row_id}] — do NOT cite a note for a structured-data answer. OMOP",
        "        evidence needs table+row_id and NO quote (only note quotes are",
        "        faithfulness-checked). Controller-prescribed, SABA-overuse,",
        "        exacerbation-count, ACT score, spirometry-date, and the",
        "        eligibility encounter count come from OMOP rows → cite",
        "        source:'omop'. Reserve note evidence for facts that truly live in",
        "        the note text (action plan, inhaler technique, comorbidity).",
        // Non-empty only when this task has anchored (per-event) rules — an
        // empty eventBlock contributes zero array elements (not a blank
        // string) so a legacy task's prompt stays byte-identical.
        ...(eventBlock ? [
          "Step 4b (only when an EVENT WORK-LIST section appears below): commit every",
          "        listed event via set_event_answer BEFORE calling set_review_status.",
          eventBlock,
        ] : []),
        // SILENCE IS NOT AN ANSWER. On a live run the agent committed 12 of 14
        // period questions and stopped with "all APPLICABLE adherence
        // questions/events were committed" — it had judged two of them
        // inapplicable and expressed that by not calling the tool. Both had a
        // `not_applicable` option it could have used, and in both cases its
        // applicability judgement was wrong anyway. An absent answer satisfies
        // neither verdict_if nor excluded_if, so one of those rules came out
        // NON_CONCORDANT: "the extractor skipped this" reported as "the
        // clinician failed to do it". The engine now catches this
        // (ENGINE_PERIOD_UNANSWERED_REASON) — this paragraph is the other half,
        // because a rule left unjudged is still a lost measurement.
        "EVERY question_id from `list_questions` needs a set_question_answer call.",
        "        There are exactly as many calls as there are questions. If you",
        "        judge a question inapplicable to this patient, SAY SO IN THE",
        "        ANSWER — commit its `not_applicable` option (or `null` with a",
        "        reason when the schema has none). Do NOT express it by skipping",
        "        the call: a question with no committed answer is indistinguishable",
        "        from one answered \"no\", so silence is read as a care gap the",
        "        chart never showed. Answering \"nothing documented\" is a finding;",
        "        answering nothing is a hole.",
        "Step 5: After every question has been answered, call",
        "        `set_review_status({status:'complete'})`. The platform runs the",
        "        rule engine afterwards — you DO NOT compute rule verdicts yourself.",
        "",
        "Active tools (use ONLY these — in the recommended call order):",
        "  - list_questions          (catalog of questions, call once)",
        "  - list_structured_data    (catalog of OMOP tables, call ONCE)",
        "  - read_structured_data    (read one table by name; per non-empty table)",
        "  - list_notes              (catalog of notes, call once)",
        "  - search_notes            (keyword search across notes)",
        "  - read_note / read_notes  (read a note's text)",
        "  - set_question_answer     (call N times, one per question_id)",
        ...(eventBlock ? [
          "  - set_event_answer        (one call per event in the EVENT WORK-LIST, if present)",
          "  - get_event_state         (events committed so far)",
        ] : []),
        "  - set_review_status       (call once at the very end)",
        "Read-only escape hatches:",
        "  - read_question(question_id)   (one question's full definition)",
        "  - get_adherence_state          (what you've already committed)",
        "  - list_criteria / read_criterion(field_id)  (reference docs a question's",
        "    retrieval_hints point at — e.g. the verbatim step-therapy ladders and",
        "    ICS dose tables. When a hint says to read one FIRST, do so before",
        "    answering that question; judge from the file, not trained memory.)",
        "",
        "Do NOT use any other tool. No shell commands, no file IO, no resource",
        "discovery. Emit a brief one-line summary at the end and stop.",
      ].join("\n");

      const extraAdherenceSystem =
        "You are running unattended in batch mode. There is no human in the "
        + "loop for this patient — commit every question answer through the MCP "
        + "tools and stop. Do not ask clarifying questions; pick the most "
        + "defensible answer with the evidence available.";

      const adhSdkHooks: Record<string, Array<{ hooks: any[] }>> = {
        PreToolUse: [{ hooks: [auditHooks.pre] }],
        PostToolUse: [{ hooks: [auditHooks.post] }],
      };

      try {
        for await (const event of runAgent({
          prompt: adherenceUserPrompt,
          cwd: patientDir(patientId),
          patientId,
          taskId,
          guidelinePath: guidelineDir(taskId),
          mcpServers: adherenceMcp as Record<string, unknown>,
          hooks: adhSdkHooks,
          maxTurns: manifest.max_turns_per_patient,
          permissionMode: "acceptEdits",
          model: effectiveModel,
          provider: manifest.provider,
          transcriptPath: agentTranscriptPath(runId, patientId, spec.id),
          extraSystemPrompt: extraAdherenceSystem,
        })) {
          if (event.type === "result" && typeof event.cost_usd === "number") {
            cost = (cost ?? 0) + event.cost_usd;
          }
          const t = applyAgentEventToTally({ agentError, writeCount }, event);
          agentError = t.agentError;
          writeCount = t.writeCount;
        }
      } catch (e) {
        // A THROWN error (transport crash, provider exception) is a loud-fail
        // for this agent rather than crashing the whole run.
        agentError = (e as Error).message ?? String(e);
      }

      // Gate before computing/writing the draft: an agent that errored or made
      // no set_question_answer writes did not produce a draft this run.
      if (classifyAgentOutcome({ agentError, writeCount }).status === "error") {
        return;
      }

      // Post-agent: load the committed question_answers + rule_events from
      // the scratch review_state (seeded + updated above/by the agent), run
      // the deterministic rule engine (eligibility gate included, then the
      // per-event engine pass), and write question_answers + rule_verdicts +
      // rule_events + rule_rollups into the per-agent draft (mirrors the
      // phenotype promote, but inline since the verdicts are computed here,
      // not by the agent). `skill` and `scratchStateFp` come from the
      // pre-run event work-list setup above — same lexical scope.
      const {
        evaluateAllRules, evaluateAllRuleEvents, WINDOW_ANCHOR_TYPE,
        ENGINE_PERIOD_UNANSWERED_REASON, UNATTRIBUTED_RATIONALE,
        isAnswered, periodRequiredQuestions, absenceTestedQuestions,
        deriveWorstControlLevel,
      } = await import("@chart-review/rule-engine");
      let questionAnswers: QuestionAnswer[] = [];
      let committedEvents: RuleEvent[] = [];
      if (fs.existsSync(scratchStateFp)) {
        try {
          const state = JSON.parse(fs.readFileSync(scratchStateFp, "utf8")) as {
            question_answers?: QuestionAnswer[];
            rule_events?: RuleEvent[];
          };
          questionAnswers = state.question_answers ?? [];
          committedEvents = state.rule_events ?? [];
        } catch { /* leave empty */ }
      }
      // HOW MUCH CHART THERE WAS TO READ. Carried as a reserved `_`-prefixed
      // patient answer rather than computed inside the engine, which is pure and
      // cannot read the corpus. Injected once here so every later pass — the
      // event-save route's recompute and the import reconciliation — sees it
      // through the persisted answers instead of each re-reading meta.json.
      //
      // A rule whose lookback is LONGER than this cannot tell "never done" from
      // "done before our data starts": the cohort admits patients at 365 days of
      // prior observation while the spirometry question looks back 24 months.
      // cohort.sql emits the number precisely so those patients can be dropped
      // from that rule at analysis time rather than from the cohort. Undefined
      // (hand-authored patient, or an extract predating the field) means NO
      // censoring — a comparison against a missing answer is false, so absent
      // information cannot manufacture an exclusion.
      const daysObserved = patientDaysObservedBeforeIndex(patientId);
      if (typeof daysObserved === "number") {
        questionAnswers = [
          ...questionAnswers.filter((a) => a.question_id !== "_days_observed_before_index"),
          {
            question_id: "_days_observed_before_index", tier: -1,
            answer: daysObserved, source: "derived", ts: new Date().toISOString(),
          },
        ];
      }
      // Eligibility gate — if the conventional `R-T0-Eligible` rule resolves
      // to EXCLUDED, every rule (and every event) becomes EXCLUDED.
      const eligibilityRule = skill.rules.find((r) => r.rule_id === "R-T0-Eligible");
      let auditExcluded = false;
      // Only when the gate can actually be DECIDED. This is the one verdict in
      // the run that speaks for every other: EXCLUDED here makes every rule and
      // every event EXCLUDED. An eligibility question the extractor could not
      // determine (committed null, or never committed) satisfies no `verdict_if`,
      // so the rule came out EXCLUDED and the patient left the denominator
      // silently on missing data — indistinguishable, downstream, from a patient
      // genuinely found ineligible. Undecidable now leaves the gate OPEN and lets
      // the engine mark each rule unanswered instead, which is visible in
      // rules_unanswered and in the transcript warning below.
      const eligUndecidable = eligibilityRule
        ? (() => {
          const answered = new Set(questionAnswers.filter(isAnswered).map((a) => a.question_id));
          const committed = new Set(questionAnswers.map((a) => a.question_id));
          return [
            ...periodRequiredQuestions(eligibilityRule).filter((q) => !answered.has(q)),
            // An absence-tested eligibility question needs only an entry — the
            // rule says what no-value means. Today's gate has none; kept general
            // so a future `is present` in it cannot be satisfied by silence.
            ...absenceTestedQuestions(eligibilityRule).period.filter((q) => !committed.has(q)),
          ].sort();
        })()
        : [];
      if (eligibilityRule && eligUndecidable.length === 0) {
        const eligV = await evaluateAllRules([eligibilityRule], questionAnswers);
        auditExcluded = eligV[0]?.verdict === "EXCLUDED";
      } else if (eligUndecidable.length > 0) {
        try {
          fs.appendFileSync(agentTranscriptPath(runId, patientId, spec.id), JSON.stringify({
            ts: new Date().toISOString(), type: "text",
            text: `warning: eligibility not decidable — no value for ${eligUndecidable.join(", ")}; `
              + `the patient is NOT being excluded on that basis`,
          }) + "\n");
        } catch { /* ignore */ }
      }
      let ruleVerdicts: RuleVerdict[];
      let ruleEvents: RuleEvent[] = [];
      let ruleRollups: RuleRollup[] = [];
      // Anchored (omop-origin) events the agent never committed an answer
      // for — the engine falls back to patient-level answers for these, so
      // surface the count for the reviewer instead of letting it pass silently.
      let unansweredAnchored = 0;
      // Rules the engine refused to judge because their own question was never
      // committed — see the warning below.
      let rulesUnanswered = 0;
      if (auditExcluded) {
        ruleVerdicts = skill.rules.map((r) => ({
          rule_id: r.rule_id,
          verdict: "EXCLUDED" as const,
          supporting_questions: r.supporting_questions,
          source: "rule_engine" as const,
          ts: new Date().toISOString(),
        }));
        // Non-evaluable events carry no verdict — matches the engine path's
        // convention (evaluateRuleEvents leaves verdict undefined for them).
        ruleEvents = committedEvents.map((e) =>
          e.evaluable === false ? e : { ...e, verdict: "EXCLUDED" as const },
        );
        ruleRollups = skill.rules.map((r) => {
          const n = committedEvents.filter((e) => e.rule_id === r.rule_id).length;
          return {
            rule_id: r.rule_id,
            n_events: n,
            n_evaluable: 0,
            n_concordant: 0,
            n_non_concordant: 0,
            n_excluded: n,
            rate: null,
            period_verdict: "EXCLUDED" as const,
          };
        });
      } else {
        const res = evaluateAllRuleEvents(skill.rules, questionAnswers, committedEvents);
        ruleVerdicts = res.rule_verdicts;
        ruleEvents = res.rule_events;
        ruleRollups = res.rule_rollups;
        // Values the engine computed from the events (worst control level) —
        // persisted with the extracted answers so the reviewer can see what a
        // rule's applicability gate actually read. Stale copies from an earlier
        // pass are dropped rather than duplicated.
        if (res.derived_answers.length > 0) {
          const derivedIds = new Set(res.derived_answers.map((a) => a.question_id));
          questionAnswers = [
            ...questionAnswers.filter((a) => !derivedIds.has(a.question_id)),
            ...res.derived_answers,
          ];
        }
        unansweredAnchored = ruleEvents.filter((e) =>
          e.anchor.type !== WINDOW_ANCHOR_TYPE &&
          e.anchor.origin === "omop" &&
          (e.answers ?? []).length === 0 &&
          e.evaluable !== false,
        ).length;
        if (unansweredAnchored > 0) {
          try {
            fs.appendFileSync(agentTranscriptPath(runId, patientId, spec.id), JSON.stringify({
              ts: new Date().toISOString(), type: "text",
              text: `warning: ${unansweredAnchored} anchored event(s) uncommitted — verdicts fell back to patient-level answers`,
            }) + "\n");
          } catch { /* ignore */ }
        }
        // Its period-level counterpart. Events had a coverage counter and
        // questions did not, and the gap cost a verdict: an agent that stopped
        // after 12 of 14 questions produced a NON_CONCORDANT rule computed from
        // an answer nobody gave, and it took reading all 14 by hand to notice.
        // The engine now refuses to judge such a rule
        // (ENGINE_PERIOD_UNANSWERED_REASON) — this makes the SKIPPING itself
        // visible, because a rule left unjudged is a lost measurement even when
        // it is no longer a wrong one.
        rulesUnanswered = ruleVerdicts.filter((v) =>
          v.rationale?.startsWith(ENGINE_PERIOD_UNANSWERED_REASON)).length;
        // "Not indicated" claimed for a patient their own per-event control
        // levels say IS indicated. The MCP write path refuses this, but only when
        // the control level is already establishable — an agent that answers the
        // period question before working the event list slips past, and the
        // contradiction then removes the patient from the referral rule's
        // denominator silently (bias UPWARD, a missed care gap). This is the pass
        // where every event is in, so it is the last chance to say so.
        const referral = questionAnswers.find((a) => a.question_id === "T2-SpecialtyReferral");
        const worstNow = deriveWorstControlLevel(ruleEvents);
        if (referral?.answer === "not_indicated"
            && worstNow && worstNow !== "well_controlled" && worstNow !== "undetermined") {
          try {
            fs.appendFileSync(agentTranscriptPath(runId, patientId, spec.id), JSON.stringify({
              ts: new Date().toISOString(), type: "text",
              text: `warning: T2-SpecialtyReferral = "not_indicated" but the per-event control `
                + `levels make this patient ${worstNow} — the referral rule dropped a patient `
                + "for whom referral looks indicated",
            }) + "\n");
          } catch { /* ignore */ }
        }
        // A NON_CONCORDANT verdict the rule could not attribute. Used to be
        // filed as attribution "OTHER", which read as a clinical category; it is
        // a rule that does not cover its own case, and belongs in the log next to
        // the other coverage warnings rather than in the results.
        const unattributed = ruleVerdicts.filter((v) =>
          v.rationale?.startsWith(UNATTRIBUTED_RATIONALE)).map((v) => v.rule_id);
        if (unattributed.length > 0) {
          try {
            fs.appendFileSync(agentTranscriptPath(runId, patientId, spec.id), JSON.stringify({
              ts: new Date().toISOString(), type: "text",
              text: `warning: ${unattributed.length} NON_CONCORDANT verdict(s) with no attribution `
                + `— the rule declares none for this case: ${unattributed.join(", ")}`,
            }) + "\n");
          } catch { /* ignore */ }
        }
        if (rulesUnanswered > 0) {
          const which = ruleVerdicts
            .filter((v) => v.rationale?.startsWith(ENGINE_PERIOD_UNANSWERED_REASON))
            .map((v) => v.rule_id);
          incompleteRules = which;
          try {
            fs.appendFileSync(agentTranscriptPath(runId, patientId, spec.id), JSON.stringify({
              ts: new Date().toISOString(), type: "text",
              text: `warning: ${rulesUnanswered} rule(s) not judged — their question was never committed: ${which.join(", ")}`,
            }) + "\n");
          } catch { /* ignore */ }
        }
      }

      const draftFp = agentDraftPath(runId, patientId, spec.id);
      fs.mkdirSync(path.dirname(draftFp), { recursive: true });
      atomicWriteJson(draftFp, {
        schema_version: "1",
        patient_id: patientId,
        task_id: taskId,
        task_kind: "adherence",
        review_status: "draft",
        version: 1,
        updated_at: new Date().toISOString(),
        updated_by: "agent",
        field_assessments: [],
        question_answers: questionAnswers,
        rule_verdicts: ruleVerdicts,
        rule_events: ruleEvents,
        rule_rollups: ruleRollups,
        // Reuses the SAME provenance object stamped into the scratch state
        // before the agent ran (spec 2026-08-24 Task 5 review, Important
        // 2) — deliberately NOT recomputed from `ruleEvents` here, since
        // worklist_hash must reflect the deterministic ETL-seeded
        // denominator this agent was GIVEN, not whatever it may have
        // supplemented (note-origin events) or answered. Without this line
        // the stamp would live only in the scratch dir (cleaned up after
        // the run) and never reach the persisted draft or the committed
        // review_state /import merges into.
        rule_events_provenance,
        // events_unanswered / rules_unanswered were written here and read
        // NOWHERE — not by the pane, the import, the pilots view, or any
        // analysis. Removed rather than wired up, for two reasons. They are
        // derivable from data that travels with them (an event's own
        // evaluable_reason, a verdict's own rationale), and the pane now derives
        // exactly that, so a stored copy is a second answer to the same
        // question. And a stored count goes STALE the moment a reviewer answers
        // one of the events it counted, while the merge has no rule to update
        // it — a wrong number that looks authoritative, which is the failure
        // this audit kept finding. The information still reaches a human: both
        // are written as transcript warnings a few lines above.
        adherence_excluded: auditExcluded || undefined,
        lock_task_sha: manifest.guideline_sha,
        // WHICH MODEL PRODUCED THIS DRAFT.
        //
        // `lock_task_sha` exists so two sites' results can be checked for having
        // come from the same rubric — a change to the rubric changes the answers,
        // so pooling across versions is wrong. Exactly the same is true of the
        // model, and nothing recorded it: the rubric's prompts were tuned against
        // gpt-4o, a site configures its own endpoint (correctly — that is what
        // makes step 3 portable), and so a pooled kappa could silently average
        // one site's gpt-4o against another's local Llama with no way to
        // separate them afterwards.
        //
        // Identity only. The endpoint and the key are the site's own and are
        // irrelevant to comparability.
        // A non-PHI patient with no per-agent model leaves effectiveModel
        // undefined and the sidecar picks the registry default — so record
        // that default's key, or the draft says nothing about which model ran.
        agent_model: effectiveModel ?? listModels().default ?? undefined,
        // The RESOLVED backend, not $DEEPAGENTS_LLM_BACKEND. That variable is
        // the global default for a model the registry has no entry for; a model
        // it DOES know routes by its own entry, so reading the variable recorded
        // "vllm" for a gpt-5.4-mini call that went to Azure. A wrong backend is
        // worse than none — it is exactly the field a reader would trust to tell
        // two sites' results apart. Caught on the first real run that used it.
        agent_backend: resolveModelEndpoint(effectiveModel ?? listModels().default ?? "")?.mode
          ?? process.env.DEEPAGENTS_LLM_BACKEND,
      });
      adherenceDraftWritten = true;
      return;
    }

    if (isPerNote) {
      // Per-note phenotype mode: one direct-LLM call per note labels each leaf
      // field for THAT note. Writes encounter-scoped assessments to the scratch
      // review_state via writePerNoteAssessments; the normal phenotype promote
      // (fs.renameSync below) then carries them to the per-patient agent draft.
      const endpoint = resolveModelEndpoint(effectiveModel ?? "");
      if (!endpoint) {
        agentError = `per-note: model '${effectiveModel ?? "(unset)"}' has no python/models.json entry`;
        return;
      }
      const promptPreamble = loadPerNotePrompt(taskId);
      const vaccineCatalog = loadVaccineCatalog(taskId);
      const notes = listNotes(patientId);
      const transcriptFp = agentTranscriptPath(runId, patientId, spec.id);
      try {
        fs.mkdirSync(path.dirname(transcriptFp), { recursive: true });
        fs.appendFileSync(transcriptFp, JSON.stringify({
          ts: new Date().toISOString(), type: "text",
          text: `per-note: ${notes.length} note(s) for ${patientId}`,
        }) + "\n");
      } catch { /* ignore */ }

      for (const n of notes) {
        const noteId = n.filename.replace(/\.txt$/, "");
        let r: Awaited<ReturnType<typeof extractLabelsForNote>>;
        try {
          r = await extractLabelsForNote({
            patientId, task, noteId,
            endpoint, promptPreamble, vaccineCatalog,
          });
        } catch (e) {
          agentError = (e as Error).message ?? String(e);
          break;
        }
        if (r.error) { agentError = r.error; break; }
        writePerNoteAssessments(patientId, task, {
          noteId, date: n.date, label: n.filename,
          fields: r.fields,
        });
        writeCount += r.fields.filter((f) => f.answer !== undefined).length;
        if (r.usage?.input_tokens) {
          const inT = r.usage.input_tokens ?? 0;
          const outT = r.usage.output_tokens ?? 0;
          cost = (cost ?? 0) + ((inT * 2 + outT * 10) / 1e6);
        }
        try {
          fs.appendFileSync(transcriptFp, JSON.stringify({
            ts: new Date().toISOString(), type: "text",
            text: `note ${noteId}: ${r.fields.filter((f) => f.answer !== undefined).length}/${r.fields.length} fields labeled`,
          }) + "\n");
        } catch { /* ignore */ }
      }
      return;
    }

    // Transport (in-process vs subprocess) is selected by the
    // MCP_TRANSPORT env var. The default is in-process for backward
    // compat; set MCP_TRANSPORT=subprocess to spawn the standalone
    // stdio server for non-Anthropic providers (Codex etc.).
    //
    // Pass scratchRoot to the subprocess via env var: the in-process
    // path uses AsyncLocalStorage (`withReviewsRoot`) to redirect
    // writes here, but that context doesn't cross process boundaries.
    // The subprocess server reads CHART_REVIEW_REVIEWS_ROOT env var.
    const mcpServers: Record<string, unknown> = buildMcpServersConfig(
      patientId, task, sessionId, { onStateUpdate: () => {} },
      { reviewsRoot: scratchRoot, rubricRoot, provider: manifest.provider },
    );
    // Pin the phenotype tool allowlist on the subprocess env (mirrors the
    // adherence path). Scopes the agent to the notes/criteria/write surface +
    // EHR tools only when the task declares uses_structured_data — so a
    // notes-only task is not handed the structured-data tools at all.
    const profile = toolProfileFor(task);
    for (const cfg of Object.values(mcpServers) as Array<{ env?: Record<string, string> }>) {
      cfg.env = { ...(cfg.env ?? {}), CHART_REVIEW_MCP_TOOLS: mcpAllowlist(profile) };
    }
    // Plugin tools' run context. Cohort-CSV tasks (RUCAM) read a shared CSV dir
    // (CHART_REVIEW_RUCAM_DATA_DIR) filtered by the patient's PERSON_ID — both
    // force-bound so the agent can't pick the patient/dir. Other tasks bind the
    // patient's own dir.
    const isCohortCsv = profile.dataSource === "rucam-csv";
    const pluginDataDir = isCohortCsv
      ? (process.env.CHART_REVIEW_RUCAM_DATA_DIR ?? patientDir(patientId))
      : patientDir(patientId);
    const pluginBind = isCohortCsv ? { person_id: patientPersonId(patientId) } : undefined;
    // When the profile declares skills, load this task's own skill bundle
    // (SKILL.md + references/, e.g. RUCAM's per-item scoring methodology). The
    // sidecar roots the skill backend at .claude/skills, so this resolves there.
    const skills = profile.skills.length ? [`/chart-review-${taskId}/`] : undefined;
    const sdkHooks: Record<string, Array<{ hooks: any[] }>> = {
      PreToolUse: [{ hooks: [auditHooks.pre] }],
      PostToolUse: [{ hooks: [auditHooks.post] }],
    };
    const extraSystem = "You are running unattended in batch mode. There is no human in the "
      + "loop for this patient — produce your draft and stop. Do not ask "
      + "clarifying questions; pick the most defensible answer with the "
      + "evidence available.";

    // Phenotype: one agent loop per patient (one combined assessment).
    for await (const event of runAgent({
      prompt: userPrompt,
      cwd: patientDir(patientId),
      patientId,
      taskId,
      guidelinePath: guidelineDir(taskId),
      mcpServers,
      hooks: sdkHooks,
      maxTurns: manifest.max_turns_per_patient,
      permissionMode: "acceptEdits",
      model: effectiveModel,
      provider: manifest.provider,
      transcriptPath: agentTranscriptPath(runId, patientId, spec.id),
      extraSystemPrompt: extraSystem,
      pythonPlugins: profile.pythonPlugins,
      dataDir: pluginDataDir,
      pluginBind,
      skills,
      perItem: profile.perItem,
      perItemMaxAttempts: 3,
      perGroup: profile.perGroup,
      perGroupMaxAttempts: 3,
    })) {
      if (event.type === "result" && typeof event.cost_usd === "number") {
        cost = (cost ?? 0) + event.cost_usd;
      }
      const t = applyAgentEventToTally({ agentError, writeCount }, event);
      agentError = t.agentError;
      writeCount = t.writeCount;
    }
  });

  // Gate the promote on the outcome: an agent that errored or made no
  // primary writes did not produce a draft this run. Promoting the
  // seeded/carried-forward scratch would be a stale-answer bug.
  //
  // NER differs from phenotype here: zero spans is a VALID result (a chart
  // with no taggable entities), so an empty NER run that completed without
  // an error is `ok` even though writeCount === 0. classifyAgentOutcome's
  // writeCount>0 rule would wrongly fail it, so NER classifies on its own
  // completion signal instead.
  const outcome: { status: "ok" } | { status: "error"; error: string } = isNerTask
    ? (agentError
        ? { status: "error", error: agentError }
        : nerCompleted
          ? { status: "ok" }
          : { status: "error", error: "NER produced no completion signal this run" })
    : classifyAgentOutcome({ agentError, writeCount });
  if (outcome.status === "error") {
    // SALVAGE-ON-ERROR: an agent that committed real leaves before erroring
    // (e.g. hit the turn/recursion limit on the finalize tail — leaves are in
    // the scratch review_state) shouldn't lose the whole patient. Promote the
    // committed scratch as a PARTIAL draft, tagged with the error, so the
    // reviewer keeps every leaf that committed; derived fields whose inputs are
    // missing stay Pending on their own. `writeCount > 0` guards against
    // promoting a merely seeded/carried scratch (no writes this run = nothing to
    // salvage). Adherence writes its draft inline (no scratch promote), so
    // salvage only applies to the scratch-promoted paths (phenotype / NER). The
    // run is STILL reported as errored — the salvaged draft is recovery, not
    // success.
    if (!isAdherenceTask && writeCount > 0) {
      try {
        const scratchReviewState = path.join(scratchRoot, patientId, taskId, "review_state.json");
        const draftFp = agentDraftPath(runId, patientId, spec.id);
        if (fs.existsSync(scratchReviewState) && !fs.existsSync(draftFp)) {
          const salvaged = JSON.parse(fs.readFileSync(scratchReviewState, "utf8"));
          salvaged.partial = true;
          salvaged.salvaged_from_error = outcome.error;
          atomicWriteJson(draftFp, salvaged);
          try { fs.unlinkSync(scratchReviewState); } catch { /* scratch cleanup best-effort */ }
          console.warn(`[salvage] ${spec.id}: run errored after ${writeCount} write(s) — promoted a PARTIAL draft from the committed scratch state`);
        }
      } catch (e) {
        console.warn(`[salvage] ${spec.id}: could not salvage partial draft: ${(e as Error).message}`);
      }
    }
    const markerPath = path.join(ppDir, "agents", `${spec.id}.error.json`);
    try {
      fs.writeFileSync(markerPath, JSON.stringify(
        { agent_id: spec.id, status: "error", error: outcome.error }, null, 2));
    } catch { /* marker is best-effort */ }
    return { status: "error", error: outcome.error, cost_usd: cost };
  }

  // Success: promote the scratch review_state written by the MCP/extract loop.
  //
  // Adherence is the exception — its branch already wrote the final draft
  // inline (question_answers + the rule-engine's rule_verdicts), gated on the
  // same outcome. There is no separate scratch-to-draft promote for it.
  if (isAdherenceTask) {
    if (!adherenceDraftWritten) {
      throw new Error(`agent ${spec.id} (adherence) finished ok but wrote no draft — internal error`);
    }
  } else {
    const scratchReviewState = path.join(scratchRoot, patientId, taskId, "review_state.json");
    if (!fs.existsSync(scratchReviewState)) {
      if (isNerTask) {
        // Empty-NER-is-valid: mcp-core-ner only writes review_state.json once a
        // span is persisted, so an honest zero-entity result leaves NO scratch
        // file. Synthesize and promote an empty NER draft rather than failing.
        atomicWriteJson(agentDraftPath(runId, patientId, spec.id), emptyNerDraft(patientId, taskId));
      } else {
        throw new Error(`agent ${spec.id} reported writes but no review_state.json — internal error`);
      }
    } else {
      fs.renameSync(scratchReviewState, agentDraftPath(runId, patientId, spec.id));
    }
  }

  const scratchChat = path.join(scratchRoot, patientId, taskId, "chat", `${sessionId}.jsonl`);
  if (fs.existsSync(scratchChat)) {
    const auditDir = path.join(ppDir, "agents", spec.id + "_audit");
    fs.mkdirSync(auditDir, { recursive: true });
    fs.renameSync(scratchChat, path.join(auditDir, `${sessionId}.jsonl`));
  }

  let fieldCount: number | undefined;
  let confidenceSummary: ConfidenceSummary | undefined;
  try {
    const draft = JSON.parse(fs.readFileSync(agentDraftPath(runId, patientId, spec.id), "utf8")) as {
      field_assessments?: Array<{ confidence?: "low" | "medium" | "high" }>;
      span_labels?: unknown[];
      question_answers?: Array<{ confidence?: number }>;
    };
    if (isAdherenceTask) {
      // For adherence, `field_count` reflects "answers produced" — a non-zero
      // progress indicator for the status panel. Bucket the numeric confidence
      // (0..1) into low/medium/high, same affordance phenotype tasks get.
      fieldCount = draft.question_answers?.length;
      if (draft.question_answers) {
        confidenceSummary = { low: 0, medium: 0, high: 0, unknown: 0 };
        for (const a of draft.question_answers) {
          if (a.confidence == null) confidenceSummary.unknown++;
          else if (a.confidence < 0.5) confidenceSummary.low++;
          else if (a.confidence < 0.8) confidenceSummary.medium++;
          else confidenceSummary.high++;
        }
      }
    } else if (isNerTask) {
      // For NER, `field_count` semantically becomes "span count" — a non-zero
      // progress indicator for the status panel. Spans don't carry confidence.
      fieldCount = draft.span_labels?.length;
    } else {
      fieldCount = draft.field_assessments?.length;
      if (draft.field_assessments) {
        confidenceSummary = { low: 0, medium: 0, high: 0, unknown: 0 };
        for (const f of draft.field_assessments) {
          if (f.confidence === "low") confidenceSummary.low++;
          else if (f.confidence === "medium") confidenceSummary.medium++;
          else if (f.confidence === "high") confidenceSummary.high++;
          else confidenceSummary.unknown++;
        }
      }
    }
  } catch { /* leave unset */ }

  return {
    status: "ok", cost_usd: cost, field_count: fieldCount,
    confidence_summary: confidenceSummary,
    ...(incompleteRules.length > 0 ? { incomplete_rules: incompleteRules } : {}),
  };
}

/** When a manifest has exactly one agent, also write the agent's draft to the legacy
 *  `agent_draft.json` path so the existing single-agent reviewer UI keeps working. */
function maybeWriteLegacyDraft(manifest: RunManifest, patientId: string): void {
  const specs = manifest.agent_specs ?? [];
  if (specs.length !== 1) return;
  const fp = agentDraftPath(manifest.run_id, patientId, specs[0].id);
  const legacy = draftPath(manifest.run_id, patientId);
  if (fs.existsSync(fp) && !fs.existsSync(legacy)) {
    fs.copyFileSync(fp, legacy);
  }
}

