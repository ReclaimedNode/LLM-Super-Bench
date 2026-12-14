import { describe, expect, test } from "bun:test";
import { newLaneState, runLane } from "../src/lane.ts";
import { combineStreams } from "../src/streams.ts";
import { summarizeCell } from "../src/sweep.ts";
import type { LaneResult } from "../src/types.ts";

/** A fetch that streams the given frames. The fake clock moves one second each time it is read, once per streamed line. */
function streamOf(frames: unknown[]): typeof fetch {
  const text = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("") + "data: [DONE]\n\n";
  return (async () => new Response(text, { status: 200 })) as unknown as typeof fetch;
}

const delta = (field: string, text: string) => ({ choices: [{ delta: { [field]: text } }] });
const lane = { label: "A", baseUrl: "http://x", model: "m" };

async function run(frames: unknown[]): Promise<LaneResult> {
  let t = -1000;
  return runLane(
    { laneId: "lane-0", lane, prompt: "x", maxTokens: 16, temperature: 0, timeoutMs: 5000, emit: () => {}, fetchImpl: streamOf(frames), now: () => (t += 1000) },
    newLaneState("lane-0", "A"),
  );
}

describe("time to first answer", () => {
  test("a model that thinks first: first word is the thinking, first answer is when the reply starts", async () => {
    const r = await run([delta("reasoning_content", "hmm"), delta("reasoning_content", " ok"), delta("content", "Yes"), delta("content", ".")]);
    expect(r.firstWordSec).toBe(1);
    expect(r.firstWordField).toBe("reasoning_content");
    expect(r.firstAnswerSec).toBe(3);
  });

  test("a model that does not think: first answer equals first word", async () => {
    const r = await run([delta("content", "Yes"), delta("content", ".")]);
    expect(r.firstAnswerSec).toBe(r.firstWordSec!);
  });

  test("only thinking: no first answer", async () => {
    const r = await run([delta("reasoning", "hmm")]);
    expect(r.firstWordSec).toBe(1);
    expect(r.firstAnswerSec).toBeNull();
  });

  test("several streams take the median, and the sweep row and CSV carry it", () => {
    const one = (fa: number | null): LaneResult => ({
      laneId: "lane-0", label: "A", model: "m", displayModel: "m", baseUrl: "http://x",
      firstResponseSec: 0.1, firstWordSec: 1, firstWordField: "reasoning_content", firstAnswerSec: fa, lastWordSec: 5,
      chunks: 10, tokens: 10, tokenSource: "usage", promptTokens: 100, cachedTokens: null, systemFingerprint: null,
      totalSec: 5, error: null, blocked: null, usageSupported: true,
    });
    const combined = combineStreams([one(2), one(4), one(3)]);
    expect(combined.firstAnswerSec).toBe(3);
    expect(combined.streams![0]!.firstAnswerSec).toBe(2);
    const [row] = summarizeCell("4k", 1, [[one(2)], [one(6)]]);
    expect(row!.firstAnswerSec).toEqual({ median: 4, min: 2, max: 6 });
  });

  test("an older result without the field still summarizes", () => {
    const old = {
      laneId: "lane-0", label: "A", model: "m", displayModel: "m", baseUrl: "http://x",
      firstResponseSec: 0.1, firstWordSec: 1, firstWordField: "content", lastWordSec: 5,
      chunks: 10, tokens: 10, tokenSource: "usage", promptTokens: 100, cachedTokens: null, systemFingerprint: null,
      totalSec: 5, error: null, blocked: null, usageSupported: true,
    } as LaneResult;
    const [row] = summarizeCell("4k", 1, [[old]]);
    expect(row!.firstAnswerSec).toBeNull();
  });
});
