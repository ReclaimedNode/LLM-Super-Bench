import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PROJECT_ROOT, loadConfig } from "../src/config.ts";
import { RECORD_FORMAT, appendOnlyProblems, busyCount, commandFor, compareStep, figuresOf, filesSince, inputsOf, loadSteps, missingFor, pinnedConfig, repeated, setupDifferences, statusOf, stepTable } from "../src/methodology.ts";
import type { Step, StepFile } from "../src/methodology.ts";
import { parseQualityArgs } from "../src/quality/cli.ts";
import { parseTbenchArgs } from "../src/quality/tbench.ts";
import { parseToolEvalArgs } from "../src/quality/tooleval.ts";
import { parseSweepRequest } from "../src/sweep.ts";
import { parseSweepArgs } from "../src/sweepcli.ts";
import { parseAgentArgs } from "../src/tests/agent.ts";
import { parseJsonArgs } from "../src/tests/json.ts";
import { parseLoadArgs } from "../src/tests/load.ts";
import { parseRouterArgs } from "../src/tests/router.ts";
import { parseSoakArgs } from "../src/tests/soak.ts";

const file = await loadSteps();
const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: PROJECT_ROOT, stderr: "ignore" });

describe("the methodology's steps", () => {
  test("no step that was ever in Git has changed, moved or gone", () => {
    // Every commit that touched the list, not just the last one: a change spread over two commits is still a change.
    const log = git("log", "--format=%H", "--", "methodology/steps.json");
    const commits = log.exitCode === 0 ? log.stdout.toString().trim().split("\n").filter(Boolean) : [];
    for (const c of commits) {
      const old = git("show", `${c}:methodology/steps.json`);
      if (old.exitCode !== 0) continue;
      expect({ commit: c.slice(0, 7), problems: appendOnlyProblems(JSON.parse(old.stdout.toString()) as StepFile, file) }).toEqual({ commit: c.slice(0, 7), problems: [] });
    }
  });
  test("adding at the end is the only change allowed", () => {
    const extra: Step = { ...file.steps[0]!, id: "M99" };
    const now = (steps: Step[]) => appendOnlyProblems(file, { ...file, steps });
    expect(now([...file.steps, extra])).toEqual([]);
    expect(now(file.steps.slice(0, -1))).toEqual([`${file.steps.at(-1)!.id} is gone`]);
    expect(now(file.steps.map((s, i) => (i === 2 ? { ...s, tolerancePct: 50 } : s)))).toEqual(["M03 changed"]);
    expect(now([extra, ...file.steps]).length).toBe(file.steps.length);
    expect(appendOnlyProblems(file, { ...file, pinned: { ...file.pinned, temperature: 1 } })).toHaveLength(1);
  });
  test("they are numbered in order, with no gap and no repeat", () => {
    expect(file.steps.map((s) => s.id)).toEqual(file.steps.map((_, i) => `M${String(i + 1).padStart(2, "0")}`));
    const dates = file.steps.map((s) => s.added);
    expect([...dates].sort()).toEqual(dates);
  });
  test("each one still sends exactly what it was defined to send", async () => {
    const text = readFileSync(resolve(PROJECT_ROOT, file.pinned.promptFile), "utf8");
    for (const s of file.steps) expect(`${s.id} ${await inputsOf(s, file.pinned, text)}`).toBe(`${s.id} ${s.inputs}`);
  }, 30_000);
  test("every command is one its tool accepts", () => {
    const ok: Record<string, (a: string[]) => { ok: boolean }> = { sweep: parseSweepArgs, quality: parseQualityArgs, agent: parseAgentArgs, load: parseLoadArgs, jsontest: parseJsonArgs, soak: parseSoakArgs, router: parseRouterArgs, tooleval: parseToolEvalArgs, tbench: parseTbenchArgs };
    for (const s of file.steps) {
      const [kind, ...args] = commandFor(s, { machine: "A", router: "R" });
      expect({ id: s.id, ...ok[kind!]!(args) }).toMatchObject({ id: s.id, ok: true });
      if (kind !== "sweep") continue;
      const p = parseSweepArgs(args) as { args: Record<string, unknown> };
      expect(parseSweepRequest({ ...p.args, lanes: ["lane-0"], machines: undefined }, { laneIds: ["lane-0"], maxConcurrency: file.pinned.maxConcurrency })).toMatchObject({ ok: true });
    }
  });
  test("METHODOLOGY.md shows every step as it is", () => {
    const doc = readFileSync(resolve(PROJECT_ROOT, "METHODOLOGY.md"), "utf8");
    for (const part of stepTable(file).split("\n\n### ")) expect(doc).toContain(part);
  });
});

describe("getting ready", () => {
  test("the pinned settings win over the saved ones, and the machines stay as they are", async () => {
    const { config } = await loadConfig();
    const p = pinnedConfig({ ...config, temperature: 1, topP: 0.5, thinking: "high", charsPerToken: 3, password: "x" }, file.pinned);
    expect(p).toMatchObject({ temperature: 0, thinking: "off", charsPerToken: 4, promptFile: "prompts/on-liberty-mill.txt" });
    expect(p).not.toHaveProperty("topP");
    expect(p).not.toHaveProperty("password");
    expect(p.lanes).toEqual(config.lanes);
  });
  const answer = (routes: Record<string, string>) => (async (u: string) => { const p = new URL(u).pathname; return routes[p] ? new Response(routes[p]) : new Response("", { status: 404 }); }) as unknown as typeof fetch;
  test("a busy server is seen, and one that does not say is not called idle", async () => {
    const lane = { baseUrl: "http://a" };
    expect(await busyCount(lane, answer({ "/metrics": 'vllm:num_requests_running{engine="0",model_name="m"} 2.0\nvllm:num_requests_waiting{engine="0"} 1.0\n' }))).toBe(3);
    expect(await busyCount(lane, answer({ "/metrics": "vllm:num_requests_running 0\n" }))).toBe(0);
    expect(await busyCount(lane, answer({ "/slots": '[{"is_processing":true},{"is_processing":false}]' }))).toBe(1);
    expect(await busyCount(lane, answer({ "/metrics": "# TYPE tensorfold:requests_running gauge\ntensorfold:requests_running 4\ntensorfold:requests_waiting 12\ntensorfold:generation_tokens_running 478\n" }))).toBe(16);
    expect(await busyCount(lane, answer({ "/metrics": "tensorfold:requests_running 0\ntensorfold:requests_waiting 0\n" }))).toBe(0);
    expect(await busyCount(lane, answer({}))).toBeNull();
  });
  test("what is missing is named with how to get it", () => {
    const none = { file: () => false, program: () => false, router: false };
    const step = (id: string) => file.steps.find((s) => s.id === id)!;
    expect(missingFor(step("M08"), none)).toEqual(["M08 needs its questions: press DOWNLOAD under TESTS on the page, or run bun run quality:fetch gsm8k"]);
    expect(missingFor(step("M18"), none)[0]).toContain("--router");
    expect(missingFor(step("M01"), none)).toEqual([]);
  });
  test("a step with unanswered questions or no result is not done", () => {
    expect(statusOf({ exit: 0, stopped: false, files: ["a.json"] })).toBe("done");
    expect(statusOf({ exit: 0, stopped: false, files: ["a.json"], partial: "p" })).toBe("gaps");
    expect(statusOf({ exit: 0, stopped: false, files: [] })).toBe("failed");
    expect(statusOf({ exit: 1, stopped: false, files: ["a.json"] })).toBe("failed");
    expect(statusOf({ exit: 130, stopped: true, files: [], partial: "p" })).toBe("stopped");
    expect(filesSince(new Map([["a.json", 1], ["b.json", 1]]), new Map([["a.json", 1], ["b.json", 2], ["c.partial.jsonl", 2]]))).toEqual({ files: ["b.json"], partial: "c.partial.jsonl" });
  });
});

describe("did it repeat?", () => {
  const step = (tolerancePct: number): Step => ({ ...file.steps[0]!, tolerancePct });
  const row = (speed: number, firstWord: number) => ({ format: "llm-super-bench-run", rows: [{ preset: "4k", concurrency: 1, speedUnit: "tokens/sec", speed: { median: speed }, firstWordSec: { median: firstWord }, throughput: null }] });
  test("speed is held to the tolerance, and a wait may wobble by 50 ms", () => {
    expect(figuresOf(row(100, 0.02))).toHaveLength(2);
    expect(compareStep(step(5), [row(100, 0.02)], [row(104, 0.06)])).toMatchObject({ ok: true, figures: 2 });
    const c = compareStep(step(5), [row(100, 1)], [row(90, 1.2)]);
    expect(c.ok).toBe(false);
    expect(c.outside).toEqual(["4k, 1 stream(s): first word: 1.00 then 1.20 seconds (+20.0%)", "4k, 1 stream(s): speed: 100.0 then 90.0 tokens/sec (-10.0%)"]);
    expect(repeated({ name: "", unit: "tokens/sec", value: 10 }, { name: "", unit: "chunks/sec", value: 10 }, 5)).toBe(false);
  });
  test("a figure only one run has is not a repeat, and neither is nothing at all", () => {
    expect(compareStep(step(5), [row(100, 1)], [{ ...row(100, 1), rows: [] }])).toMatchObject({ ok: false, note: "nothing in common to compare" });
    expect(compareStep(step(5), [], []).ok).toBe(false);
  });
  test("a chart's figures are set side by side whatever the machine is called", () => {
    const t = (label: string, value: number) => ({ format: "llm-super-bench-test", kind: "agent", machines: [{ label }], tables: [], charts: [{ title: "Wait", unit: "seconds", xTitle: "turn", xLabels: ["1"], series: [{ label: `${label}, cached`, points: [{ value }] }] }, { title: "GPU power", unit: "watts", series: [{ label, points: [{ value: 5 }] }] }] });
    expect(figuresOf(t("A", 1))).toEqual([{ name: "Wait, it, cached, turn 1", unit: "seconds", value: 1 }]);
    expect(compareStep(step(5), [t("A", 1)], [t("B", 1.01)])).toMatchObject({ ok: true, figures: 1 });
  });
  test("scores are judged question by question", () => {
    const q = (right: (i: number) => boolean) => ({ format: "llm-super-bench-quality", benchmark: { id: "gsm8k" }, machines: [{ label: "A", result: { outcomes: Array.from({ length: 200 }, (_, i) => ({ key: i, strict: right(i) })) } }] });
    expect(compareStep(step(5), [q((i) => i < 160)], [q((i) => i < 157)]).ok).toBe(true);
    expect(compareStep(step(5), [q((i) => i < 160)], [q((i) => i < 130)]).ok).toBe(false);
  });
  test("a changed flag in the notes is a different setup", () => {
    const r = { model: "m", setup: { engine: "vLLM", notes: "-c 1" } as never, requestFields: "x" };
    expect(setupDifferences(r, r)).toEqual([]);
    expect(setupDifferences(r, { ...r, setup: { engine: "vLLM", notes: "-c 2" } as never, requestFields: "y" })).toEqual(["notes -c 1 / -c 2", "the machine's extra request fields"]);
    expect(RECORD_FORMAT).toBe("llm-super-bench-methodology");
  });
});
