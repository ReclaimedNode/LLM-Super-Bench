/**
 * `bun run load` -- requests arriving when they arrive, instead of all at the same instant.
 *
 * A race sends its streams together and waits for them all. People and programs do not: requests turn up at
 * random, whether or not the last one has finished. This test sends each machine the same random arrivals at a
 * steady average rate, then a faster one, and reports the waits people would notice: the middle one and the
 * slowest 5%. A machine that cannot keep up shows it here as a queue that grows.
 *
 *   bun run load
 *   bun run load --rates 0.25,0.5,1,2 --requests 40 --sizes short,4k --target 5
 */

import { buildPrompt, isPresetId, makeRunId, PRESET_IDS } from "../prompt.ts";
import { percentile } from "../stats.ts";
import { finishTest } from "../testfile.ts";
import type { TestResult } from "../testfile.ts";
import { seeded } from "../texts.ts";
import type { PresetId } from "../types.ts";
import { firstError, getReady, pause, readOptions, sec, send, share, sourceTextFor, stopOnSignal, thinkingOption, whole } from "./common.ts";
import type { Ready, TestLane } from "./common.ts";

export interface LoadArgs {
  /** Average requests per second, each its own stretch. */
  rates: number[];
  requests: number;
  sizes: PresetId[];
  /** Seconds to the first word that still count as good. */
  target: number;
  maxTokens: number;
  seed: number;
}

/** Fewer than this and "the slowest 5%" is one request or none. */
export const MIN_REQUESTS = 20;

export interface LoadSample {
  laneId: string;
  rate: number;
  i: number;
  size: PresetId;
  /** Seconds into the stretch it was sent. */
  sentSec: number;
  /** How many requests this machine already had in hand. */
  inHand: number;
  firstWordSec: number | null;
  totalSec: number | null;
  tokens: number | null;
  error: string | null;
}

/**
 * When each request is sent, in seconds from the start, and how big it is. Gaps are random with the given average
 * (a Poisson process, how independent arrivals behave). From a seed, so every machine gets the same arrivals.
 */
export function arrivals(rate: number, args: Pick<LoadArgs, "requests" | "sizes" | "seed">): { atSec: number; size: PresetId }[] {
  const rand = seeded(args.seed * 1009 + Math.round(rate * 1000));
  let at = 0;
  return Array.from({ length: args.requests }, (_, i) => {
    if (i > 0) at += -Math.log(1 - rand()) / rate;
    return { atSec: at, size: args.sizes[Math.floor(rand() * args.sizes.length)]! };
  });
}

export async function runLoadLane(o: { lane: TestLane; ready: Pick<Ready, "config">; args: LoadArgs; rate: number; sourceText: string; signal?: AbortSignal; fetchImpl?: typeof fetch }): Promise<LoadSample[]> {
  const samples: LoadSample[] = [];
  const started = performance.now();
  let inHand = 0;
  const running: Promise<void>[] = [];
  for (const [i, a] of arrivals(o.rate, o.args).entries()) {
    await pause(a.atSec * 1000 - (performance.now() - started), o.signal);
    if (o.signal?.aborted) break;
    // Sent on time whatever is still running: waiting for an answer first would hide the queue this test is for.
    const already = inHand++;
    const sentSec = (performance.now() - started) / 1000;
    const prompt = buildPrompt({ preset: a.size, sourceText: o.sourceText, charsPerToken: o.ready.config.charsPerToken, runId: `${makeRunId()}-r${i}` }).text;
    running.push(
      send({ lane: o.lane, config: o.ready.config, maxTokens: o.args.maxTokens, prompt, signal: o.signal, fetchImpl: o.fetchImpl }).then(({ result }) => {
        inHand--;
        if (o.signal?.aborted && result.stopped) return;
        samples.push({ laneId: o.lane.laneId, rate: o.rate, i, size: a.size, sentSec, inHand: already, firstWordSec: result.error ? null : result.firstWordSec, totalSec: result.error ? null : result.totalSec, tokens: result.tokens, error: result.error });
      }),
    );
  }
  await Promise.all(running);
  return samples.sort((a, b) => a.i - b.i);
}

export interface LoadRow {
  laneId: string;
  rate: number;
  sent: number;
  failed: number;
  p50: number | null;
  p95: number | null;
  worst: number | null;
  totalP95: number | null;
  /** Requests whose first word came within the target. A failed one did not. */
  good: number;
  /** The most requests in hand at once. */
  mostInHand: number;
}

export function loadRow(laneId: string, rate: number, samples: LoadSample[], target: number): LoadRow | null {
  const mine = samples.filter((s) => s.laneId === laneId && s.rate === rate);
  if (mine.length === 0) return null;
  const first = mine.map((s) => s.firstWordSec);
  return {
    laneId, rate, sent: mine.length,
    failed: mine.filter((s) => s.error !== null).length,
    p50: percentile(first, 0.5), p95: percentile(first, 0.95), worst: percentile(first, 1),
    totalP95: percentile(mine.map((s) => s.totalSec), 0.95),
    good: first.filter((v) => v !== null && v <= target).length,
    mostInHand: Math.max(...mine.map((s) => s.inHand + 1)),
  };
}

export function loadResult(lanes: { laneId: string; label: string }[], samples: LoadSample[], args: LoadArgs, complete: boolean): TestResult {
  const rows = lanes.map((l) => ({ ...l, rows: args.rates.map((r) => loadRow(l.laneId, r, samples, args.target)) }));
  const line = (pick: (r: LoadRow) => number | null) => rows.map((l) => ({ label: l.label, points: l.rows.map((r) => { const v = r ? pick(r) : null; return v === null ? null : { value: v }; }) }));
  const axis = { xTitle: "requests per second, on average", xLabels: args.rates.map(String) };
  const summary = rows.map((l) => {
    // Climb from the slowest rate and stop at the first that misses, so one lucky fast stretch does not count.
    let best: LoadRow | null = null;
    for (const r of l.rows) {
      if (!r || r.good / r.sent < 0.95) break;
      best = r;
    }
    const top = args.rates.at(-1);
    const limit = `first word within ${args.target}s for at least 95% of requests`;
    if (!best) return `${l.label} did not manage ${limit}, even at ${args.rates[0]} requests per second.`;
    return best.rate === top
      ? `${l.label} kept ${limit} at every rate tried, up to ${top} requests per second, so its limit is at least that.`
      : `${l.label} kept ${limit} up to ${best.rate} requests per second.`;
  });
  return {
    summary, complete, data: { samples },
    charts: [
      { type: "line", title: "Slowest 5% of waits for the first word", note: "19 requests in 20 waited no longer than this. Lower is better.", unit: "seconds", digits: 2, ...axis, series: line((r) => r.p95) },
      { type: "line", title: "Middle wait for the first word", note: "Half the requests waited no longer than this. Lower is better.", unit: "seconds", digits: 2, ...axis, series: line((r) => r.p50) },
      { type: "line", title: `Requests answered in time (${args.target}s to the first word)`, note: "Failed requests count as late. Higher is better.", unit: "% of requests", digits: 0, ...axis, series: line((r) => (r.good / r.sent) * 100) },
    ],
    tables: [{
      title: "Waits at each rate",
      head: ["MACHINE", "REQUESTS/S", "SENT", "FAILED", "MIDDLE WAIT (s)", "SLOWEST 5% (s)", "WORST (s)", "IN TIME", "SLOWEST 5% TO FINISH (s)", "MOST AT ONCE"],
      rows: rows.flatMap((l) => l.rows.flatMap((r) => (r ? [[l.label, r.rate, r.sent, r.failed, sec(r.p50), sec(r.p95), sec(r.worst), share(r.good, r.sent), sec(r.totalP95, 1), r.mostInHand]] : []))),
      note: "Waits leave out failed requests, and IN TIME counts them as late. MOST AT ONCE far above what a machine runs at a time means requests were queueing.",
    }],
  };
}

export function parseLoadArgs(argv: string[]): { ok: true; args: LoadArgs; machines: string[] | null; thinking?: "auto" | "low" | "high" | "off" } | { ok: false; error: string } {
  const o = readOptions(argv, { rates: "numbers", requests: "number", sizes: "list", target: "number", "max-tokens": "number", seed: "number", machines: "list", thinking: "text" });
  if (!o.ok) return o;
  const v = o.values;
  const rates = [...new Set((v.rates as number[] | undefined) ?? [0.25, 0.5, 1])].sort((a, b) => a - b);
  if (rates.some((r) => r <= 0 || r > 100) || rates.length > 12) return { ok: false, error: "--rates takes up to 12 rates, each above 0 and at most 100 requests per second." };
  const sizes = (v.sizes as string[] | undefined) ?? ["short", "4k"];
  const bad = sizes.find((s) => !isPresetId(s));
  if (bad !== undefined || sizes.length === 0) return { ok: false, error: `--sizes takes ${PRESET_IDS.join(", ")}.` };
  const target = (v.target as number | undefined) ?? 5;
  if (target <= 0) return { ok: false, error: "--target must be a number of seconds above 0." };
  const requests = whole(v, "requests", 40, MIN_REQUESTS, 2000);
  const maxTokens = whole(v, "max-tokens", 256, 16, 8192);
  const seed = whole(v, "seed", 1, 0, 1_000_000);
  const thinking = thinkingOption(v);
  const error = firstError(requests, maxTokens, seed, thinking);
  if (error) return { ok: false, error };
  return { ok: true, args: { rates, requests: requests as number, sizes: sizes as PresetId[], target, maxTokens: maxTokens as number, seed: seed as number }, machines: (v.machines as string[] | undefined) ?? null, ...(thinking !== undefined ? { thinking: thinking as "auto" } : {}) };
}

async function main(): Promise<number> {
  const parsed = parseLoadArgs(process.argv.slice(2));
  if (!parsed.ok) { console.error(parsed.error); return 2; }
  const { args } = parsed;
  const got = await getReady({ machines: parsed.machines, thinking: parsed.thinking });
  if (!got.ok) { console.error(got.error); return got.status; }
  const { ready } = got;
  const sourceText = args.sizes.some((s) => s !== "short") ? await sourceTextFor(ready.config) : "";
  const signal = stopOnSignal();
  const samples: LoadSample[] = [];
  for (const rate of args.rates) {
    if (signal.aborted) break;
    console.log(`${rate} requests per second, ${args.requests} requests (about ${Math.ceil(arrivals(rate, args).at(-1)!.atSec)}s of arrivals)...`);
    const now = (await Promise.all(ready.lanes.map((lane) => runLoadLane({ lane, ready, args, rate, sourceText, signal })))).flat();
    samples.push(...now);
    for (const l of ready.lanes) {
      const r = loadRow(l.laneId, rate, now, args.target);
      if (r) console.log(`  ${l.lane.label}: middle wait ${sec(r.p50)}s, slowest 5% ${sec(r.p95)}s, ${r.failed} failed`);
    }
    await pause(2000, signal);
  }
  return finishTest({
    kind: "load", title: "Realistic load", config: ready.config, laneIds: ready.laneIds, setups: ready.setups,
    settings: { "requests per rate": args.requests, sizes: args.sizes.join(" and "), "target seconds": args.target, "reply limit": args.maxTokens, seed: args.seed, thinking: ready.thinking, temperature: ready.config.temperature },
    result: loadResult(ready.lanes.map((l) => ({ laneId: l.laneId, label: l.lane.label })), samples, args, !signal.aborted),
  });
}

if (import.meta.main) process.exit(await main());
