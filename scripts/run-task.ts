// Run one task on one or more patients through the batch runner, in process.
// Prints only run status. The transcript of each patient is written to
// var/runs/<run id>/per_patient/<patient_id>/agents/agent_1_transcript.jsonl.
//
// Usage (from the repository root):
//   npx tsx scripts/run-task.ts <task_id> <patient_id> [<patient_id> ...]
// Examples:
//   npx tsx scripts/run-task.ts stroke-dapt-example patient_fake_stroke_01
//   npx tsx scripts/run-task.ts ed-return-visit-example patient_fake_edreturn_01
// Optional env: RUN_MODEL (a key of python/models.json, e.g. phi-vllm; default: the registry default,
// and real patients always go to CHART_REVIEW_PHI_MODEL), RUN_MAX_TURNS (120), RUN_DEADLINE_MIN (30),
// SEARCH_MODE (smart-search).
import dotenv from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
dotenv.config({ path: path.join(ROOT, ".env") });
process.env.CHART_REVIEW_PLATFORM_ROOT ??= ROOT;

const [taskId, ...patients] = process.argv.slice(2);
if (!taskId || patients.length === 0) {
  console.error("usage: npx tsx scripts/run-task.ts <task_id> <patient_id> [<patient_id> ...]");
  process.exit(2);
}
const batch = await import("@chart-review/infra-batch-run");
const { startBatchRun, getRunStatus } = batch as any;

console.log(`[run] task=${taskId} patients=[${patients.join(", ")}]`);
const { run_id } = startBatchRun({
  task_id: taskId,
  patient_ids: patients,
  started_by: "run-task",
  max_concurrency: 1,
  max_turns_per_patient: Number(process.env.RUN_MAX_TURNS ?? 120),
  agent_specs: [{
    id: "agent_1", search_mode_preset: process.env.SEARCH_MODE ?? "smart-search", interpretation_preset: "default",
    ...(process.env.RUN_MODEL ? { model: process.env.RUN_MODEL } : {}),
  }],
});
console.log(`[run] run_id=${run_id}`);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TERMINAL = new Set(["complete", "complete_with_errors", "failed", "error"]);
const deadline = Date.now() + Number(process.env.RUN_DEADLINE_MIN ?? 30) * 60 * 1000;
let last = "";
for (;;) {
  await sleep(5000);
  const st = getRunStatus(run_id);
  if (st) {
    const line = `${st.state} complete=${st.n_complete}/${st.n_patients} err=${st.n_error} running=${st.n_running}`;
    if (line !== last) { console.log(`[run] ${line}`); last = line; }
    if (TERMINAL.has(st.state)) { console.log(`[run] TERMINAL ${st.state}`); console.log(`RUN_ID=${run_id}`); process.exit(st.state === "complete" ? 0 : 1); }
  }
  if (Date.now() > deadline) { console.error("[run] timed out"); process.exit(3); }
}
