/**
 * `bun run sweep` -- the same sweep the page runs, from the command line, so it can run overnight on
 * a headless machine from a schedule with no browser open. It writes the same run file the page
 * does (results/run-sweep-<time>.json) plus the CSV, then prints a short table.
 *
 *   bun run sweep
 *   bun run sweep --sizes short,4k,16k --streams 1,2,4 --repeats 3
 *   bun run sweep --machines "Mac Studio,CMP 170HX" --thinking low --max-tokens 1024
 *   bun run sweep --temperature 0.7 --top-p 0.95 --top-k 20
 *   bun run sweep --streams 1,2,4,8 --memory
 *
 *   bun run sweep --text prose,code,json,rewrite --fixed-length
 *
 * --memory samples each machine's memory, GPU power and temperature over ssh while the races run (see
 * memory.ts), and adds the peaks to the table, the CSV and the run file.
 *
 * --text runs the whole grid once for each kind of text (see texts.ts). --fixed-length asks every server to
 * write to the reply limit, so no speed comes from a reply that happened to be short.
 *
 * --temperature, --top-p and --top-k apply to this sweep only and are saved with its results; they do
 * not change race.config.json. --top-p none / --top-k none leave that setting to each server.
 *
 * Exit status: 0 when the sweep finished, 1 when it stopped early or failed, 2 for bad arguments.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setupFor } from "./asked.ts";
import { PROJECT_ROOT, loadConfig, loadPromptSource } from "./config.ts";
import { readLanesState, withServedModels } from "./lanes.ts";
import { peakText, watchMemory } from "./memory.ts";
import { PRESET_IDS } from "./prompt.ts";
import { buildRunFile } from "./runfile.ts";
import { saveRun } from "./runstore.ts";
import { parseSettings, samplingLabel, samplingOf, samplingWarning } from "./settings.ts";
import { parseSweepRequest, runSweep } from "./sweep.ts";
import type { SweepRow } from "./sweep.ts";
import { sizeAndKind } from "./texts.ts";
import { toolInfo } from "./toolinfo.ts";
import type { RaceConfig } from "./types.ts";

export interface SweepArgs {
  presets: string[];
  concurrencies: number[];
  repeats: number;
  warmup: boolean;
  /** Sample each machine's memory while the races run. */
  memory: boolean;
  texts: string[];
  fixedLength: boolean;
  machines: string[] | null;
  maxTokens?: number;
  thinking?: "auto" | "low" | "high" | "off";
  temperature?: number;
  /** null: leave it to each server, even if the config sets one. */
  topP?: number | null;
  topK?: number | null;
}

/** "none" (or "off") clears a sampling setting for this sweep; anything else must be a number. */
const sampled = (v: string | undefined): number | null => (v === "none" || v === "off" ? null : Number(v));

const list = (v: string) => v.split(",").map((s) => s.trim()).filter((s) => s !== "");

/** Turns the command line into a sweep. Pure, so it can be tested. */
export function parseSweepArgs(argv: string[]): { ok: true; args: SweepArgs } | { ok: false; error: string } {
  const args: SweepArgs = { presets: ["short", "4k"], concurrencies: [1], repeats: 1, warmup: true, memory: false, texts: ["prose"], fixedLength: false, machines: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const next = () => argv[++i];
    switch (a) {
      case "--sizes": args.presets = list(next() ?? ""); break;
      case "--streams": args.concurrencies = list(next() ?? "").map(Number); break;
      case "--repeats": args.repeats = Number(next()); break;
      case "--machines": args.machines = list(next() ?? ""); break;
      case "--no-warmup": args.warmup = false; break;
      case "--memory": args.memory = true; break;
      case "--text": args.texts = list(next() ?? ""); break;
      case "--fixed-length": args.fixedLength = true; break;
      case "--max-tokens": args.maxTokens = Number(next()); break;
      case "--thinking": args.thinking = next() as SweepArgs["thinking"]; break;
      case "--temperature": args.temperature = Number(next()); break;
      case "--top-p": args.topP = sampled(next()); break;
      case "--top-k": args.topK = sampled(next()); break;
      default: return { ok: false, error: `Unknown option ${a}. Options: --sizes, --streams, --repeats, --machines, --no-warmup, --memory, --text, --fixed-length, --max-tokens, --thinking, --temperature, --top-p, --top-k.` };
    }
  }
  const badSize = args.presets.find((p) => !(PRESET_IDS as string[]).includes(p));
  if (badSize) return { ok: false, error: `Unknown prompt size "${badSize}". Choose from ${PRESET_IDS.join(", ")}.` };
  const change = {
    ...(args.maxTokens !== undefined ? { maxTokens: args.maxTokens } : {}),
    ...(args.thinking !== undefined ? { thinking: args.thinking } : {}),
    ...(args.temperature !== undefined ? { temperature: args.temperature } : {}),
    ...(args.topP !== undefined ? { topP: args.topP } : {}),
    ...(args.topK !== undefined ? { topK: args.topK } : {}),
  };
  if (Object.keys(change).length > 0) {
    const s = parseSettings(change);
    if (!s.ok) return { ok: false, error: s.error };
  }
  return { ok: true, args };
}

/** The config this sweep runs with: the saved one, with the command line's settings on top. Pure, so it can be tested. */
export function withSweepArgs(config: RaceConfig, args: SweepArgs): RaceConfig {
  const out: RaceConfig = {
    ...config,
    ...(args.maxTokens !== undefined ? { maxTokens: args.maxTokens } : {}),
    ...(args.thinking !== undefined ? { thinking: args.thinking } : {}),
    ...(args.temperature !== undefined ? { temperature: args.temperature } : {}),
  };
  for (const key of ["topP", "topK"] as const) {
    const v = args[key];
    if (v === null) delete out[key];
    else if (v !== undefined) out[key] = v;
  }
  return out;
}

/** The machines by name, to the ids the sweep uses. */
export function laneIdsFor(config: Pick<RaceConfig, "lanes">, names: string[] | null): { ok: true; ids: string[] } | { ok: false; error: string } {
  const all = config.lanes.map((l, i) => ({ id: `lane-${i}`, label: l.label }));
  if (names === null) return { ok: true, ids: all.map((l) => l.id) };
  const missing = names.filter((n) => !all.some((l) => l.label.toLowerCase() === n.toLowerCase()));
  if (missing.length > 0) return { ok: false, error: `No machine called ${missing.map((m) => `"${m}"`).join(", ")}. Saved machines: ${all.map((l) => l.label).join(", ")}.` };
  return { ok: true, ids: all.filter((l) => names.some((n) => n.toLowerCase() === l.label.toLowerCase())).map((l) => l.id) };
}

/** What the table's speeds were measured on, where that needs saying: replies cut short, or a server that ignored --fixed-length. */
export function replyLengthNotes(rows: SweepRow[], maxTokens: number): string[] {
  const out: string[] = [];
  const at = (r: SweepRow) => `${r.label}, ${sizeAndKind(r.preset, r.text)}, ${r.concurrency} stream(s)`;
  for (const r of rows) if (r.endedEarly) out.push(`${at(r)}: replies ended before ${maxTokens} tokens in ${r.endedEarly} of ${r.finished} run(s), so this server did not keep to the fixed length.`);
  const short = rows.filter((r) => r.endedEarly === undefined && r.replyTokens && r.replyTokens.min < 100);
  if (short.length > 0) out.push(`Some speeds come from replies under 100 tokens (${short.length} row(s), the shortest ${Math.round(Math.min(...short.map((r) => r.replyTokens!.min)))}). Use --fixed-length for steadier ones.`);
  return out;
}

async function main(): Promise<number> {
  const parsed = parseSweepArgs(process.argv.slice(2));
  if (!parsed.ok) {
    console.error(parsed.error);
    return 2;
  }
  const { args } = parsed;
  const loaded = await loadConfig();
  if (loaded.usedExample) console.error("No race.config.json yet, so this would sweep the example mock machines. Add your machines first (bun run init, or the page).");
  const config: RaceConfig = withSweepArgs(loaded.config, args);
  const sampling = samplingOf(config);
  console.log(`Sampling: ${samplingLabel(sampling)}`);
  const warning = samplingWarning(sampling);
  if (warning) console.error(`Warning: ${warning}`);
  const picked = laneIdsFor(config, args.machines);
  if (!picked.ok) {
    console.error(picked.error);
    return 2;
  }
  const request = parseSweepRequest(
    { lanes: picked.ids, presets: args.presets, concurrencies: args.concurrencies, repeats: args.repeats, warmup: args.warmup, memory: args.memory, texts: args.texts, fixedLength: args.fixedLength },
    { laneIds: config.lanes.map((_, i) => `lane-${i}`), maxConcurrency: config.maxConcurrency ?? 16 },
  );
  if (!request.ok) {
    console.error(request.error);
    return 2;
  }
  let sourceText = "";
  try {
    sourceText = await loadPromptSource(config);
  } catch (err) {
    if (request.request.presets.some((p) => p !== "short") || request.request.texts?.includes("rewrite")) {
      console.error(err instanceof Error ? err.message : String(err));
      return 2;
    }
  }

  const raceConfig = withServedModels(config, await readLanesState());
  const asked = await setupFor(raceConfig, request.request.laneIds);
  const tool = await toolInfo();
  let finishedOk = false;
  let saving: Promise<void> = Promise.resolve();
  const memory = request.request.memory ? watchMemory(raceConfig.lanes, request.request.laneIds) : undefined;

  try {
  await runSweep({
    config: raceConfig,
    sourceText,
    request: request.request,
    laneSlots: Math.max(...request.request.concurrencies) > 1 ? asked.slots : {},
    laneSetups: asked.setups,
    ...(memory ? { memory } : {}),
    emit: (event) => {
      if (event.type === "sweep-memory") (event.ok ? console.log : console.error)(event.message);
      if (event.type === "sweep-warmup") console.log("Warm-up race (not counted)...");
      if (event.type === "sweep-progress") console.log(`[${event.index}/${event.total}] ${sizeAndKind(event.preset, event.text)}, ${event.concurrency} stream(s), run ${event.repeat}/${event.repeats}`);
      if (event.type !== "sweep-done") return;
      finishedOk = event.complete;
      saving = (async () => {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        await mkdir(resolve(PROJECT_ROOT, "results"), { recursive: true });
        await writeFile(resolve(PROJECT_ROOT, `results/sweep-${stamp}.csv`), event.csv);
        const name = await saveRun(
          buildRunFile({
            kind: "sweep",
            rows: event.rows,
            lanes: raceConfig.lanes.map((l, i) => ({ laneId: `lane-${i}`, label: l.label, displayModel: l.displayModel, model: l.model, ...(l.watts !== undefined ? { watts: l.watts } : {}) })),
            setups: asked.setups,
            maxTokens: raceConfig.maxTokens,
            thinking: raceConfig.thinking,
            sampling: samplingOf(raceConfig),
            tool,
            complete: event.complete,
            fixedLength: request.request.fixedLength,
          }),
        );
        console.log(`\n${event.complete ? "Sweep finished." : "Sweep ended early; the table covers the races that finished."}`);
        if (event.rows.some((r) => r.memory)) {
          console.log("\nPeak memory, and power and heat where the machine says, while each cell ran:");
          for (const r of event.rows) {
            if (r.memory) console.log(`  ${sizeAndKind(r.preset, r.text)}, ${r.concurrency} stream(s), ${r.label}: ${peakText(r.memory)}`);
          }
        }
        for (const line of replyLengthNotes(event.rows, raceConfig.maxTokens)) console.log(line);
        if (event.sustained.length > 0) {
          console.log("\nSustained streams:");
          for (const s of event.sustained) console.log(`  ${s.sentence}`);
        }
        console.log(`Saved results/sweep-${stamp}.csv${name ? ` and results/${name}` : ""}.`);
        console.log("Open the page and press VIEW CHARTS, or load the .json on the results page.");
      })();
    },
  });
  } finally {
    memory?.stop();
  }
  await saving;
  return finishedOk ? 0 : 1;
}

if (import.meta.main) process.exit(await main());
