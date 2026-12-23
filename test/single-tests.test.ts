import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
// @ts-expect-error plain browser module
import * as more from "../public/more-results.js";
import { listResults, readResultText, slimQuality } from "../src/runstore.ts";
import { buildTestFile, saveTestFile } from "../src/testfile.ts";
import { agentResult, parseAgentArgs, runAgentLane } from "../src/tests/agent.ts";
import { readOptions } from "../src/tests/common.ts";
import type { TestLane } from "../src/tests/common.ts";
import { ORDER_SCHEMA, checkReply, jsonResult, orderTask, runJsonLane, schemaProblem, taskPrompt } from "../src/tests/json.ts";
import { arrivals, loadResult, loadRow, parseLoadArgs, runLoadLane } from "../src/tests/load.ts";
import type { LoadSample } from "../src/tests/load.ts";
import { extra, parseRouterArgs, routerResult, runPairs } from "../src/tests/router.ts";
import type { RouterPair } from "../src/tests/router.ts";
import { drift, minutesOf, parseSoakArgs, perBucket, soakLane, soakResult } from "../src/tests/soak.ts";
import type { SoakMinute } from "../src/tests/soak.ts";
import type { RaceConfig } from "../src/types.ts";

const dir = mkdtempSync(join(tmpdir(), "slb-tests-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const config: RaceConfig = { port: 0, maxTokens: 64, temperature: 0, charsPerToken: 4, promptFile: "", requestTimeoutMs: 5000, preflightTimeoutMs: 1000, lanes: [{ label: "A", baseUrl: "http://a", model: "m" }, { label: "R", baseUrl: "http://r", model: "m" }] };
const lane = (i: number): TestLane => ({ laneId: `lane-${i}`, lane: config.lanes[i]!, engine: null });

/** A streamed reply: each piece after `gapMs`, then the server's token counts. */
function stream(pieces: string[], o: { waitMs?: number; gapMs?: number; cached?: number; tokens?: number; signal?: AbortSignal | null } = {}): Response {
  const enc = new TextEncoder();
  const data = (x: unknown) => enc.encode(`data: ${JSON.stringify(x)}\n\n`);
  return new Response(new ReadableStream({
    async start(c) {
      const gone = new Promise<void>((r) => o.signal?.addEventListener("abort", () => r(), { once: true }));
      const wait = (ms: number) => Promise.race([Bun.sleep(ms), gone]);
      await wait(o.waitMs ?? 0);
      for (const p of pieces) {
        if (o.signal?.aborted) { c.error(new DOMException("aborted", "AbortError")); return; }
        c.enqueue(data({ choices: [{ delta: { content: p } }] }));
        await wait(o.gapMs ?? 1);
      }
      if (o.signal?.aborted) { c.error(new DOMException("aborted", "AbortError")); return; }
      c.enqueue(data({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: o.tokens ?? pieces.length, prompt_tokens_details: { cached_tokens: o.cached ?? 0 } } }));
      c.close();
    },
  }));
}
const body = (init: RequestInit) => JSON.parse(String(init.body)) as Record<string, any>;
const impl = (f: (url: string, init: RequestInit) => Response | Promise<Response>) => f as unknown as typeof fetch;

describe("reading options", () => {
  test("unknown options, missing values and bad numbers are refused by name", () => {
    expect(readOptions(["--x", "1"], { y: "number" })).toMatchObject({ ok: false, error: expect.stringContaining("--x") });
    expect(readOptions(["--y"], { y: "number" })).toMatchObject({ ok: false });
    expect(readOptions(["--y", "abc"], { y: "number" })).toMatchObject({ ok: false });
    expect(readOptions(["--r", "0.5,1"], { r: "numbers" })).toEqual({ ok: true, values: { r: [0.5, 1] } });
    expect(parseAgentArgs(["--turns", "1"])).toMatchObject({ ok: false });
    expect(parseLoadArgs(["--requests", "5"])).toMatchObject({ ok: false });
    expect(parseLoadArgs(["--rates", "0"])).toMatchObject({ ok: false });
    expect(parseRouterArgs(["--direct", "A"])).toMatchObject({ ok: false });
    expect(parseRouterArgs(["--direct", "A", "--router", "a"])).toMatchObject({ ok: false });
    expect(parseSoakArgs(["--thinking", "max"])).toMatchObject({ ok: false });
    expect(parseSoakArgs([])).toMatchObject({ ok: true, minutes: 30, streams: 4, size: "4k", power: true });
  });
});

describe("agent conversation", () => {
  const args = { turns: 3, startTokens: 200, stepTokens: 50, repeats: 1, agents: 1, cold: true, maxTokens: 32 };
  test("each turn sends the whole conversation, and only the cold pass changes its first line", async () => {
    const sent: { role: string; content: string }[][] = [];
    const samples = await runAgentLane({ lane: lane(0), ready: { config }, args, fetchImpl: impl((_u, init) => { sent.push(body(init).messages); return stream(["ok ", "then"]); }) });
    expect(sent.map((m) => m.length)).toEqual([2, 4, 6, 2, 4, 6]);
    // Every cached turn starts with exactly what the turn before it sent.
    expect(sent[1]!.slice(0, 2)).toEqual(sent[0]!);
    expect(sent[2]!.slice(0, 4)).toEqual(sent[1]!);
    expect(sent[1]![2]).toEqual({ role: "assistant", content: "ok then" });
    // The cold pass: the same turns, with an opening line no cache has seen.
    expect(new Set(sent.map((m) => m[0]!.content.split("\n")[0])).size).toBe(4);
    expect(sent[5]!.slice(1)).toEqual(sent[2]!.slice(1));
    expect(samples.map((s) => `${s.pass}${s.turn}`)).toEqual(["cached1", "cached2", "cached3", "cold1", "cold2", "cold3"]);
  });
  const sample = (pass: "cached" | "cold", turn: number, firstWordSec: number | null) => ({ laneId: "lane-0", pass, repeat: 1, agent: 0, turn, firstWordSec, promptTokens: 100, cachedTokens: 90, speed: 10, error: firstWordSec === null ? "down" : null });
  const of = (cached: (number | null)[], cold: number[]) => agentResult([{ laneId: "lane-0", label: "A" }], [...cached.map((v, i) => sample("cached", i + 1, v)), ...cold.map((v, i) => sample("cold", i + 1, v))], args, true);
  test("what the cache saved, turn 1 left out because it is cold either way", () => {
    expect(of([9, 1, 1], [9, 4, 6]).summary).toEqual(["A: over turns 2 to 3 an agent waits 2.0s in total for first words with the cache, and 10.0s in total without it. The cache saves 80%."]);
  });
  test("a cache that does nothing is said", () => {
    expect(of([9, 4, 6], [9, 4, 6]).summary[0]).toContain("made little difference");
  });
  test("a turn that failed leaves no total, rather than a smaller one", () => {
    const r = of([9, null, 1], [9, 4, 6]);
    expect(r.summary).toHaveLength(1);
    expect(r.summary[0]).toContain("1 of 6 requests failed");
    expect(r.charts[1]!.series[0]!.points).toEqual([null]);
  });
});

describe("realistic load", () => {
  test("every machine gets the same arrivals, at about the rate asked for", () => {
    const a = arrivals(2, { requests: 400, sizes: ["short", "4k"], seed: 1 });
    expect(a).toEqual(arrivals(2, { requests: 400, sizes: ["short", "4k"], seed: 1 }));
    expect(a[0]!.atSec).toBe(0);
    expect(400 / a.at(-1)!.atSec).toBeGreaterThan(1.7);
    expect(400 / a.at(-1)!.atSec).toBeLessThan(2.3);
    expect(new Set(a.map((x) => x.size)).size).toBe(2);
  });
  test("requests go out on time, whatever is still running", async () => {
    const args = { rates: [200], requests: 20, sizes: ["short" as const], target: 1, maxTokens: 16, seed: 1 };
    const samples = await runLoadLane({ lane: lane(0), ready: { config }, args, rate: 200, sourceText: "", fetchImpl: impl(() => stream(["a", "b"], { waitMs: 300 })) });
    expect(samples).toHaveLength(20);
    expect(Math.max(...samples.map((s) => s.inHand))).toBe(19);
    expect(samples.at(-1)!.sentSec).toBeLessThan(0.3);
  });
  const row = (rate: number, waits: (number | null)[]): LoadSample[] => waits.map((w, i) => ({ laneId: "lane-0", rate, i, size: "short", sentSec: i, inHand: 0, firstWordSec: w, totalSec: w, tokens: 1, error: w === null ? "down" : null }));
  test("the slowest 5%, and a failed request is a late one", () => {
    const r = loadRow("lane-0", 1, row(1, [...Array.from({ length: 18 }, () => 0.5), 3, null]), 1)!;
    expect(r).toMatchObject({ sent: 20, failed: 1, p50: 0.5, p95: 3, good: 18 });
  });
  test("the limit is the last rate before the first miss, so a lucky faster stretch does not count", () => {
    const good = Array.from({ length: 20 }, () => 0.1);
    const bad = Array.from({ length: 20 }, () => 9);
    const args = { rates: [1, 2, 4], requests: 20, sizes: ["short" as const], target: 1, maxTokens: 16, seed: 1 };
    expect(loadResult([{ laneId: "lane-0", label: "A" }], [...row(1, good), ...row(2, bad), ...row(4, good)], args, true).summary[0]).toEndWith("up to 1 requests per second.");
    expect(loadResult([{ laneId: "lane-0", label: "A" }], [...row(1, good), ...row(2, good), ...row(4, good)], args, true).summary[0]).toContain("at least that");
    expect(loadResult([{ laneId: "lane-0", label: "A" }], row(1, bad), args, true).summary[0]).toContain("did not manage");
  });
});

describe("JSON output", () => {
  const answer = orderTask(3).answer;
  test("every task's right answer fits the schema, and its note says all of it", () => {
    for (let n = 0; n < 200; n++) {
      const { note, answer: a } = orderTask(n);
      expect(schemaProblem(a, ORDER_SCHEMA)).toBeNull();
      expect(checkReply(JSON.stringify(a), a)).toMatchObject({ json: true, fits: true, right: true, problem: null });
      for (const x of [a.customer, String(a.order_id), a.gate_code ?? "did not give", ...a.items.map((i) => i.name)]) expect(note).toContain(x);
      expect(new Date(`${/Deliver it on (.+?)\. /.exec(note)![1]} UTC`).toISOString().slice(0, 10)).toBe(a.delivery_date);
    }
  });
  test("what is wrong with a reply is named", () => {
    expect(checkReply("Sure! {}", answer)).toMatchObject({ json: false, problem: "not JSON" });
    expect(checkReply("", answer).problem).toBe("empty reply");
    expect(checkReply("```json\n" + JSON.stringify(answer) + "\n```", answer)).toMatchObject({ json: false, fenced: true, fits: false });
    expect(checkReply(JSON.stringify({ ...answer, order_id: String(answer.order_id) }), answer).problem).toBe("reply.order_id: expected integer, got string");
    expect(checkReply(JSON.stringify({ ...answer, extra: 1 }), answer).problem).toContain("not in the schema");
    expect(checkReply(JSON.stringify({ ...answer, delivery_date: "March 5" }), answer).problem).toContain("not in the form");
    expect(checkReply(JSON.stringify({ ...answer, items: [] }), answer).problem).toContain("at least 1");
    expect(checkReply(JSON.stringify({ ...answer, total_usd: 1 }), answer)).toMatchObject({ fits: true, right: false, problem: "wrong total_usd" });
    expect(checkReply(JSON.stringify({ ...answer, items: [...answer.items].reverse() }), answer).right).toBe(true);
    expect(schemaProblem({ toString: 1 }, { type: "object", properties: {}, additionalProperties: false })).toContain("toString");
  });
  const run = (f: Parameters<typeof impl>[0], tasks = 2) => runJsonLane({ lane: lane(0), ready: { config }, tasks, maxTokens: 64, fetchImpl: impl(f) });
  const replyTo = (init: RequestInit) => { for (let n = 0; n < 5; n++) if (body(init).messages[0].content.includes(orderTask(n).note)) return JSON.stringify(orderTask(n).answer); return null; };
  test("a server that takes a schema and ignores it is found out", async () => {
    const r = await run((_u, init) => stream([replyTo(init) ?? "A warehouse is a building."]));
    expect(r.enforced).toBe("no");
    expect(jsonResult([{ laneId: "lane-0", label: "A", enforced: r.enforced }], r.samples, true).summary.join(" ")).toContain("did not enforce it");
  });
  test("one that enforces it answers even plain-words questions in JSON, and both ways get the same tasks", async () => {
    const r = await run((_u, init) => stream([replyTo(init) ?? JSON.stringify(answer)]));
    expect(r.enforced).toBe("yes");
    expect(r.samples.map((s) => `${s.task}${s.mode}`)).toEqual(["0asked", "0enforced", "1enforced", "1asked"]);
    expect(r.samples.every((s) => s.right)).toBe(true);
  });
  test("one that refuses a schema is asked the other way only", async () => {
    const r = await run((_u, init) => (body(init).response_format ? new Response("no", { status: 400 }) : stream([replyTo(init) ?? "x"])));
    expect(r.enforced).toBe("refused");
    expect(r.samples.map((s) => s.mode)).toEqual(["asked", "asked"]);
  });
  test("the prompt holds the schema, so being asked is a fair try", () => {
    expect(taskPrompt(0, "x")).toContain(JSON.stringify(ORDER_SCHEMA));
  });
});

describe("router overhead", () => {
  const leg = (firstWordSec: number | null, speed = 10) => ({ firstWordSec, totalSec: firstWordSec, speed, unit: "tokens/sec", error: firstWordSec === null ? "down" : null });
  test("the two take turns at going first, each with a prompt of its own", async () => {
    const order: string[] = [];
    const prompts = new Set<string>();
    const pairs = await runPairs({ direct: lane(0), router: lane(1), ready: { config }, sizes: ["short"], pairs: 4, maxTokens: 16, sourceText: "", fetchImpl: impl((u, init) => { order.push(u[7]!); prompts.add(body(init).messages[0].content); return stream(["a", "b"], { waitMs: u.startsWith("http://r") ? 20 : 0 }); }) });
    expect(order.join("")).toBe("ar" + "arra" + "arra");
    expect(prompts.size).toBe(10);
    expect(extra(pairs, (l) => l.firstWordSec)!.value).toBeGreaterThan(0.01);
  });
  test("a difference is taken within a pair, so a slow spell on the server cancels out", () => {
    const pairs: RouterPair[] = [0.1, 5, 0.1, 9, 0.1].map((w, pair) => ({ size: "short", pair, direct: leg(w), router: leg(w + 0.012) }));
    expect(extra(pairs, (l) => l.firstWordSec)!.value).toBeCloseTo(0.012, 9);
    expect(routerResult("A", "R", ["short"], pairs, true).summary[0]).toStartWith("At short, R adds 12.0 ms to the first word");
  });
  test("an effect lost in the wobble is not reported as one", () => {
    const pairs: RouterPair[] = [-0.03, 0.04, 0.01, -0.02, 0.03].map((d, pair) => ({ size: "short", pair, direct: leg(0.1), router: leg(0.1 + d) }));
    expect(routerResult("A", "R", ["short"], pairs, true).summary[0]).toContain("too small to tell");
  });
  test("a failed half leaves the pair out", () => {
    expect(extra([{ size: "short", pair: 0, direct: leg(0.1), router: leg(null) }], (l) => l.firstWordSec)).toBeNull();
  });
});

describe("soak", () => {
  test("a reply's tokens land in the minutes they were written in", () => {
    const r = { pieces: [1, 59, 61, 119], tokens: 8, firstWordSec: 1, startedSec: 0, error: null };
    expect(perBucket([r], 60, 2)).toEqual([4, 4]);
    expect(perBucket([{ ...r, tokens: null }], 60, 3)).toEqual([2, 2, 0]);
  });
  const minute = (rate: number, tempC: number | null = null): SoakMinute => ({ rate, watts: 300, tempC, clockMhz: null, hotSamples: 0, samples: 60 });
  test("the first minutes against the last, without the very first", () => {
    const d = drift([minute(5), ...Array.from({ length: 5 }, () => minute(100)), ...Array.from({ length: 10 }, () => minute(95)), ...Array.from({ length: 5 }, () => minute(80))])!;
    expect(d).toMatchObject({ early: 100, late: 80, over: 5 });
    expect(d.change).toBeCloseTo(-0.2, 10);
    expect(drift([minute(1), minute(1), minute(1)])).toBeNull();
  });
  const runOf = (minutes: SoakMinute[], more = {}) => ({ laneId: "lane-0", label: "A", minutes, unit: "tokens/sec" as const, replies: 9, failed: 0, gaveUp: false, firstError: null, ...more });
  test("a slowdown is said with both speeds, and energy per token comes from measured watts", () => {
    const r = soakResult([runOf([minute(100), minute(100, 60), minute(100, 80), minute(80, 88)])], 60, true);
    expect(r.summary[0]).toBe("A slowed down by 20%: 100.0 tokens/sec early on, 80.0 at the end (the middle of 1 minute each).");
    expect(r.summary[1]).toContain("88 C");
    expect(r.tables[0]!.rows[0]![6]).toBe((300 / (280 / 3)).toFixed(2));
    expect(r.charts.map((c) => c.title)).toEqual(["Speed, minute by minute", "GPU temperature", "GPU power"]);
  });
  test("a machine that stopped answering is a failure, not a slowdown", () => {
    const r = soakResult([runOf([minute(100), minute(100), minute(0), minute(0)], { gaveUp: true, failed: 10, firstError: "HTTP 500" })], 60, true);
    expect(r.summary[0]).toContain("stopped answering");
    expect(r.summary.join(" ")).not.toContain("slowed");
  });
  test("streams run without a break until the time is up, and the cut-off ones still count", async () => {
    const r = await soakLane({ lane: lane(0), ready: { config }, size: "short", streams: 2, maxTokens: 16, seconds: 0.5, sourceText: "", fetchImpl: impl((_u, init) => stream(["a", "b", "c", "d"], { gapMs: 30, tokens: 8, signal: init.signal })) });
    expect(r.gaveUp).toBe(false);
    expect(r.replies.length).toBeGreaterThan(4);
    expect(r.replies.every((x) => x.error === null)).toBe(true);
    // Two tokens a piece, the cut-off replies included.
    for (const x of r.replies) expect(x.tokens).toBeCloseTo(x.pieces.length * 2, 6);
    expect(minutesOf(r.replies, [], 0.25, 2)[1]!.rate).toBeGreaterThan(0);
  });
  test("a dead machine is given up on instead of being asked forever", async () => {
    let n = 0;
    const r = await soakLane({ lane: lane(0), ready: { config }, size: "short", streams: 1, maxTokens: 16, seconds: 30, retryMs: 0, sourceText: "", fetchImpl: impl(() => { n++; return new Response("x", { status: 500 }); }) });
    expect(r.gaveUp).toBe(true);
    expect(n).toBe(10);
  });
});

describe("saved files, the list and the page", () => {
  const result = loadResult([{ laneId: "lane-0", label: "A" }], [{ laneId: "lane-0", rate: 1, i: 0, size: "short", sentSec: 0, inHand: 0, firstWordSec: 0.2, totalSec: 1, tokens: 5, error: null }], { rates: [1], requests: 20, sizes: ["short"], target: 1, maxTokens: 16, seed: 1 }, true);
  const file = buildTestFile({ kind: "load", title: "Realistic load", config, laneIds: ["lane-0"], setups: {}, settings: { seed: 1 }, result, now: new Date("2026-12-17T10:00:00Z") });
  const quality = {
    format: "llm-super-bench-quality", version: 1, createdAt: "2026-12-17T11:00:00.000Z", benchmark: { id: "gsm8k", name: "GSM8K", questions: 40 }, settings: { maxTokens: 64, thinking: "off", temperature: 0 }, options: { "job:lane-0": "results/secret", "score:lane-0": 80 },
    machines: [0.9, 0.4].map((share, m) => ({ id: `lane-${m}`, label: `M${m}`, model: "m", setup: null, result: { errors: 0, truncated: 0, thinkingOnly: 0, byRule: {}, cost: { streams: 1, medianTokens: 5, tokensPerRight: 10, secPerRight: 1, busySec: 3, tokens: 50 }, outcomes: Array.from({ length: 40 }, (_, i) => ({ key: i, strict: i < share * 40, loose: true, error: null, response: "a long answer", detail: "x" })) } })),
  };
  test("a test file holds no address, and is listed with quality files, newest first", async () => {
    const name = await saveTestFile(file, dir);
    expect(readFileSync(join(dir, name), "utf8")).not.toContain("http://");
    writeFileSync(join(dir, "quality-2026-12-17T11-00-00-000Z.json"), JSON.stringify(quality));
    writeFileSync(join(dir, "quality-2026-12-17T12-00-00-000Z.json"), "{ not json");
    writeFileSync(join(dir, "quality-2026-12-17T12-00-00-000Z.partial.jsonl"), "{}");
    const list = await listResults(dir);
    expect(list.map((r) => [r.kind, r.title])).toEqual([["quality", "GSM8K (40): M0, M1"], ["load", "Realistic load: A"]]);
    expect(JSON.parse((await readResultText(name, dir))!).kind).toBe("load");
    for (const bad of ["../package.json", "quality-2026-12-17T12-00-00-000Z.partial.jsonl", "runs.jsonl"]) expect(await readResultText(bad, dir)).toBeNull();
  });
  test("the page is sent which answers were right, not what they said", () => {
    const slim = JSON.stringify(slimQuality(quality));
    expect(slim).not.toContain("a long answer");
    expect(slim).not.toContain("results/secret");
    expect(slim).toContain('"score:lane-0":80');
  });
  test("quality files of one test are drawn together with their ranges and a comparison", () => {
    const f = more.readResultFile(JSON.parse(JSON.stringify(slimQuality(quality))));
    expect(f.ok).toBe(true);
    const [g, ...rest] = more.resultGroups([{ name: "x", file: f.file }, { name: "y", file: f.file }]);
    expect(rest).toEqual([]);
    expect(g.figures.map((x: { title: string }) => x.title)).toEqual(["GSM8K score", "GSM8K tokens per right answer", "GSM8K seconds per right answer"]);
    expect(g.tables[0].rows).toHaveLength(4);
    expect(g.sentences[0]).toContain("M0 (x) is ahead by 50.0 points");
  });
  test("a file from someone else is data, never markup", () => {
    const evil = JSON.parse(JSON.stringify(file).replaceAll("Slowest 5%", "<img src=x onerror=alert(1)>"));
    const f = more.readResultFile(evil);
    const [g] = more.resultGroups([{ name: "<b>", file: f.file }]);
    expect(g.figures.map((x: { svg: string }) => x.svg).join("")).not.toContain("<img");
    for (const junk of [null, 5, {}, { format: "llm-super-bench-test", version: 1 }, { format: "llm-super-bench-quality", version: 1, machines: [null, { result: 3 }] }, { format: "llm-super-bench-test", version: 9 }]) expect(more.readResultFile(junk).ok).toBe(false);
  });
});

describe("scripts/head-to-head.sh", () => {
  const script = resolve(import.meta.dir, "../scripts/head-to-head.sh");
  test("no list that can be empty is opened bare: bash 3.2, which macOS ships, stops the script there", () => {
    const code = readFileSync(script, "utf8").split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
    const bare = [...code.replace(/\$\{(\w+)\[@\]\+"\$\{\1\[@\]\}"\}/g, "").matchAll(/\$\{(\w+)\[@\]\}/g)].map((m) => m[1]);
    // PARTS is given its default when empty.
    expect([...new Set(bare)]).toEqual(["PARTS"]);
  });
  const run = (parts: string[], env: Record<string, string> = {}) => {
    const bin = mkdtempSync(join(dir, "bin-"));
    writeFileSync(join(bin, "bun"), '#!/bin/sh\necho "BUN $*"\n');
    chmodSync(join(bin, "bun"), 0o755);
    const { RACE_CONFIG: _c, MACHINES: _m, ...rest } = process.env;
    const r = Bun.spawnSync(["bash", script, ...parts], { env: { ...rest, ...env, PATH: `${bin}:${process.env.PATH}` } as Record<string, string> });
    return { code: r.exitCode, bun: r.stdout.toString().split("\n").filter((l) => l.startsWith("BUN ")) };
  };
  test("the new parts run when named, with and without MACHINES", () => {
    const all = run(["text", "agent", "load", "json", "soak"], { MACHINES: "Mac Studio", SOAK_MINUTES: "5" });
    expect(all.code).toBe(0);
    expect(all.bun).toHaveLength(5);
    expect(all.bun.every((l) => l.endsWith("--machines Mac Studio"))).toBe(true);
    expect(all.bun[4]).toContain("soak --minutes 5 --thinking off");
    const plain = run(["agent"]);
    expect(plain.bun).toEqual(["BUN run agent --thinking off"]);
  });
});
