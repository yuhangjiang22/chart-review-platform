// Server-side evidence verification for the direct-LLM phenotype path.
//
// The agent loop had find_quote_offsets as an MCP tool, which Qwen3 hit
// 82 times on one field in the Nov-27 pilot before the recursion limit
// fired. In the direct path the LLM returns the quote text + filename
// in its JSON output and the SERVER locates it in the note. If the exact
// substring is absent, we try a lightweight fuzzy fallback (whitespace +
// punctuation normalization) so a trivially reformatted quote still
// lands. If both fail, we drop the evidence but KEEP the answer — no
// doom loop, no lost draft.

import { readNote } from "@chart-review/patients";

export interface VerifiedEvidence {
  /** The note filename (with .txt), as it appears in list_notes. */
  filename: string;
  /** The verbatim substring of the note that supports the answer. */
  verbatim_quote: string;
  /** Character offsets into the note text. */
  start_offset: number;
  end_offset: number;
  /** "exact" when the LLM's quote matched a note substring verbatim;
   *  "fuzzy" when only a whitespace-normalized match worked. */
  match_mode: "exact" | "fuzzy";
}

export interface VerifyEvidenceOpts {
  patientId: string;
  filename: string;
  quote: string;
}

/** Try to anchor the LLM's quote in the referenced note. Returns null
 *  when the note cannot be read or neither exact nor fuzzy match lands. */
export function verifyEvidence(opts: VerifyEvidenceOpts): VerifiedEvidence | null {
  const filename = opts.filename.endsWith(".txt") ? opts.filename : `${opts.filename}.txt`;
  let noteText: string;
  try {
    noteText = readNote(opts.patientId, filename);
  } catch {
    return null;
  }

  const quote = String(opts.quote ?? "").trim();
  if (quote.length === 0) return null;

  // Fast path: exact substring. This is the vast-majority case when the
  // LLM echoes from the pre-retrieved snippet; snippets are already
  // verbatim substrings of their notes.
  const idx = noteText.indexOf(quote);
  if (idx !== -1) {
    return {
      filename,
      verbatim_quote: quote,
      start_offset: idx,
      end_offset: idx + quote.length,
      match_mode: "exact",
    };
  }

  // Fuzzy fallback: collapse runs of whitespace in BOTH strings, keep a
  // char-index map back to the original note, then search by the
  // normalized quote. Catches common LLM reformattings:
  //   - "line\nbreak" vs "line break"
  //   - double spaces, trailing spaces inside a sentence
  //   - stray punctuation around the edges (we trim it off the quote).
  const trimmed = quote.replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, "");
  if (trimmed.length < 8) return null; // too short to safely fuzzy-match

  const { norm: noteNorm, map: noteMap } = normalizeWithMap(noteText);
  const quoteNorm = normalize(trimmed);
  if (quoteNorm.length === 0) return null;

  const nidx = noteNorm.indexOf(quoteNorm);
  if (nidx === -1) return null;

  const start = noteMap[nidx];
  const endIdxInMap = nidx + quoteNorm.length - 1;
  const endChar = noteMap[endIdxInMap];
  if (start === undefined || endChar === undefined) return null;
  return {
    filename,
    verbatim_quote: noteText.slice(start, endChar + 1),
    start_offset: start,
    end_offset: endChar + 1,
    match_mode: "fuzzy",
  };
}

/** Lowercase + collapse any whitespace run to one space. No map returned. */
function normalize(s: string): string {
  return s.replace(/\s+/g, " ").toLowerCase();
}

/** Same as `normalize` but returns a parallel index map so the caller
 *  can translate a normalized-string position back to an original-note
 *  character offset. */
function normalizeWithMap(s: string): { norm: string; map: number[] } {
  const out: string[] = [];
  const map: number[] = [];
  let prevSpace = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (/\s/.test(c)) {
      if (prevSpace) continue;
      out.push(" ");
      map.push(i);
      prevSpace = true;
      continue;
    }
    out.push(c.toLowerCase());
    map.push(i);
    prevSpace = false;
  }
  return { norm: out.join(""), map };
}
