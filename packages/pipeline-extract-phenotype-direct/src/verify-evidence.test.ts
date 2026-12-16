import { describe, it, expect, vi } from "vitest";

const FAKE: Record<string, string> = {
  "001_a.txt":
    "Progress Note\n\nASSESSMENT:\nMild Cognitive Impairment (MCI), per MoCA 22/30.\n\nPLAN:\nFollow up in 6 months.",
  "002_b.txt":
    "Neurology\nHistory of   dementia,\nAlzheimer-type,\nmoderate.",
};

vi.mock("@chart-review/patients", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@chart-review/patients")>();
  return {
    ...actual,
    readNote: vi.fn((_pid: string, filename: string) => {
      const txt = FAKE[filename];
      if (txt === undefined) throw new Error(`ENOENT: ${filename}`);
      return txt;
    }),
  };
});

import { verifyEvidence } from "./verify-evidence.js";

describe("verifyEvidence", () => {
  it("returns exact match + offsets when the quote is a verbatim substring", () => {
    const v = verifyEvidence({
      patientId: "p1", filename: "001_a.txt",
      quote: "Mild Cognitive Impairment (MCI)",
    });
    expect(v).not.toBeNull();
    expect(v!.match_mode).toBe("exact");
    expect(v!.verbatim_quote).toBe("Mild Cognitive Impairment (MCI)");
    expect(v!.filename).toBe("001_a.txt");
    const slice = FAKE["001_a.txt"]!.slice(v!.start_offset, v!.end_offset);
    expect(slice).toBe("Mild Cognitive Impairment (MCI)");
  });

  it("accepts a filename passed without .txt", () => {
    const v = verifyEvidence({ patientId: "p1", filename: "001_a", quote: "MCI" });
    expect(v?.filename).toBe("001_a.txt");
  });

  it("falls back to fuzzy match when whitespace differs", () => {
    // Note contains "History of   dementia," (three spaces + comma). The
    // LLM returns the same text with normal whitespace. Fuzzy must land.
    const v = verifyEvidence({
      patientId: "p1", filename: "002_b.txt",
      quote: "History of dementia",
    });
    expect(v).not.toBeNull();
    expect(v!.match_mode).toBe("fuzzy");
    const slice = FAKE["002_b.txt"]!.slice(v!.start_offset, v!.end_offset);
    expect(slice).toMatch(/History of\s+dementia/);
  });

  it("falls back to fuzzy match when newlines differ from the note", () => {
    const v = verifyEvidence({
      patientId: "p1", filename: "002_b.txt",
      quote: "Alzheimer-type, moderate",
    });
    expect(v).not.toBeNull();
    expect(v!.match_mode).toBe("fuzzy");
  });

  it("returns null when the quote is not in the note at all", () => {
    const v = verifyEvidence({
      patientId: "p1", filename: "001_a.txt",
      quote: "lupus flare refractory to steroids",
    });
    expect(v).toBeNull();
  });

  it("returns null when the note cannot be read", () => {
    const v = verifyEvidence({
      patientId: "p1", filename: "999_missing.txt",
      quote: "anything",
    });
    expect(v).toBeNull();
  });

  it("returns null for a quote that is too short to safely fuzzy-match", () => {
    // Exact match is tried first; "MCI" is in 001_a.txt so this one succeeds.
    const ex = verifyEvidence({ patientId: "p1", filename: "001_a.txt", quote: "MCI" });
    expect(ex?.match_mode).toBe("exact");
    // But a short quote that misses exact AND is <8 chars after trim → null,
    // because fuzzy on tiny strings is wildly unsafe.
    const miss = verifyEvidence({ patientId: "p1", filename: "001_a.txt", quote: "xyz!!" });
    expect(miss).toBeNull();
  });

  it("returns null on an empty quote", () => {
    const v = verifyEvidence({ patientId: "p1", filename: "001_a.txt", quote: "   " });
    expect(v).toBeNull();
  });
});
