/**
 * `bun run router` -- what a router such as LiteLLM adds between you and the same model.
 *
 * Two entries in race.config.json: the model server's own address, and the router's. Each request is sent to one and
 * then the other, taking turns at going first, one at a time, so both meet the server in the same state and the
 * difference between the two of a pair is the router. Both must lead to the same model on the same machine; the
 * test cannot check that for you.
 *
 *   bun run router --direct "CMP 170HX" --router "LiteLLM"
 *   bun run router --direct "CMP 170HX" --router "LiteLLM" --router-model qwen --pairs 30 --sizes short,4k
 */

import { buildPrompt, isPresetId, makeRunId, PRESET_IDS } from "../prompt.ts";
import { percentile } from "../stats.ts";
import { finishTest } from "../testfile.ts";
import type { TestResult } from "../testfile.ts";
import { median } from "../timing.ts";
import type { PresetId } from "../types.ts";
import { firstError, getReady, readOptions, send, sourceTextFor, stopOnSignal, thinkingOption, whole } from "./common.ts";
import type { Ready, TestLane } from "./common.ts";

export interface RouterPair {
  size: PresetId;
  pair: number;
  direct: Leg;
  router: Leg;
}
export interface Leg {
  firstWordSec: number | null;
  totalSec: number | null;
  speed: number | null;
  unit: string;
  error: string | null;
}

export async function runPairs(o: { direct: TestLane; router: TestLane; ready: Pick<Ready, "config">; sizes: PresetId[]; pairs: number; maxTokens: number; sourceText: string; signal?: AbortSignal; fetchImpl?: typeof fetch; onPair?: (p: RouterPair) => void }): Promise<RouterPair[]> {
  const out: RouterPair[] = [];
  const leg = async (lane: TestLane, size: PresetId): Promise<Leg> => {
    // Its own id each time: neither the server's prompt cache nor a router's reply cache may answer for the model.
    const prompt = buildPrompt({ preset: size, sourceText: o.sourceText, charsPerToken: o.ready.config.charsPerToken, runId: makeRunId() }).text;
    const { result, speed } = await send({ lane, config: o.ready.config, maxTokens: o.maxTokens, prompt, signal: o.signal, fetchImpl: o.fetchImpl });
    return { firstWordSec: result.error ? null : result.firstWordSec, totalSec: result.error ? null : result.totalSec, speed, unit: result.tokens === null ? "chunks/sec" : "tokens/sec", error: result.error };
  };
  for (const size of o.sizes) {
    // One of each, thrown away: the first request down either path pays for opening connections.
    await leg(o.direct, size);
    await leg(o.router, size);
    for (let pair = 0; pair < o.pairs && !o.signal?.aborted; pair++) {
      const first = pair % 2 === 0;
      const a = await leg(first ? o.direct : o.router, size);
      const b = await leg(first ? o.router : o.direct, size);
      if (o.signal?.aborted) break;
      const p: RouterPair = { size, pair, direct: first ? a : b, router: first ? b : a };
      out.push(p);
      o.onPair?.(p);
    }
  }
  return out;
}

/** The middle of the paired differences, and the range the middle 80% of them fall in. */
export function extra(pairs: RouterPair[], pick: (l: Leg) => number | null): { value: number; min: number; max: number; pairs: number } | null {
  const d = pairs.flatMap((p) => { const a = pick(p.direct); const b = pick(p.router); return a === null || b === null ? [] : [b - a]; });
  const m = median(d);
  return m === null ? null : { value: m, min: percentile(d, 0.1)!, max: percentile(d, 0.9)!, pairs: d.length };
}

const ms = (s: number) => `${(s * 1000).toFixed(Math.abs(s) < 0.1 ? 1 : 0)} ms`;

export function routerResult(directName: string, routerName: string, sizes: PresetId[], pairs: RouterPair[], complete: boolean): TestResult {
  const by = sizes.map((size) => {
    const mine = pairs.filter((p) => p.size === size);
    const sameUnit = mine.filter((p) => p.direct.unit === p.router.unit);
    const ratio = median(sameUnit.flatMap((p) => (p.direct.speed && p.router.speed ? [p.router.speed / p.direct.speed] : [])));
    const mid = (leg: "direct" | "router", pick: (l: Leg) => number | null) => median(mine.map((p) => pick(p[leg])).filter((v): v is number => v !== null));
    return { size, mine, ratio, mid, first: extra(mine, (l) => l.firstWordSec), total: extra(mine, (l) => l.totalSec), failed: { direct: mine.filter((p) => p.direct.error).length, router: mine.filter((p) => p.router.error).length } };
  });
  const summary = by.flatMap((b) => {
    const out: string[] = [];
    if (b.first) {
      // When the middle 80% of differences reaches both sides of zero, the router is lost in the ordinary wobble.
      const clear = b.first.min > 0;
      out.push(clear
        ? `At ${b.size}, ${routerName} adds ${ms(b.first.value)} to the first word (${ms(b.first.min)} to ${ms(b.first.max)} in the middle 80% of ${b.first.pairs} pairs).`
        : `At ${b.size}, ${routerName}'s effect on the first word is too small to tell from the ordinary variation: ${ms(b.first.value)} in the middle, from ${ms(b.first.min)} to ${ms(b.first.max)} in the middle 80% of ${b.first.pairs} pairs.`);
    }
    if (b.ratio !== null) {
      const change = Math.round((b.ratio - 1) * 100);
      out.push(Math.abs(change) < 3 ? `At ${b.size}, writing speed through ${routerName} is the same as direct (within 3%).` : `At ${b.size}, replies come ${Math.abs(change)}% ${change < 0 ? "slower" : "faster"} through ${routerName}.`);
    } else if (b.mine.some((p) => p.direct.unit !== p.router.unit)) out.push(`At ${b.size}, speeds cannot be compared: only one of the two reports token counts.`);
    if (b.failed.direct + b.failed.router > 0) out.push(`At ${b.size}, ${b.failed.router} request(s) failed through ${routerName} and ${b.failed.direct} direct.`);
    return out;
  });
  const point = (e: ReturnType<typeof extra>) => (e ? { value: e.value * 1000, min: e.min * 1000, max: e.max * 1000 } : null);
  const sides = [["direct", directName], ["router", routerName]] as const;
  return {
    summary, complete, data: { pairs },
    charts: [
      { type: "line", title: "Wait for the first word, direct and through the router", note: "The middle wait at each prompt size. Lower is better.", unit: "seconds", digits: 3, xTitle: "prompt size", xLabels: [...sizes], series: sides.map(([leg, label]) => ({ label, points: by.map((b) => { const v = b.mid(leg, (l) => l.firstWordSec); return v === null ? null : { value: v }; }) })) },
      { type: "line", title: "Writing speed, direct and through the router", note: "The middle reply's speed. Higher is better.", unit: pairs.every((p) => p.direct.unit === "tokens/sec" && p.router.unit === "tokens/sec") ? "tokens/sec" : "tokens or chunks/sec", digits: 1, xTitle: "prompt size", xLabels: [...sizes], series: sides.map(([leg, label]) => ({ label, points: by.map((b) => { const v = b.mid(leg, (l) => l.speed); return v === null ? null : { value: v }; }) })) },
    ],
    tables: [{
      title: "What the router adds (router minus direct, pair by pair)",
      head: ["PROMPT", "PAIRS", "FIRST WORD DIRECT (ms)", "FIRST WORD ROUTER (ms)", "ADDED TO FIRST WORD (ms)", "MIDDLE 80% (ms)", "ADDED TO WHOLE REPLY (ms)", "SPEED CHANGE", "FAILED DIRECT", "FAILED ROUTER"],
      rows: by.map((b) => {
        const f = point(b.first);
        const t = point(b.total);
        const at = (leg: "direct" | "router") => { const v = b.mid(leg, (l) => l.firstWordSec); return v === null ? null : (v * 1000).toFixed(1); };
        return [b.size, b.first?.pairs ?? 0, at("direct"), at("router"), f ? f.value.toFixed(1) : null, f ? `${f.min.toFixed(1)} to ${f.max.toFixed(1)}` : null, t ? t.value.toFixed(1) : null, b.ratio === null ? null : `${((b.ratio - 1) * 100).toFixed(1)}%`, b.failed.direct, b.failed.router];
      }),
      note: "Each pair is compared with itself, so a slow moment on the server counts against neither side.",
    }],
  };
}

export function parseRouterArgs(argv: string[]): { ok: true; direct: string; router: string; routerModel?: string; sizes: PresetId[]; pairs: number; maxTokens: number; thinking?: "auto" | "low" | "high" | "off" } | { ok: false; error: string } {
  const o = readOptions(argv, { direct: "text", router: "text", "router-model": "text", sizes: "list", pairs: "number", "max-tokens": "number", thinking: "text" });
  if (!o.ok) return o;
  const v = o.values;
  if (typeof v.direct !== "string" || typeof v.router !== "string") return { ok: false, error: 'Name both ends: --direct "<the model server>" --router "<the router>". Both are machines in race.config.json.' };
  if (v.direct.toLowerCase() === v.router.toLowerCase()) return { ok: false, error: "--direct and --router are the same machine." };
  const sizes = (v.sizes as string[] | undefined) ?? ["short", "4k"];
  if (sizes.length === 0 || sizes.some((s) => !isPresetId(s))) return { ok: false, error: `--sizes takes ${PRESET_IDS.join(", ")}.` };
  const pairs = whole(v, "pairs", 30, 5, 500);
  const maxTokens = whole(v, "max-tokens", 128, 16, 8192);
  const thinking = thinkingOption(v);
  const error = firstError(pairs, maxTokens, thinking);
  if (error) return { ok: false, error };
  return { ok: true, direct: v.direct, router: v.router, ...(typeof v["router-model"] === "string" ? { routerModel: v["router-model"] } : {}), sizes: sizes as PresetId[], pairs: pairs as number, maxTokens: maxTokens as number, ...(thinking !== undefined ? { thinking: thinking as "auto" } : {}) };
}

async function main(): Promise<number> {
  const parsed = parseRouterArgs(process.argv.slice(2));
  if (!parsed.ok) { console.error(parsed.error); return 2; }
  const got = await getReady({ machines: [parsed.direct, parsed.router], thinking: parsed.thinking, ...(parsed.routerModel ? { models: { [parsed.router]: parsed.routerModel } } : {}) });
  if (!got.ok) { console.error(got.error); return got.status; }
  const { ready } = got;
  const find = (name: string) => ready.lanes.find((l) => l.lane.label.toLowerCase() === name.toLowerCase());
  const direct = find(parsed.direct);
  const router = find(parsed.router);
  if (!direct || !router) { console.error("Both ends must be ready to compare them."); return 1; }
  console.log(`Make sure both lead to the same model on the same machine: ${direct.lane.label} asks for ${direct.lane.model}, ${router.lane.label} asks for ${router.lane.model}.`);
  // The same thinking switch on both, in the form the model server reads, or the two would do different work.
  if (ready.thinking !== "auto" && direct.extraBody) router.extraBody = { ...direct.extraBody, ...router.lane.extraBody };
  const sourceText = parsed.sizes.some((s) => s !== "short") ? await sourceTextFor(ready.config) : "";
  const signal = stopOnSignal();
  const pairs = await runPairs({ direct, router, ready, sizes: parsed.sizes, pairs: parsed.pairs, maxTokens: parsed.maxTokens, sourceText, signal, onPair: (p) => { if ((p.pair + 1) % 10 === 0 || p.pair + 1 === parsed.pairs) console.log(`  ${p.size}: ${p.pair + 1}/${parsed.pairs} pairs`); } });
  return finishTest({
    kind: "router", title: "Router overhead", config: ready.config, laneIds: ready.laneIds, setups: ready.setups,
    settings: { direct: direct.lane.label, router: router.lane.label, "pairs per size": parsed.pairs, "reply limit": parsed.maxTokens, thinking: ready.thinking, temperature: ready.config.temperature },
    result: routerResult(direct.lane.label, router.lane.label, parsed.sizes, pairs, !signal.aborted),
  });
}

if (import.meta.main) process.exit(await main());
