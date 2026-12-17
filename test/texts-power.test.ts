import { afterEach, describe, expect, test } from "bun:test";
import type { Server } from "bun";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error plain browser module
import * as charts from "../public/charts.js";
import { heatOf, memoryLineReader, memoryScript, mergePeaks, parseMemoryBlock, peakOf, peakText } from "../src/memory.ts";
import type { MemoryReading } from "../src/memory.ts";
import { startMockLane } from "../src/mock.ts";
import { buildPrompt } from "../src/prompt.ts";
import { buildReport } from "../src/report.ts";
import { buildRunFile } from "../src/runfile.ts";
import { fixedLengthBody } from "../src/settings.ts";
import { parseSweepRequest, runSweep, sweepCsv } from "../src/sweep.ts";
import { parseSweepArgs, replyLengthNotes } from "../src/sweepcli.ts";
import { sustainedStreams } from "../src/sustained.ts";
import { TEXT_KINDS, codeText, orderLines } from "../src/texts.ts";
import type { RaceConfig, RunLogRecord } from "../src/types.ts";

const servers: Server<unknown>[] = [];
afterEach(() => { for (const s of servers.splice(0)) s.stop(true); });

const build = (o: Partial<Parameters<typeof buildPrompt>[0]>) => buildPrompt({ preset: "4k", sourceText: "The cat sat on the mat. ".repeat(2000), charsPerToken: 4, runId: "r1", ...o });

describe("kinds of text", () => {
  test("prose is the prompt it always was", () => {
    expect(build({ text: "prose" })).toEqual(build({}));
  });
  test("every kind opens with the run id, so no cache can help, and fills the size", () => {
    for (const text of TEXT_KINDS) {
      const p = build({ text });
      expect(p.text.startsWith("[race-run r1]")).toBe(true);
      expect(p.chars).toBeGreaterThan(16384 - 250);
      expect(p.chars).toBeLessThan(16384 + 600);
    }
    expect(new Set(TEXT_KINDS.map((text) => build({ text }).text)).size).toBe(4);
  });
  test("the made-up code and orders are the same every time and never repeat a block to fill a long prompt", () => {
    expect(codeText(5000)).toBe(codeText(5000));
    const lines = orderLines(200_000).split("\n");
    expect(new Set(lines).size).toBe(lines.length);
    const names = [...codeText(200_000).matchAll(/export function (\w+)/g)].map((m) => m[1]);
    expect(new Set(names).size).toBe(names.length);
  });
  test("a sweep counts each kind against the limit and refuses one it does not know", () => {
    const limits = { laneIds: ["lane-0"], maxConcurrency: 16 };
    const body = { presets: ["4k"], concurrencies: [1, 2], repeats: 5 };
    expect(parseSweepRequest({ ...body, texts: ["rewrite", "code", "code"] }, limits)).toMatchObject({ ok: true, request: { texts: ["code", "rewrite"] } });
    expect(parseSweepRequest({ ...body, texts: ["prose"] }, limits)).not.toHaveProperty("request.texts");
    expect(parseSweepRequest({ ...body, texts: ["poem"] }, limits)).toMatchObject({ ok: false });
    expect(parseSweepRequest({ ...body, presets: ["short", "4k"], texts: TEXT_KINDS }, limits)).toMatchObject({ ok: false, error: expect.stringContaining("4 kinds of text") });
    expect(parseSweepArgs(["--text", "prose,code", "--fixed-length"])).toMatchObject({ ok: true, args: { texts: ["prose", "code"], fixedLength: true } });
  });
});

describe("a sweep over kinds of text, at a fixed length", () => {
  const config = (port: number): RaceConfig => ({ port: 0, maxTokens: 40, temperature: 0, charsPerToken: 4, promptFile: "", requestTimeoutMs: 5000, preflightTimeoutMs: 2000, lanes: [{ label: "A", baseUrl: `http://localhost:${port}`, model: "mock-model" }] });
  const run = async (chunks: number, fixedLength: boolean) => {
    const server = startMockLane({ port: 0, firstWordDelayMs: 1, chunkIntervalMs: 1, chunks, includeUsage: true }) as Server<unknown>;
    servers.push(server);
    const bodies: Record<string, unknown>[] = [];
    const fetchImpl = ((u: string, init?: RequestInit) => { if (init?.body) bodies.push(JSON.parse(String(init.body))); return fetch(u, init); }) as unknown as typeof fetch;
    const c = config(server.port!);
    const done = await runSweep({ config: c, sourceText: "word ".repeat(9000), logPath: null, pauseMs: 0, fetchImpl, emit: () => {}, request: { laneIds: ["lane-0"], presets: ["short"], concurrencies: [1, 2], repeats: 1, warmup: false, texts: ["prose", "rewrite"], ...(fixedLength ? { fixedLength } : {}) } });
    return { done, bodies: bodies.filter((b) => b.max_tokens === 40), c };
  };
  test("rows are kept apart by kind, through the CSV, the run file, the page and the sustained figure", async () => {
    const { done, bodies, c } = await run(90, true);
    expect(done.rows.map((r) => [r.text ?? "prose", r.concurrency])).toEqual([["prose", 1], ["prose", 2], ["rewrite", 1], ["rewrite", 2]]);
    expect(bodies.every((b) => b.ignore_eos === true)).toBe(true);
    // The mock writes to the cap, so every reply was as long as asked.
    expect(done.rows.every((r) => r.endedEarly === 0)).toBe(true);
    expect(sustainedStreams(done.rows).map((s) => s.text ?? "prose")).toEqual(["prose", "rewrite"]);
    expect(done.sustained[1]!.sentence).toContain("at short rewrite");
    const [head, first, , third] = done.csv.trim().split("\n").map((l) => l.split(","));
    expect(first![head!.indexOf("text_type")]).toBe("prose");
    expect(third![head!.indexOf("text_type")]).toBe("rewrite");
    expect(third![head!.indexOf("fixed_length")]).toBe("yes");
    const file = charts.readRunFile(JSON.parse(JSON.stringify(buildRunFile({ kind: "sweep", rows: done.rows, lanes: [{ laneId: "lane-0", label: "A", model: "m" }], setups: {}, maxTokens: 40, fixedLength: true }))));
    expect(file.ok).toBe(true);
    expect(file.file.settings.fixedLength).toBe(true);
    const series = charts.buildSeries([{ name: "x", file: file.file }]);
    expect(charts.cells(series).texts).toEqual(["prose", "rewrite"]);
    expect(charts.rowAt(series[0], "short", 1).text).toBe("prose");
    expect(charts.rowAt(series[0], "short", 1, "rewrite").text).toBe("rewrite");
    expect(charts.rowsToCsv(series).split("\n")[0]).toEndWith("thermal_slowdown_samples");
    void c;
  });
  test("a server that stops early anyway is named, not trusted", async () => {
    const { done } = await run(10, true);
    expect(done.rows[0]!.endedEarly).toBe(1);
    expect(replyLengthNotes(done.rows, 40)[0]).toContain("did not keep to the fixed length");
  });
  test("without it nothing extra is sent, and short replies are pointed out", async () => {
    const { done, bodies } = await run(10, false);
    expect(bodies.some((b) => "ignore_eos" in b)).toBe(false);
    expect(done.rows[0]!.replyTokens!.median).toBe(13);
    expect(replyLengthNotes(done.rows, 40)).toEqual([expect.stringContaining("under 100 tokens")]);
    expect(sweepCsv(done.rows)).toContain("prose,13,13,13,no,,");
  });
  test("KoboldCpp has its own name for it", () => {
    expect(fixedLengthBody("KoboldCpp")).toEqual({ ban_eos_token: true });
    expect(fixedLengthBody(null)).toEqual({ ignore_eos: true });
  });
  test("the report never pools different kinds or forced lengths", () => {
    const base = { ts: "", runId: "", lane: "A", baseUrl: "", model: "m", preset: "4k", promptChars: 1, firstResponseSec: 1, firstWordSec: 1, firstWordField: "content", lastWordSec: 2, chunks: 10, tokens: 10, tokenSource: "usage", totalSec: 2, error: null } as RunLogRecord;
    const rows = buildReport([base, { ...base, text: "code" }, { ...base, fixedLength: true }, { ...base, preset: "short" }], 10);
    expect(rows.map((r) => r.preset)).toEqual(["short", "4k", "4k code", "4k, fixed length"]);
  });
});

const MEM = ["MemTotal:       65806472 kB", "MemAvailable:   49029640 kB"];
const read = (gpus: string[]) => parseMemoryBlock("Linux", [...MEM, ...gpus])!;

describe("GPU power and heat", () => {
  test("watts are added over the cards, heat is the hottest card and the clock is the slowest", () => {
    const r = read(["GPU: 7421, 65536, 150.25, 61, 1410, 0x0000000000000004", "GPU: 7000, 65536, 149.75, 84, 1105, 0x0000000000000020"]);
    expect(heatOf(r)).toEqual({ watts: 300, tempC: 84, clockMhz: 1105, hot: true });
    const p = peakOf([r, read(["GPU: 1, 65536, 100, 50, 1400, 0x4", "GPU: 1, 65536, 100, 50, 1400, 0x0"])])!;
    expect(p).toMatchObject({ gpuWattsAvg: 250, gpuWattsPeak: 300, gpuTempPeakC: 84, slowedSamples: 1, wattsSamples: 2 });
    expect(peakText(p)).toContain("slowed by heat in 1 of 2 samples");
  });
  test("a power cap is ordinary under load and is not called heat", () => {
    expect(heatOf(read(["GPU: 1, 2, 250, 70, 1400, 0x0000000000000004"]))!.hot).toBe(false);
  });
  test("what a card does not say is blank, and a total over some of the cards is not a total", () => {
    expect(heatOf(read(["GPU: 1, 2, [N/A], 70, 1400, 0x0", "GPU: 1, 2, 100, 60, 1400, 0x0"]))).toMatchObject({ watts: null, tempC: 70 });
    expect(heatOf(read(["GPU: 7421, 8192"]))).toBeNull();
    expect(peakOf([read(["GPU: 7421, 8192"])])).not.toHaveProperty("gpuWattsAvg");
  });
  test("a Mac with macmon says what its GPU drew; without it nothing is made up", () => {
    const mac = ["MemSize: 274877906944", "Mach Virtual Memory Statistics: (page size of 16384 bytes)", "Pages active: 4000000.", "Pages wired down: 2000000.", "Pages occupied by compressor: 500000."];
    const line = 'MACMON: {"temp":{"cpu_temp_avg":50.1,"gpu_temp_avg":61.4},"gpu_usage":[1398,0.97],"gpu_power":88.5,"cpu_power":4}';
    expect(heatOf(parseMemoryBlock("Darwin", [...mac, line])!)).toEqual({ watts: 88.5, tempC: 61.4, clockMhz: 1398, hot: false });
    expect(heatOf(parseMemoryBlock("Darwin", [...mac, "MACMON: "])!)).toBeNull();
    expect(heatOf(parseMemoryBlock("Darwin", mac)!)).toBeNull();
  });
  test("averages are weighted by samples when races are merged, and old peaks without power still merge", () => {
    const one = peakOf([read(["GPU: 1, 2, 100, 50, 1, 0x0"])])!;
    const three = peakOf(Array.from({ length: 3 }, () => read(["GPU: 1, 2, 300, 60, 1, 0x0"])))!;
    expect(mergePeaks([one, three])).toMatchObject({ gpuWattsAvg: 250, gpuWattsPeak: 300, gpuTempPeakC: 60 });
    expect(mergePeaks([peakOf([read([])])!])).not.toHaveProperty("gpuWattsAvg");
  });

  const runScript = async (smi: string): Promise<MemoryReading> => {
    const dir = mkdtempSync(join(tmpdir(), "slb-smi-"));
    try {
      writeFileSync(join(dir, "nvidia-smi"), smi);
      chmodSync(join(dir, "nvidia-smi"), 0o755);
      const proc = Bun.spawn(["sh", "-s"], { stdin: new TextEncoder().encode(memoryScript(1, 1)), stdout: "pipe", stderr: "pipe", env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
      const out = await new Response(proc.stdout).text();
      const got: MemoryReading[] = [];
      const line = memoryLineReader((r) => got.push(r));
      for (const l of out.split("\n")) line(l.trim());
      return got[0]!;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  test.skipIf(process.platform !== "linux")("the real loop falls back when the driver does not know a field", async () => {
    const renamed = await runScript('#!/bin/sh\ncase "$1" in *throttle_reasons*) echo \'Field "clocks_throttle_reasons.active" is not a valid field to query.\'; exit 2;; esac\necho "10, 100, 120.5, 66, 1300, 0x0000000000000040"\n');
    expect(heatOf(renamed)).toEqual({ watts: 120.5, tempC: 66, clockMhz: 1300, hot: true });
    const old = await runScript('#!/bin/sh\ncase "$1" in *power*) exit 2;; esac\necho "10, 100"\n');
    expect(old.gpus).toEqual([{ usedBytes: 10 * 1024 ** 2, totalBytes: 100 * 1024 ** 2 }]);
  });
});
