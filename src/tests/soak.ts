/**
 * `bun run soak` -- steady work for half an hour, to see whether a machine keeps its speed once it is hot.
 *
 * A race is over before a card warms up. Here each machine keeps a number of streams going without a break, and the
 * tokens it wrote are counted minute by minute, beside what its GPUs drew, how hot they got and what clock they ran at.
 * The answer is one comparison: the first minutes against the last.
 *
 *   bun run soak
 *   bun run soak --minutes 30 --streams 4 --size 4k
 *   bun run soak --machines "CMP 170HX" --no-power      no ssh to the machine: speed only
 */

import { heatOf, watchMemory } from "../memory.ts";
import type { MemoryReading } from "../memory.ts";
import { buildPrompt, isPresetId, makeRunId, PRESET_IDS } from "../prompt.ts";
import { fixedLengthBody } from "../settings.ts";
import { finishTest } from "../testfile.ts";
import type { TestChart, TestResult } from "../testfile.ts";
import { median } from "../timing.ts";
import type { PresetId } from "../types.ts";
import { firstError, getReady, pause, readOptions, sec, send, sourceTextFor, stopOnSignal, thinkingOption, whole } from "./common.ts";
import type { Ready, TestLane } from "./common.ts";

/** One finished request: when each of its pieces arrived, in seconds from the start, and how many tokens it came to. */
export interface SoakReply {
  pieces: number[];
  /** The server's count. Null when it does not say, and then pieces are counted instead. */
  tokens: number | null;
  firstWordSec: number | null;
  startedSec: number;
  error: string | null;
}

/** Tokens (or pieces) that arrived in each stretch of `bucketSec`. A reply's tokens are spread evenly over its pieces. */
export function perBucket(replies: SoakReply[], bucketSec: number, buckets: number): number[] {
  const out = new Array<number>(buckets).fill(0);
  for (const r of replies) {
    if (r.pieces.length === 0) continue;
    const each = r.tokens === null ? 1 : r.tokens / r.pieces.length;
    for (const at of r.pieces) {
      const b = Math.floor(at / bucketSec);
      if (b >= 0 && b < buckets) out[b]! += each;
    }
  }
  return out;
}

const FAILURES_IN_A_ROW = 10;

export async function soakLane(o: { lane: TestLane; ready: Pick<Ready, "config">; size: PresetId; streams: number; maxTokens: number; seconds: number; sourceText: string; signal?: AbortSignal; fetchImpl?: typeof fetch; retryMs?: number }): Promise<{ replies: SoakReply[]; gaveUp: boolean }> {
  const started = performance.now();
  const at = () => (performance.now() - started) / 1000;
  const replies: SoakReply[] = [];
  let failures = 0;
  let gaveUp = false;
  // Ends every stream together when the time is up, so the last minute is as busy as the others.
  const over = new AbortController();
  const timer = setTimeout(() => over.abort(), o.seconds * 1000);
  const signal = o.signal ? AbortSignal.any([o.signal, over.signal]) : over.signal;
  const extraBody = fixedLengthBody(o.lane.engine);
  await Promise.all(
    Array.from({ length: o.streams }, async () => {
      while (!signal.aborted && !gaveUp) {
        const pieces: number[] = [];
        const startedSec = at();
        const prompt = buildPrompt({ preset: o.size, sourceText: o.sourceText, charsPerToken: o.ready.config.charsPerToken, runId: makeRunId() }).text;
        const { result } = await send({ lane: o.lane, config: o.ready.config, maxTokens: o.maxTokens, prompt, extraBody, signal, fetchImpl: o.fetchImpl, onPiece: () => pieces.push(at()) });
        const cut = result.stopped === true;
        // A reply cut off by the clock still wrote what it wrote. Its tokens were never counted, so they are estimated below.
        replies.push({ pieces, tokens: cut ? null : result.tokens, firstWordSec: result.firstWordSec, startedSec, error: cut ? null : result.error });
        if (cut || !result.error) {
          failures = 0;
          continue;
        }
        if (++failures >= FAILURES_IN_A_ROW) gaveUp = true;
        else await pause(o.retryMs ?? 1000, signal);
      }
    }),
  );
  clearTimeout(timer);
  // The cut-off replies at the machine's own tokens per piece, when it counts tokens at all.
  const counted = replies.filter((r) => r.tokens !== null && r.pieces.length > 0);
  if (counted.length > 0) {
    const perPiece = counted.reduce((n, r) => n + r.tokens!, 0) / counted.reduce((n, r) => n + r.pieces.length, 0);
    for (const r of replies) if (r.tokens === null && r.error === null) r.tokens = r.pieces.length * perPiece;
  }
  return { replies, gaveUp };
}

export interface SoakMinute {
  rate: number;
  watts: number | null;
  tempC: number | null;
  clockMhz: number | null;
  hotSamples: number;
  samples: number;
}

export interface SoakLaneRun {
  laneId: string;
  label: string;
  minutes: SoakMinute[];
  unit: "tokens/sec" | "chunks/sec";
  replies: number;
  failed: number;
  gaveUp: boolean;
  firstError: string | null;
}

export function minutesOf(replies: SoakReply[], heat: { atSec: number; reading: MemoryReading }[], bucketSec: number, buckets: number): SoakMinute[] {
  const mean = (xs: (number | null)[]) => { const v = xs.filter((x): x is number => x !== null); return v.length > 0 ? v.reduce((a, b) => a + b, 0) / v.length : null; };
  return perBucket(replies, bucketSec, buckets).map((n, b) => {
    const h = heat.filter((x) => Math.floor(x.atSec / bucketSec) === b).map((x) => heatOf(x.reading)).filter((x) => x !== null);
    const temps = h.map((x) => x.tempC).filter((x): x is number => x !== null);
    return { rate: n / bucketSec, watts: mean(h.map((x) => x.watts)), tempC: temps.length > 0 ? Math.max(...temps) : null, clockMhz: mean(h.map((x) => x.clockMhz)), hotSamples: h.filter((x) => x.hot).length, samples: h.length };
  });
}

/** The first stretch against the last: five minutes each, or a third of a short run. The very first minute is left out, as it is mostly reading prompts. */
export function drift(minutes: SoakMinute[]): { early: number; late: number; change: number; over: number } | null {
  const usable = minutes.slice(1);
  const n = Math.min(5, Math.floor(usable.length / 3));
  if (n < 1) return null;
  const early = median(usable.slice(0, n).map((m) => m.rate))!;
  const late = median(usable.slice(-n).map((m) => m.rate))!;
  return early > 0 ? { early, late, change: late / early - 1, over: n } : null;
}

export function soakResult(runs: SoakLaneRun[], bucketSec: number, complete: boolean): TestResult {
  const longest = Math.max(0, ...runs.map((r) => r.minutes.length));
  const xLabels = Array.from({ length: longest }, (_, i) => String(Math.round(((i + 1) * bucketSec) / 6) / 10));
  const chart = (title: string, note: string, unit: string, digits: number, pick: (m: SoakMinute) => number | null): TestChart => ({
    type: "line", title, note, unit, digits, xTitle: "minutes in", xLabels,
    series: runs.map((r) => ({ label: r.label, points: r.minutes.map((m) => { const v = pick(m); return v === null ? null : { value: v }; }) })),
  });
  const charts = [chart("Speed, minute by minute", "Every stream together. A line that falls is a machine slowing down.", runs.every((r) => r.unit === "tokens/sec") ? "tokens/sec" : "tokens or chunks/sec", 1, (m) => m.rate)];
  const any = (pick: (m: SoakMinute) => number | null) => runs.some((r) => r.minutes.some((m) => pick(m) !== null));
  if (any((m) => m.tempC)) charts.push(chart("GPU temperature", "The hottest card in each minute.", "degrees C", 0, (m) => m.tempC));
  if (any((m) => m.clockMhz)) charts.push(chart("GPU clock", "The slowest card's clock, averaged over each minute. Heat shows here before it shows in speed.", "MHz", 0, (m) => m.clockMhz));
  if (any((m) => m.watts)) charts.push(chart("GPU power", "Every card together, averaged over each minute. Not the whole machine.", "watts", 0, (m) => m.watts));

  const facts = runs.map((r) => {
    // A machine that gave up has empty minutes at its end. That is a failure, said on its own, and not a slowdown.
    const d = r.gaveUp ? null : drift(r.minutes);
    const steady = r.minutes.slice(1);
    const watts = steady.map((m) => m.watts).filter((x): x is number => x !== null);
    const rates = steady.map((m) => m.rate);
    const avgRate = rates.length > 0 ? rates.reduce((a, b) => a + b, 0) / rates.length : 0;
    // Energy per token needs real tokens, and a power reading for every minute it is averaged over.
    const joules = watts.length > 0 && watts.length === steady.length && avgRate > 0 && r.unit === "tokens/sec" ? watts.reduce((a, b) => a + b, 0) / watts.length / avgRate : null;
    const temps = r.minutes.map((m) => m.tempC).filter((x): x is number => x !== null);
    const hot = r.minutes.reduce((n, m) => n + m.hotSamples, 0);
    const samples = r.minutes.reduce((n, m) => n + m.samples, 0);
    return { r, d, joules, peak: temps.length > 0 ? Math.max(...temps) : null, hot, samples };
  });
  const summary = facts.flatMap(({ r, d, peak, hot, samples }) => {
    const out: string[] = [];
    if (r.gaveUp) out.push(`${r.label} stopped answering: ${FAILURES_IN_A_ROW} requests in a row failed (${r.firstError ?? "no reason given"}), so it was left alone from then on.`);
    if (d) {
      const change = Math.round(d.change * 100);
      out.push(change <= -5
        ? `${r.label} slowed down by ${-change}%: ${d.early.toFixed(1)} ${r.unit} early on, ${d.late.toFixed(1)} at the end (the middle of ${d.over} minute${d.over === 1 ? "" : "s"} each).`
        : `${r.label} held its speed: ${d.early.toFixed(1)} ${r.unit} early on, ${d.late.toFixed(1)} at the end (${change >= 0 ? "+" : ""}${change}%).`);
    } else if (!r.gaveUp) out.push(`${r.label} did not run long enough to compare its first minutes with its last. Use at least 4 minutes.`);
    if (peak !== null) out.push(`${r.label}'s hottest card reached ${Math.round(peak)} C${hot > 0 ? `, and the driver was holding a clock down for heat in ${hot} of ${samples} samples` : ""}.`);
    return out;
  });
  return {
    summary, charts, complete, data: { bucketSec, runs },
    tables: [{
      title: "First minutes against last",
      head: ["MACHINE", "EARLY SPEED", "LATE SPEED", "CHANGE", "HOTTEST (C)", "SLOWED BY HEAT", "GPU JOULES PER TOKEN", "REPLIES", "FAILED"],
      rows: facts.map(({ r, d, joules, peak, hot, samples }) => [r.label, sec(d?.early ?? null, 1), sec(d?.late ?? null, 1), d ? `${(d.change * 100).toFixed(1)}%` : null, peak === null ? null : Math.round(peak), samples === 0 ? null : `${hot} of ${samples} samples`, joules === null ? null : joules.toFixed(2), r.replies, r.failed]),
      note: "GPU JOULES PER TOKEN is what the cards used while this mix of prompt and reply ran, not the whole machine's power.",
    }],
  };
}

export function parseSoakArgs(argv: string[]): { ok: true; minutes: number; streams: number; size: PresetId; maxTokens: number; power: boolean; machines: string[] | null; thinking?: "auto" | "low" | "high" | "off" } | { ok: false; error: string } {
  const o = readOptions(argv, { minutes: "number", streams: "number", size: "text", "max-tokens": "number", "no-power": "flag", machines: "list", thinking: "text" });
  if (!o.ok) return o;
  const v = o.values;
  const size = (v.size as string | undefined) ?? "4k";
  if (!isPresetId(size)) return { ok: false, error: `--size takes one of ${PRESET_IDS.join(", ")}.` };
  const minutes = whole(v, "minutes", 30, 1, 720);
  const streams = whole(v, "streams", 4, 1, 64);
  const maxTokens = whole(v, "max-tokens", 512, 64, 8192);
  const thinking = thinkingOption(v);
  const error = firstError(minutes, streams, maxTokens, thinking);
  if (error) return { ok: false, error };
  return { ok: true, minutes: minutes as number, streams: streams as number, size, maxTokens: maxTokens as number, power: v["no-power"] !== true, machines: (v.machines as string[] | undefined) ?? null, ...(thinking !== undefined ? { thinking: thinking as "auto" } : {}) };
}

async function main(): Promise<number> {
  const parsed = parseSoakArgs(process.argv.slice(2));
  if (!parsed.ok) { console.error(parsed.error); return 2; }
  const got = await getReady({ machines: parsed.machines, thinking: parsed.thinking });
  if (!got.ok) { console.error(got.error); return got.status; }
  const { ready } = got;
  for (const l of ready.lanes) {
    const slots = ready.slots[l.laneId];
    if (slots && slots < parsed.streams) console.error(`${l.lane.label} runs ${slots} at a time, so the other ${parsed.streams - slots} stream(s) will wait in its queue.`);
  }
  const sourceText = parsed.size !== "short" ? await sourceTextFor(ready.config) : "";
  const watch = parsed.power ? watchMemory(ready.config.lanes, ready.laneIds) : null;
  const signal = stopOnSignal();
  const bucketSec = 60;
  try {
    if (watch) for (const s of await watch.ready()) (s.ok ? console.log : console.error)(s.message.replace("Its memory columns will be blank; the sweep is not affected.", "Its power and temperature will be blank; its speed is still measured."));
    console.log(`${parsed.streams} stream(s) on each machine for ${parsed.minutes} minute(s), until about ${new Date(Date.now() + parsed.minutes * 60_000).toLocaleTimeString()}.`);
    const mark = watch?.mark() ?? 0;
    const from = performance.now();
    const note = setInterval(() => {
      const min = Math.round((performance.now() - from) / 60_000);
      const heat = watch ? ready.lanes.map((l) => { const r = watch.readingsSince(l.laneId, mark).at(-1); const h = r ? heatOf(r.reading) : null; return h?.tempC != null ? `${l.lane.label} ${Math.round(h.tempC)} C` : null; }).filter(Boolean).join(", ") : "";
      console.log(`  ${min} of ${parsed.minutes} minutes${heat ? `: ${heat}` : ""}`);
    }, 60_000);
    const done = await Promise.all(ready.lanes.map(async (lane) => ({ lane, ...(await soakLane({ lane, ready, size: parsed.size, streams: parsed.streams, maxTokens: parsed.maxTokens, seconds: parsed.minutes * 60, sourceText, signal })) })));
    clearInterval(note);
    // Only whole minutes: a stopped run's last one would look like a machine slowing down.
    const buckets = Math.min(parsed.minutes, Math.floor((performance.now() - from + 500) / 1000 / bucketSec));
    const runs: SoakLaneRun[] = done.map(({ lane, replies, gaveUp }) => ({
      laneId: lane.laneId, label: lane.lane.label, gaveUp,
      minutes: minutesOf(replies, watch?.readingsSince(lane.laneId, mark) ?? [], bucketSec, buckets),
      unit: replies.some((r) => r.tokens !== null) ? "tokens/sec" : "chunks/sec",
      replies: replies.filter((r) => r.error === null).length,
      failed: replies.filter((r) => r.error !== null).length,
      firstError: replies.find((r) => r.error !== null)?.error ?? null,
    }));
    return await finishTest({
      kind: "soak", title: "Soak", config: ready.config, laneIds: ready.laneIds, setups: ready.setups,
      settings: { minutes: parsed.minutes, streams: parsed.streams, size: parsed.size, "reply length": parsed.maxTokens, thinking: ready.thinking, temperature: ready.config.temperature },
      result: soakResult(runs, bucketSec, !signal.aborted),
    });
  } finally {
    watch?.stop();
  }
}

if (import.meta.main) process.exit(await main());
