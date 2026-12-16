import { describe, it, expect } from "vitest";
import { parseFieldAnswer } from "./parse-field-answer.js";

describe("parseFieldAnswer", () => {
  it("parses a bare JSON object", () => {
    const r = parseFieldAnswer('{"answer":"1","confidence":"high","rationale":"documented MCI","evidence_quote":"MCI, mild","evidence_filename":"001_a.txt"}');
    expect(r).toEqual({
      answer: "1",
      confidence: "high",
      rationale: "documented MCI",
      evidence_quote: "MCI, mild",
      evidence_filename: "001_a.txt",
    });
  });

  it("strips a ```json ... ``` fence", () => {
    const r = parseFieldAnswer('```json\n{"answer":"0","evidence_quote":null,"evidence_filename":null}\n```');
    expect(r?.answer).toBe("0");
    expect(r?.evidence_quote).toBeNull();
    expect(r?.evidence_filename).toBeNull();
  });

  it("drops a Qwen <think>...</think> reasoning block", () => {
    const r = parseFieldAnswer(
      '<think>let me check the snippet, it says MCI...</think>\n{"answer":"1"}',
    );
    expect(r?.answer).toBe("1");
  });

  it("handles stray trailing prose after the JSON", () => {
    const r = parseFieldAnswer('{"answer":"yes"} — that\'s my best guess.');
    expect(r?.answer).toBe("yes");
  });

  it("returns null when `answer` key is missing", () => {
    expect(parseFieldAnswer('{"rationale":"no answer here"}')).toBeNull();
  });

  it("returns null on invalid JSON", () => {
    expect(parseFieldAnswer("this is just prose, no object")).toBeNull();
  });

  it("returns null on empty input", () => {
    expect(parseFieldAnswer("")).toBeNull();
    expect(parseFieldAnswer("   \n  ")).toBeNull();
  });

  it("accepts a nested object answer (passes through — unwrapping is downstream)", () => {
    // mcp-core's unwrapNestedAnswer handles {field_id: v} shapes already —
    // the parser just surfaces whatever the model produced.
    const r = parseFieldAnswer('{"answer":{"value":"3"}}');
    expect(r?.answer).toEqual({ value: "3" });
  });

  it("ignores an unknown confidence value", () => {
    const r = parseFieldAnswer('{"answer":"1","confidence":"maybe"}');
    expect(r?.answer).toBe("1");
    expect(r?.confidence).toBeUndefined();
  });

  it("handles answer = 0 (falsy but valid)", () => {
    const r = parseFieldAnswer('{"answer":0}');
    expect(r?.answer).toBe(0);
  });
});
