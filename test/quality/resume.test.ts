import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildQualityFile, comparisonLines, formatCost, laneLevels, parseQualityArgs, parseResume } from "../../src/quality/cli.ts";
import { PARTIAL_FORMAT, PartialFile, findPartial, fingerprintDiff, loadPartial, questionsHash, readPartial } from "../../src/quality/partial.ts";
import type { PartialHeader } from "../../src/quality/partial.ts";
import { oneRule } from "../../src/quality/suite.ts";
import type { Question } from "../../src/quality/suite.ts";
import { SUITES } from "../../src/quality/suites.ts";
import { costOf, runQuality } from "../../src/quality/runner.ts";
import type { QuestionOutcome } from "../../src/quality/runner.ts";
import { extraBodyFor } from "../../src/settings.ts";
import type { LaneConfig, RaceConfig } from "../../src/types.ts";

const dir = mkdtempSync(join(tmpdir(), "slb-resume-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const lane: LaneConfig = { label: "A", baseUrl: "http://a", model: "m" };
const questions: Question[] = Array.from({ length: 6 }, (_, i) => ({ key: i, prompt: `Q${i}`, check: (r: string) => oneRule(i, "x", r === "yes", r === "yes", r === "") }));
const reply = (content: string, completion_tokens?: number) => Response.json({ choices: [{ message: { content }, finish_reason: "stop" }], ...(completion_tokens !== undefined ? { usage: { completion_tokens, prompt_tokens: 9 } } : {}) });
const header: PartialHeader = { format: PARTIAL_FORMAT, version: 1, createdAt: "2026-12-17T10:00:00.000Z", argv: ["--suite", "gsm8k"], fingerprint: { test: "gsm8k", questions: "h", "reply limit": 64, machines: "[]", "request settings": "r", judge: "", options: "{}" } };

describe("finishing a stopped run", () => {
  test("answers are on disk as they arrive, and a resume asks only what is missing", async () => {
    const file = await PartialFile.create(dir, header);
    const stop = new AbortController();
    const asked: string[] = [];
    let failures = 0;
    const fetchImpl = (async (_u: string, init: RequestInit) => {
      const q = JSON.parse(String(init.body)).messages[0].content as string;
      asked.push(q);
      if (q === "Q1" && failures++ === 0) return new Response("down", { status: 500 });
      return reply("yes", 10);
    }) as unknown as typeof fetch;
    await runQuality({
      lanes: [{ laneId: "lane-0", lane }], questions, maxTokens: 64, streams: 1, timeoutMs: 1000, fetchImpl, signal: stop.signal,
      onOutcome: (l, i, o, b) => { file.add(l, i, o, b + 1); if (i === 3) stop.abort(); },
    });
    const half = (await loadPartial(file.path))!;
    expect(half.kept).toBe(3);
    expect(half.retry).toBe(1); // Q1 got no reply: asked again, not kept as wrong.
    asked.length = 0;
    file.startSession();
    const done = await runQuality({ lanes: [{ laneId: "lane-0", lane }], questions, maxTokens: 64, streams: 1, timeoutMs: 1000, fetchImpl, done: half.done, earlierBusySec: half.busySec, onOutcome: (l, i, o, b) => file.add(l, i, o, b) });
    expect(asked).toEqual(["Q1", "Q4", "Q5"]);
    expect(done[0]!.score.promptStrict).toBe(1);
    expect(done[0]!.outcomes.map((o) => o.key)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(done[0]!.cost!.busySec).toBeGreaterThanOrEqual(1);
    expect((await loadPartial(file.path))!).toMatchObject({ kept: 6, retry: 0 });
    expect(await findPartial(dir, null)).toBe(file.path);
    await file.remove();
    expect(await findPartial(dir, null)).toBeNull();
  });
  test("an answer cut off by the stop is not saved as a wrong one", async () => {
    const stop = new AbortController();
    const saved: number[] = [];
    const fetchImpl = ((_u: string, init: RequestInit) => new Promise((_r, reject) => { init.signal!.addEventListener("abort", () => reject(new DOMException("x", "AbortError"))); setTimeout(() => stop.abort(), 5); })) as unknown as typeof fetch;
    await runQuality({ lanes: [{ laneId: "lane-0", lane }], questions, maxTokens: 64, streams: 2, timeoutMs: 1000, fetchImpl, signal: stop.signal, onOutcome: (_l, i) => saved.push(i) });
    expect(saved).toEqual([]);
  });
  test("a line cut short by a crash is skipped, and sessions' seconds add up", () => {
    const o = JSON.stringify({ key: 0, strict: true, loose: true, rules: [], empty: false, truncated: false, thinkingOnly: false, error: null, response: "" });
    const text = [JSON.stringify(header), `{"l":"lane-0","i":0,"b":4,"o":${o}}`, `{"l":"lane-0","i":1,"b":9,"o":{"key":`, '{"session":"x"}', `{"l":"lane-0","i":1,"b":2.5,"o":${o}}`].join("\n");
    const p = readPartial(text)!;
    expect(p.kept).toBe(2);
    expect(p.busySec["lane-0"]).toBe(6.5);
    expect(readPartial("{}\n")).toBeNull();
    expect(readPartial("")).toBeNull();
  });
  test("a run whose questions or settings changed is not finished", () => {
    expect(fingerprintDiff(header.fingerprint, { ...header.fingerprint, "reply limit": 128, judge: "x" })).toEqual(["reply limit", "judge"]);
    expect(questionsHash(questions)).not.toBe(questionsHash(questions.slice(1)));
  });
  test("--resume stands alone", () => {
    expect(parseResume(["--suite", "gsm8k"])).toEqual({ resume: false });
    expect(parseResume(["--resume"])).toEqual({ resume: true, file: null });
    expect(parseResume(["--resume", "results/x.partial.jsonl"])).toEqual({ resume: true, file: "results/x.partial.jsonl" });
    expect(parseResume(["--resume", "--limit", "5"])).toHaveProperty("error");
  });
});

const outcome = (strict: boolean, tokens: number | null, error: string | null = null): QuestionOutcome => ({ key: Math.random(), strict, loose: strict, rules: [], empty: false, truncated: false, thinkingOnly: false, error, response: "", tokens, sec: 1 });

describe("what a right answer costs", () => {
  test("wrong answers are paid for too", () => {
    const c = costOf([outcome(true, 100), outcome(false, 300), outcome(true, 200)], 30, 4)!;
    expect(c).toEqual({ busySec: 30, streams: 4, tokens: 600, medianTokens: 200, tokensPerRight: 300, secPerRight: 15 });
  });
  test("a server that did not count every reply has no token cost, rather than a low one", () => {
    const c = costOf([outcome(true, 100), outcome(true, null)], 10, 1)!;
    expect(c.tokens).toBeNull();
    expect(c.tokensPerRight).toBeNull();
    expect(c.secPerRight).toBe(5);
  });
  test("none right is no cost per right answer, not a zero", () => {
    expect(costOf([outcome(false, 10)], 1, 1)).toMatchObject({ tokensPerRight: null, secPerRight: null });
  });
  test("questions asked at once are not counted twice in the busy time", async () => {
    let t = 0;
    const fetchImpl = (async () => { t += 10; return reply("yes", 1); }) as unknown as typeof fetch;
    const [r] = await runQuality({ lanes: [{ laneId: "lane-0", lane }], questions, maxTokens: 64, streams: 6, timeoutMs: 1000, fetchImpl, now: () => t });
    expect(r!.cost!.busySec).toBeLessThanOrEqual(0.06);
  });
});

describe("several thinking settings in one run", () => {
  test("off,low,high is read, and each setting becomes a machine of its own", () => {
    const p = parseQualityArgs(["--thinking", "off,low,high"]);
    expect(p).toMatchObject({ ok: true, args: { thinking: "off", levels: ["off", "low", "high"] } });
    expect(parseQualityArgs(["--thinking", "low"])).not.toHaveProperty("args.levels");
    expect(parseQualityArgs(["--thinking", "off,max"])).toMatchObject({ ok: false });
    const config = { lanes: [lane, { ...lane, label: "B" }] } as unknown as RaceConfig;
    const l = laneLevels(config, ["lane-1"], ["off", "high"]);
    expect(l.config.lanes.map((x) => x.label)).toEqual(["B (thinking off)", "B (thinking high)"]);
    expect(l.groups).toEqual([["lane-0"], ["lane-1"]]);
  });
  test("high asks for the most reasoning, in the form each engine reads", () => {
    expect(extraBodyFor({}, "high")).toEqual({ chat_template_kwargs: { enable_thinking: true, reasoning_effort: "high" } });
    expect(extraBodyFor({}, "high", "Ollama")).toEqual({ reasoning_effort: "high" });
  });
  test("the file says which machine had which setting, and the summary compares them", async () => {
    const config = { lanes: [{ ...lane, label: "A (thinking off)" }, { ...lane, label: "A (thinking high)" }] } as unknown as RaceConfig;
    const fetchImpl = (async (_u: string, init: RequestInit) => reply(JSON.parse(String(init.body)).hard ? "yes" : "no", 5)) as unknown as typeof fetch;
    const results = await runQuality({ lanes: [{ laneId: "lane-0", lane }, { laneId: "lane-1", lane, extraBody: { hard: true } }], questions, maxTokens: 64, streams: 1, timeoutMs: 1000, fetchImpl });
    const file = buildQualityFile({ suite: SUITES.gsm8k, config, setups: {}, results, questions: 6, maxTokens: 64, thinking: "mixed", laneThinking: ["off", "high"] });
    expect(file.machines.map((m) => m.thinking)).toEqual(["off", "high"]);
    expect(comparisonLines(file)[0]).toContain("A (thinking high) is ahead by 100.0 points");
    expect(formatCost(file)).toContain("TOKENS PER RIGHT ANSWER");
  });
});
