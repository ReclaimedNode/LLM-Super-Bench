import { describe, expect, test } from "bun:test";
import { compareAnswers, compareSentence, percentile, scoreRange, signTest, wilson } from "../src/stats.ts";

const answers = (n: number, right: (i: number) => boolean, error?: (i: number) => boolean) =>
  Array.from({ length: n }, (_, i) => ({ key: i, strict: right(i), ...(error?.(i) ? { error: "down" } : {}) }));

describe("how sure a score is", () => {
  test("Wilson's 95% range, against published values", () => {
    const r = wilson(160, 200)!;
    expect(r.low).toBeCloseTo(0.7391, 3);
    expect(r.high).toBeCloseTo(0.8495, 3);
    expect(wilson(0, 10)!).toMatchObject({ low: 0 });
    expect(wilson(0, 10)!.high).toBeCloseTo(0.2775, 3);
    expect(wilson(10, 10)!.high).toBe(1);
    expect(wilson(0, 0)).toBeNull();
  });
  test("trials of one scenario are one question, so three trials do not look three times as sure", () => {
    const once = [{ key: "TC-01", strict: true }, { key: "TC-02", strict: false }];
    const thrice = [1, 2, 3].flatMap((t) => once.map((o) => ({ ...o, key: `${o.key}#${t}` })));
    expect(scoreRange("tool-eval", thrice)).toEqual(scoreRange("tool-eval", once)!);
    expect(scoreRange("tool-eval", thrice)!.questions).toBe(2);
    // The same key shape in another test is just a key.
    expect(scoreRange("gsm8k", thrice)!.questions).toBe(6);
  });
  test("the sign test is exact", () => {
    expect(signTest(0, 0)).toBe(1);
    expect(signTest(5, 5)).toBe(1);
    expect(signTest(1, 9)).toBeCloseTo(22 / 1024, 10);
    expect(signTest(0, 2000)).toBeGreaterThanOrEqual(0);
  });
});

describe("comparing two machines question by question", () => {
  test("only the questions they disagree on count", () => {
    const a = answers(200, (i) => i < 160);
    const b = answers(200, (i) => i < 148);
    const c = compareAnswers("gsm8k", a, b)!;
    expect(c).toMatchObject({ questions: 200, aOnly: 12, bOnly: 0, clear: true });
    expect(c.difference).toBeCloseTo(0.06, 10);
    expect(compareSentence("A", "B", c)).toContain("A is ahead by 6.0 points");
  });
  test("the same gap made of disagreements both ways is not a clear one", () => {
    const a = answers(200, (i) => i < 160);
    const b = answers(200, (i) => i >= 26 && i < 180);
    const c = compareAnswers("gsm8k", a, b)!;
    expect(c).toMatchObject({ aOnly: 26, bOnly: 20, clear: false });
    expect(compareSentence("A", "B", c)).toStartWith("No clear difference");
  });
  test("a machine that was down is not called worse", () => {
    const c = compareAnswers("gsm8k", answers(50, () => true), answers(50, () => false, () => true))!;
    expect(c).toMatchObject({ questions: 0, leftOut: 50, clear: false });
    expect(compareSentence("A", "B", c)).toContain("cannot be compared");
  });
  test("an agent that ran out of time did fail", () => {
    const c = compareAnswers("terminal-bench", [{ key: "t__a1", strict: true }], [{ key: "t__b2", strict: false, error: "timeout" }])!;
    expect(c).toMatchObject({ questions: 1, aOnly: 1 });
  });
  test("different questions are never compared", () => {
    expect(compareAnswers("gsm8k", [{ key: 1, strict: true }], [{ key: 2, strict: true }])).toBeNull();
  });
});

test("percentiles are real measurements (nearest rank)", () => {
  const v = Array.from({ length: 20 }, (_, i) => i + 1);
  expect(percentile(v, 0.95)).toBe(19);
  expect(percentile(v, 0.5)).toBe(10);
  expect(percentile(v, 1)).toBe(20);
  expect(percentile([null, undefined, 3], 0.95)).toBe(3);
  expect(percentile([], 0.5)).toBeNull();
});
