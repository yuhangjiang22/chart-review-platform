// Parse the LLM's one-JSON-object response for a single field.
//
// Qwen3 (and most open-source instruct models) sometimes:
//   - wrap the JSON in ```json ... ``` fences;
//   - precede it with a <think>...</think> reasoning block;
//   - trail a stray sentence after the closing brace.
// This parser strips those variants and extracts the first valid JSON
// object. Returns null on an unrecoverable response so the caller can
// log and skip the field (rather than crash the whole patient).

export interface ParsedFieldAnswer {
  answer: unknown;
  confidence?: "low" | "medium" | "high";
  rationale?: string;
  evidence_quote?: string | null;
  evidence_filename?: string | null;
}

export function parseFieldAnswer(text: string): ParsedFieldAnswer | null {
  if (typeof text !== "string" || text.length === 0) return null;
  let s = text;

  // Drop any <think>...</think> reasoning blocks (Qwen's tool-free reasoning
  // convention). If the model opened one but never closed it, drop everything
  // up to the next brace — the JSON is always the final structured bit.
  s = s.replace(/<think>[\s\S]*?<\/think>/g, "");
  const openThink = s.lastIndexOf("<think>");
  if (openThink !== -1) {
    const nextBrace = s.indexOf("{", openThink);
    if (nextBrace !== -1) s = s.slice(nextBrace);
  }

  // Strip a wrapping ```json ... ``` fence if present.
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fence) s = fence[1]!;

  // Find the first {...} object. We bracket-match so a stray '{' inside a
  // string doesn't trip us; do a simple scan that honors JSON string escaping.
  const obj = extractFirstJsonObject(s);
  if (obj === null) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(obj);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const p = parsed as Record<string, unknown>;

  // `answer` is required; everything else is optional.
  if (!("answer" in p)) return null;

  const out: ParsedFieldAnswer = { answer: p.answer };
  if (p.confidence === "low" || p.confidence === "medium" || p.confidence === "high") {
    out.confidence = p.confidence;
  }
  if (typeof p.rationale === "string") out.rationale = p.rationale;
  if (typeof p.evidence_quote === "string") {
    out.evidence_quote = p.evidence_quote;
  } else if (p.evidence_quote === null) {
    out.evidence_quote = null;
  }
  if (typeof p.evidence_filename === "string") {
    out.evidence_filename = p.evidence_filename;
  } else if (p.evidence_filename === null) {
    out.evidence_filename = null;
  }
  return out;
}

function extractFirstJsonObject(s: string): string | null {
  let i = s.indexOf("{");
  if (i === -1) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (c === "\\") { esc = true; continue; }
      if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) {
        // i is the matching close brace of the first object.
        const start = findMatchingOpen(s, i);
        return start === -1 ? null : s.slice(start, i + 1);
      }
    }
  }
  return null;
}

function findMatchingOpen(s: string, closeIdx: number): number {
  // Walk backwards from closeIdx; find the '{' that pairs with it.
  let depth = 0;
  let inStr = false;
  for (let i = closeIdx; i >= 0; i--) {
    const c = s[i];
    // We don't attempt to honor escaping backwards perfectly — close
    // enough for well-formed LLM output; extractFirstJsonObject has
    // already confirmed overall balance.
    if (c === '"') inStr = !inStr;
    if (inStr) continue;
    if (c === "}") depth++;
    else if (c === "{") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}
