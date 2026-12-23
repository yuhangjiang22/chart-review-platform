// agent-provider-deepagents.ts — AgentProvider backed by a Python
// deepagents sidecar. Mirrors CodexAgentProvider: spawn a subprocess,
// parse JSONL on stdout, translate to AgentEvents. The sidecar speaks
// our AgentEvent shape directly, so parsing is a JSON.parse + type
// check rather than a translation table.
//
// The sidecar launches v2's stdio MCP server itself (via
// langchain-mcp-adapters) using the chart_review_state config we pass
// through in the run spec — so faithfulness + the note tools + the
// set_field_assessment write path are reused verbatim.

import { spawn } from "node:child_process";
import readline from "node:readline";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentProvider, AgentRunInput, AgentEvent } from "@chart-review/agent-provider";

const PLATFORM_ROOT = process.env.CHART_REVIEW_PLATFORM_ROOT ?? process.cwd();
const SIDECAR_CWD = path.join(PLATFORM_ROOT, "python");

function resolvePythonBin(): string {
  return process.env.DEEPAGENTS_PYTHON ?? "python3";
}

export interface RunSpec {
  prompt: string;
  system_prompt: string;
  max_turns: number;
  /** Registry key for the model this agent runs on. Resolved by the Python
   *  sidecar via registry.resolve(); undefined → the registry default. */
  model?: string;
  mcp: unknown; // the chart_review_state stdio config {type,command,args,env}
  /** Read/compute tool modules the sidecar loads as plugins (import paths). */
  python_plugins?: string[];
  /** Data dir bound into the plugin tools at load. */
  data_dir?: string;
  /** Extra run context force-bound into plugin tools (merged with data_dir). */
  plugin_bind?: Record<string, unknown>;
  /** deepagents skill dirs to load (virtual paths under .claude/skills). */
  skills?: string[];
  /** Per-item scoring config; sidecar loops items when present. */
  per_item?: Array<{ field_id: string; item_number: number; skill_file: string; keywords: string[] }>;
  /** Retries per item (default 2). */
  per_item_max_attempts?: number;
  /** Grouped/compacted scoring config; sidecar computes foundations once then
   *  runs one short fresh conversation per group when present. */
  per_group?: Array<{ group_id: string; title: string; field_ids: string[]; skill_files: string[]; keywords: string[] }>;
  /** Retries per group (default 2). */
  per_group_max_attempts?: number;
}

const KNOWN_EVENT_TYPES = new Set(["tool_use", "tool_result", "text", "reasoning", "result", "error"]);

// Monotonic per-process counter so concurrent runs NEVER share a runspec path.
// The old `${pid}-${Date.now()}` key collided when two agents started in the
// same millisecond (the server runs patients concurrently, all in one process):
// the second writeFileSync clobbered the first's spec before its sidecar read
// it, so both sidecars loaded the SAME patient — cross-patient contamination
// (one patient's review_state went to the other; its own was never written).
// pid distinguishes processes; the counter distinguishes calls within one.
let runSpecSeq = 0;
export function nextRunSpecPath(): string {
  return path.join(
    os.tmpdir(),
    `deepagents-runspec-${process.pid}-${Date.now()}-${runSpecSeq++}.json`,
  );
}

/** Build the JSON run spec handed to the Python sidecar. Exported so the
 *  prompt → spec mapping (including the per-agent model) is unit-testable
 *  without spawning a subprocess. Returns null when no MCP config is present. */
export function buildRunSpec(input: AgentRunInput): RunSpec | null {
  const mcp = (input.mcpServers as Record<string, unknown> | undefined)?.chart_review_state;
  if (!mcp) return null;
  const spec: RunSpec = {
    prompt: input.prompt,
    system_prompt: input.extraSystemPrompt ?? "",
    max_turns: input.maxTurns ?? 90,
    mcp,
  };
  if (input.model) spec.model = input.model;
  if (input.pythonPlugins?.length) spec.python_plugins = input.pythonPlugins;
  if (input.dataDir) spec.data_dir = input.dataDir;
  if (input.pluginBind) spec.plugin_bind = input.pluginBind;
  if (input.skills?.length) spec.skills = input.skills;
  if (input.perItem?.length) spec.per_item = input.perItem;
  if (input.perItemMaxAttempts !== undefined) spec.per_item_max_attempts = input.perItemMaxAttempts;
  if (input.perGroup?.length) spec.per_group = input.perGroup;
  if (input.perGroupMaxAttempts !== undefined) spec.per_group_max_attempts = input.perGroupMaxAttempts;
  return spec;
}

export class DeepAgentsProvider implements AgentProvider {
  async *run(input: AgentRunInput): AsyncIterable<AgentEvent> {
    const spec = buildRunSpec(input);
    if (!spec) {
      yield { type: "error", error: "deepagents provider: no chart_review_state MCP config in mcpServers" };
      return;
    }
    const specPath = nextRunSpecPath();
    fs.writeFileSync(specPath, JSON.stringify(spec), "utf8");

    const child = spawn(resolvePythonBin(), ["-m", "chart_review_deepagents", specPath], {
      cwd: SIDECAR_CWD,
      env: { ...process.env, CHART_REVIEW_PLATFORM_ROOT: PLATFORM_ROOT } as NodeJS.ProcessEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const queue: AgentEvent[] = [];
    let resolver: (() => void) | null = null;
    let done = false;
    let spawnError: string | null = null;
    const wake = () => { if (resolver) { const r = resolver; resolver = null; r(); } };
    const push = (e: AgentEvent) => { queue.push(e); wake(); };

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const s = line.trim();
      if (!s) return;
      let evt: any;
      try { evt = JSON.parse(s); } catch { return; } // ignore non-JSON banners
      if (evt && typeof evt.type === "string" && KNOWN_EVENT_TYPES.has(evt.type)) {
        push(evt as AgentEvent);
      }
    });
    rl.on("close", () => { done = true; try { fs.unlinkSync(specPath); } catch {} wake(); });
    child.on("error", (err) => { spawnError = err.message; done = true; wake(); });
    child.stderr.on("data", (chunk) => process.stderr.write("[deepagents-stderr] " + chunk));

    while (true) {
      while (queue.length > 0) yield queue.shift()!;
      if (done) break;
      await new Promise<void>((resolve) => { resolver = resolve; });
    }
    if (spawnError) yield { type: "error", error: spawnError };
  }
}
