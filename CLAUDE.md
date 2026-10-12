# CLAUDE.md — chart-review-platform

Read automatically by Claude Code at session start. Covers architecture,
conventions, and gotchas. For the full narrative, see `README.md`.

## What this project is

A trimmed fork of chart-review-platform-v2, extended back up toward parity.
**Three task kinds** — phenotype (`cancer-diagnosis`), NER (`bso-ad-ner`),
adherence (`asthma-adherence`) — over clinical notes **and EHR structured
data** (OMOP tables, read via the `list_structured_data` / `read_structured_data`
MCP tools; evidence can be `source:"omop"`). Notes are the primary source;
structured data corroborates. Available to a patient with an `omop/` dir —
currently the asthma patient plus `patient_fake_cancer_23`; missing tables
resolve to empty and the agent falls back to notes. One agent provider
(`deepagents`). Phases: **AUTHOR · TRY · JUDGE (optional) · VALIDATE ·
PERFORMANCE** (LOCK/DEPLOY deferred). Plus an **automatic rubric
self-refinement loop** that improves the rubric from the reviewer's validated
annotations (error-analysis → propose → held-out-validate → human-applied,
revertable). Phenotype + adherence have the full loop; NER has
attribution+propose. See `server/lib/refine/` and
`docs/superpowers/plans/2026-06-13-refine-from-human-annotations.md`.

## Repo layout

```
chart-review-platform/
├── .claude/skills/chart-review-cancer-diagnosis/   ← the ONLY rubric tree (server-read + git-tracked)
│   ├── SKILL.md, meta.yaml                            (guidelinesRoot() = <root>/.claude/skills)
│   ├── references/criteria/{cancer_type,has_distant_metastasis,has_local_recurrence,disease_extent}.md
│   │       (disease_extent is a derived field: computed from the two has_* leaves)
│   ├── versions/   ← promoted baseline rubric versions (v1…vN), git-tracked
│   └── sessions/<sid>/rubric/   ← per-session rubric forks (s1…sM), git-ignored
├── client/               React 18 + Tailwind + Radix Studio UI
├── server/               Express + WebSocket (index.ts + route files)
├── packages/
│   ├── agent-provider-deepagents/  TS DeepAgentsProvider
│   ├── agent-provider/             AgentProvider interface
│   ├── mcp-server-stdio/           stdio MCP server (faithfulness gate)
│   ├── storage/                    atomic filesystem I/O
│   ├── domain-review/              review_state business logic
│   └── …
├── python/
│   ├── chart_review_deepagents/    Python sidecar (deepagents + langchain)
│   └── pyproject.toml              requires Python ≥3.11
├── corpus/               patient notes
└── var/                  runtime state (gitignored)
```

## Architecture in one screen

```
┌────────────┬───────────────────────────────────────────────────┐
│ React UI   │ Express + WebSocket server                        │
│ Studio +   │ ├─ packages/mcp-server-stdio  ← MCP over stdio    │
│ Workspace  │ └─ packages/agent-provider-deepagents             │
│ panes      │         spawns Python sidecar                     │
└────────────┴──────────────┬────────────────────────────────────┘
                             │
               python/chart_review_deepagents
                 ├─ langchain-mcp-adapters  (1 session / run)
                 ├─ Azure OpenAI (gpt-4o) or vLLM
                 └─ emits AgentEvents on stdout (JSONL)
```

Both halves coordinate through the **filesystem** (`var/reviews/`,
`var/runs/`), not in-memory.

Faithfulness gate at the MCP boundary verifies each cited quote is genuinely
present in the note. If the cited offsets are wrong but the quote IS found
(agents copy text faithfully yet mis-count offsets), it accepts and auto-corrects
the offsets; only quotes truly absent from the note are rejected.

## Modularization seams — use these in new code

| Seam | Location | Use when |
|---|---|---|
| **Agent invocation** | `packages/agent-provider-deepagents/src/index.ts` | Spawning the Python sidecar. Interface is `AgentProvider` from `packages/agent-provider`. Don't import the sidecar directly from server code — go through `runAgent()`. |
| **Workflow phases** | `client/src/ui/Workspace/phases.ts` | Adding/reordering Studio phases. Edit `PHASE_DEFS`; everything else (pill bar, router, headlines, slugs) derives. |
| **Filesystem I/O** | `packages/storage` | Reading/writing JSON state files. Use `atomicWriteJson`, `readJsonOrNull<T>`. New code MUST go through this. |
| **MCP tools** | `packages/mcp-server-stdio/src/index.ts` | Adding a new MCP tool for the agent. This is the stdio server that the Python sidecar connects to. |

## Python sidecar

The sidecar (`python/chart_review_deepagents`) requires Python 3.11+ and
a virtual environment:

```sh
cd python
uv venv .venv --python 3.11
uv pip install -e .
```

Point `DEEPAGENTS_PYTHON` in `.env` at the venv's python binary
(`/abs/path/python/.venv/bin/python`). The TS provider spawns it as a
subprocess; it loads MCP tools from the stdio server via
`langchain-mcp-adapters` and keeps one MCP session alive per patient run.

## Environment variables

See `.env.example` for the full list. Key vars:

- `AGENT_PROVIDER=deepagents` — selects the deepagents provider
- `MCP_TRANSPORT=subprocess` — sidecar spawns the stdio MCP server itself
- `DEEPAGENTS_PYTHON` — absolute path to the venv python binary
- `DEEPAGENTS_LLM_BACKEND=azure|vllm` — model backend
- `AZURE_OPENAI_*` — API key, endpoint, API version, deployment name
- `VLLM_BASE_URL`, `VLLM_MODEL`, `VLLM_API_KEY` — for vLLM backend
- `CHART_REVIEW_PLATFORM_ROOT` — absolute path to this checkout

## Workflow conventions

- **Feature branches**: `feat/...`, `fix/...`, `refactor/...`, `docs/...`
- **Conventional commits**: `<type>(<scope>): <summary>`. Body: motivation +
  context. End with `Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>`.
- **Remote**: as of 2026-10-12 this Quartz tree is a real checkout of
  `git@github.com:yuhangjiang22/chart-review-platform` (`origin/main`), so work
  lands here rather than being re-done on the Mac. It was a bare copy before;
  the line that used to sit here said the repo was local-only. Push only to the
  fork, never the IU team remote, and ask before each push. Stage explicit
  paths — `git add -A` would sweep in PHI the ignores happen to cover today.
- **No skipping hooks**: no `--no-verify`.

## Common commands

```sh
# dev server (hot reload)
npm run dev

# typecheck
npm run typecheck

# build client
npm run build:client

# python tests
cd python && ./.venv/bin/python -m pytest -q
```

## Agent batch runs — operational conventions

These are hard-won; violating them wastes hours of model time or leaks PHI
to the wrong lane. They apply to EVERY task (asthma, LCN, RUCAM, ACTS, …).

1. **Model routing is the phi flag, nothing else.** `meta.json phi:true`
   patients (all `patient_real_*`) route to `CHART_REVIEW_PHI_MODEL` (the
   HIPAA lane); `patient_fake_*` are `phi:false` and run on the default
   backend. Never point the default backend at the PHI model for synthetic
   smokes unless you are deliberately testing prod parity — and then
   coordinate the PHI-lane rate window with the other sessions first.
2. **Launch batches through a `scripts/<task>-realtest/run.ts`-style driver**
   (`startBatchRun` + status poll + draft-presence check), concurrency 1 for
   the PHI lane. Don't hand-roll ad-hoc launchers per smoke.
3. **Never let the driver kill mid-patient.** The standalone drivers run the
   batch IN-PROCESS: if the poller exits (deadline or otherwise), the run
   dies mid-patient and orphans the Python sidecar, leaving a partial draft.
   Treat deadlines as advisory (warn + keep polling; stop externally only if
   truly hung). Completed patients' drafts persist under `var/runs/<id>/`
   either way; downstream consumers must reject partial drafts (the LCN
   scanner requires >=31 fields).
4. **Keep agents fast with the two levers that actually work:** a SKILL
   structured-read budget (max_rows<=300, no re-reads, <=2 notes/call) and
   ETL-precomputed foundation rows so the agent adjudicates pointers instead
   of scanning raw tables. Real patients with 2-6k-row charts complete in
   ~4-6 min under these; without them, runs blow deadlines and rate limits.
5. **Structured facts belong to deterministic code, note judgment to the
   agent.** If a field is computable from OMOP rows (lab thresholds,
   MELD/CTP, code+fill trails), compute it in the ETL/scanner and let the
   agent verify/cite — prompt wording alone does not survive agent variance
   (measured: 3 consecutive runs repeating the same index-anchored mistake).
6. **OMOP concept names hide source-code semantics** (K70.31 "alcoholic
   cirrhosis WITH ASCITES" maps to concept "Alcoholic cirrhosis"; K72.90 to
   "Hepatic failure"). Any code sweep must match `source_value` codes as
   well as concept names.
7. **Shared machine etiquette:** several Claude sessions spawn
   identically-named processes (`tsx run.ts`, `chart_review_deepagents`).
   Clean up ONLY with task-scoped patterns (`pkill -f lcn-realtest`), never
   bare `deepagents`/`tsx`. Coordinate PHI-lane (rate-limited) traffic and
   shared-working-tree branch switches with the other sessions via
   SendMessage before acting.
8. **A batch launched through the API runs IN-PROCESS in the dev server**
   (`dev:server` is `tsx watch server/index.ts`). For its whole duration any
   SAVE — not just a commit — under `server/` or `packages/` restarts the
   watcher and kills the run mid-patient. Announce server-hosted batches;
   other sessions hold `server/`+`packages/` edits until you send CLEAR.
   `client/` edits cannot reach a run (separate vite process) but a
   non-compiling client save blanks the WHOLE Studio UI for every viewer
   via vite's app-wide HMR error overlay — so while anyone has the UI open,
   save client files in compiling states or land refactors as one atomic
   write. A standalone `scripts/*-realtest` run survives the watcher — it is
   not tsx's child — but it is **not immune**, and this line used to say it
   was. Any session booting a dev server runs
   `reconcileOrphanedRunsOnStartup()`, which marked every run whose
   status.json said `running` as failed, on the premise that boot implies
   phantom. That premise was true only while every batch was server-hosted,
   and it expired the moment standalone drivers existed: your `packages/` save
   restarts someone else's watcher, whose boot then reaps YOUR live run
   ("run orphaned — server restarted while this patient was in progress"), and
   your poller exits on the status it did not write. It cost five runs across
   two sessions, and two wrong root-cause theories, because a reaped run shows
   as `complete_with_errors` rather than failed — it looks like a batch that
   mostly worked. Fixed 2026-08-27: runs record `owner_pid` + a
   timer-written heartbeat and the reconciler skips live owners (34855845),
   with the premise itself now under test (0b4494e8). Announce standalone runs
   anyway — coordination is cheap and this failure mode is silent. Its poller
   exiting still kills it (see #3).
9. **Sidecar spawns read the shared WORKING TREE, not your branch.** Another
   session's uncommitted edit under `python/chart_review_deepagents` (or a
   branch switch) reaches your next patient's spawn. Same coordination rule
   as #8.

## Gotchas (intentional)

1. **`.gitignore` has `/workspace/` (anchored)**, not `workspace/`. The
   unanchored form silently drops `client/src/ui/Workspace/` on
   case-insensitive filesystems. Don't unanchor it.

2. **The Python sidecar holds one langchain-mcp-adapters session per
   patient run** (not per tool call). Opening a new session per call
   would add ~1 s of MCP handshake latency per tool. The sidecar keeps
   the session alive for the whole run and shuts it down on exit.

3. **Faithfulness parity**: `packages/mcp-server-stdio` enforces the
   faithfulness check in TypeScript (via `@chart-review/faithfulness`
   `verifyEvidence`: quote-presence with offset auto-correction). If you add a
   new write tool, route its note evidence through the same check. There is no
   Python-side parity copy for this (unlike the derivation evaluator in v2).

4. **`packages/mcp-server-stdio` is the MCP server the agent talks to.**
   `packages/mcp-server-anthropic` is still wired — but only for its
   `buildMcpServersConfig()` helper, which builds the *stdio subprocess*
   config (command/args/env) pointing at `mcp-server-stdio`. Its
   in-process Anthropic-SDK server path (`makeReviewMcpServer`) is dead,
   since deepagents always uses subprocess transport. `STDIO_SERVER_PATH`
   in that file must point at `mcp-server-stdio/src/index.ts`.

5. **`.claude/skills` is the one and only rubric tree.** `guidelinesRoot()`
   resolves to `<PLATFORM_ROOT>/.claude/skills`; the server reads it, runtime
   state (pilots/, sessions/, refinement_log.jsonl) is written there, and the
   baseline `references/` + promoted `versions/` are git-tracked (per-session
   `sessions/<sid>/rubric/` forks are git-ignored). The old duplicate
   `.agents/skills` tree (a separate, drifted copy that used to confuse edits)
   has been **retired**; `packages/patients` still accepts either `.claude/skills`
   or `.agents/skills` as the PLATFORM_ROOT marker, so the resolution survives its
   removal. (Some package descriptions / loader comments still mention
   `.agents/skills`; those are stale text, harmless.)
