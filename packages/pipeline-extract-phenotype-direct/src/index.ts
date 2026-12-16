// Direct-LLM phenotype extractor — public surface.
//
// Opt-in via meta.yaml `extract_mode: direct`. Run driver: for each rubric
// field, one scoped LLM call (criterion body + pre-retrieved evidence +
// strict JSON output schema). The server writes each answer through
// mcp-core's setFieldAssessment so every existing gate (derived-field,
// read-criterion, enum normalization, faithfulness) keeps running —
// only the orchestration moved out of the agent.
//
// Why this exists: three ACTS Nov-2026 pilots on Qwen3-32B showed 1-2/3
// drafting rate under the deepagents loop. Failure modes were:
//   1. early-stop at 6/26 fields (model decided it was done);
//   2. find_quote_offsets doom loop (82 calls on one field);
//   3. workflow skip — agent never called read_criterion.
// A server-driven per-field loop eliminates (1) and (3) by construction
// and reframes (2) as a server-side fuzzy match on the returned quote.

export { extractFieldsDirect } from "./extract-fields-direct.js";
export type {
  DirectFieldExtractOpts,
  DirectFieldExtractResult,
} from "./extract-fields-direct.js";
export { buildFieldPrompt, FIELD_SYSTEM_PROMPT } from "./build-field-prompt.js";
export { parseFieldAnswer } from "./parse-field-answer.js";
export type { ParsedFieldAnswer } from "./parse-field-answer.js";
export { verifyEvidence } from "./verify-evidence.js";
export type { VerifiedEvidence } from "./verify-evidence.js";
