/**
 * `bun run quality` -- asks every machine the questions of one test and scores the answers.
 *
 *   bun run quality --limit 60                              IFEval, 60 questions
 *   bun run quality --suite mmlu-pro --limit 200
 *   bun run quality --suite longctx --sizes 8k,32k,128k
 *   bun run quality --machines "Mac Studio,CMP 170HX" --max-tokens 2048 --thinking off
 *
 *   bun run quality --suite mmmu-pro --limit 200                     needs a model that takes pictures
 *   bun run quality --suite scicode --max-tokens 4096                runs the model's code in Docker
 *   bun run quality --suite hle --limit 200 --judge "Claude"         graded by a second model, only when named
 *
 *   bun run quality --suite gsm8k --limit 200 --thinking off,low,high   each setting in turn, side by side in one file
 *   bun run quality --resume                                         finish the newest run that was stopped
 *
 * Every answer is written to results/quality-<start time>.partial.jsonl as it arrives, so a stopped run loses nothing.
 *
 * Tests: ifeval, mmlu-pro, mmlu, gsm8k, math500, longctx, mmmu-pro, scicode, hle. A published test needs its
 * questions once: bun run quality:fetch <test>. Writes results/quality-<time>.json.
 * Terminal-Bench is run by its own harness: bun run tbench. tool-eval-bench by its own program: bun run tooleval.
 * Exit status: 0 when it finished, 1 when it could not, 2 for bad arguments.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setupFor } from "../asked.ts";
import { PROJECT_ROOT, loadConfig } from "../config.ts";
import { baseName } from "../details.ts";
import { readLanesState, withServedModels } from "../lanes.ts";
import { extraBodyFor, parseSettings } from "../settings.ts";
import { laneIdsFor } from "../sweepcli.ts";
import { toolInfo } from "../toolinfo.ts";
import type { RaceConfig } from "../types.ts";
import { DEFAULT_LONGCTX_SIZES, LONGCTX_SIZES, QUALITY_SUITE_IDS, SUITES, isSuiteId, loadSuite, sciCodeDataReady } from "./suites.ts";
import { resolveJudge } from "./judge.ts";
import type { JudgeConfig } from "./judge.ts";
import { watchOrbStack } from "./orbstack.ts";
import type { OrbStackWatch } from "./orbstack.ts";
import { SANDBOX_IMAGE, dockerSandbox } from "./scicode.ts";
import type { Suite, SuiteId } from "./suites.ts";
import { runQuality } from "./runner.ts";
import { compareAnswers, compareSentence, scoreRange } from "../stats.ts";
import { PARTIAL_FORMAT, PartialFile, findPartial, fingerprintDiff, hashOf, loadPartial, questionsHash, stampOf } from "./partial.ts";
import type { Fingerprint, PartialRun } from "./partial.ts";
import type { Thinking } from "../settings.ts";
import type { MachineQuality } from "./runner.ts";
import type { MachineSetup } from "../details.ts";
import type { PresetId } from "../types.ts";

export interface QualityArgs {
  suite: SuiteId;
  /** Prompt sizes for the long-context test. */
  sizes: PresetId[];
  limit: number | null;
  machines: string[] | null;
  maxTokens: number;
  thinking?: Thinking;
  /** Several thinking settings, run one after another on each machine and saved side by side. Set only when there are two or more. */
  levels?: Thinking[];
  streams: number;
  /** A judged test's judge: a machine's name, or a URL and model id. */
  judge?: string;
  judgeUrl?: string;
  judgeModel?: string;
  /** HLE: leave out the questions with a picture. */
  textOnly: boolean;
  /** SciCode: give each step's background, and how many seconds a step's tests may run. */
  background: boolean;
  sandboxTimeoutSec: number;
  /** SciCode: the container command, docker or podman. */
  docker: string;
}

const list = (v: string) => v.split(",").map((s) => s.trim()).filter((s) => s !== "");

export function parseQualityArgs(argv: string[]): { ok: true; args: QualityArgs } | { ok: false; error: string } {
  const args: QualityArgs = { suite: "ifeval", sizes: DEFAULT_LONGCTX_SIZES, limit: null, machines: null, maxTokens: 1024, streams: 1, textOnly: false, background: false, sandboxTimeoutSec: 600, docker: "docker" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const next = () => argv[++i];
    switch (a) {
      case "--suite": {
        const v = next() ?? "";
        if (v === "terminal-bench") return { ok: false, error: "Terminal-Bench is run by its own harness. Use:  bun run tbench" };
        if (v === "tool-eval") return { ok: false, error: "tool-eval-bench is run by its own program. Use:  bun run tooleval" };
        if (!isSuiteId(v) || !QUALITY_SUITE_IDS.includes(v)) return { ok: false, error: `Unknown test "${v}". Choose from: ${QUALITY_SUITE_IDS.join(", ")}.` };
        args.suite = v;
        break;
      }
      case "--sizes": {
        const v = list(next() ?? "");
        const bad = v.find((x) => !(LONGCTX_SIZES as string[]).includes(x));
        if (bad || v.length === 0) return { ok: false, error: `--sizes takes ${LONGCTX_SIZES.join(", ")} (long-context test only).` };
        args.sizes = v as PresetId[];
        break;
      }
      case "--limit": args.limit = Number(next()); break;
      case "--machines": args.machines = list(next() ?? ""); break;
      case "--max-tokens": args.maxTokens = Number(next()); break;
      case "--thinking": {
        const v = [...new Set(list(next() ?? ""))] as Thinking[];
        const bad = v.find((x) => !["auto", "low", "high", "off"].includes(x));
        if (bad !== undefined || v.length === 0) return { ok: false, error: "--thinking takes auto, low, high or off, or several with commas (off,low,high) to compare them." };
        args.thinking = v[0]!;
        if (v.length > 1) args.levels = v;
        break;
      }
      case "--streams": args.streams = Number(next()); break;
      case "--judge": args.judge = next() ?? ""; break;
      case "--judge-url": args.judgeUrl = next() ?? ""; break;
      case "--judge-model": args.judgeModel = next() ?? ""; break;
      case "--text-only": args.textOnly = true; break;
      case "--background": args.background = true; break;
      case "--sandbox-timeout": args.sandboxTimeoutSec = Number(next()); break;
      case "--docker": args.docker = next() ?? ""; break;
      default: return { ok: false, error: `Unknown option ${a}. Options: --suite, --sizes, --limit, --machines, --max-tokens, --thinking, --streams, --judge, --judge-url, --judge-model, --text-only, --background, --sandbox-timeout, --docker, or --resume on its own.` };
    }
  }
  const suite = SUITES[args.suite];
  const judging = args.judge !== undefined || args.judgeUrl !== undefined || args.judgeModel !== undefined;
  if (judging && !suite.judged) return { ok: false, error: `${suite.name} is checked by code, not by a judge: leave out --judge, --judge-url and --judge-model.` };
  if (suite.judged && !judging) {
    return { ok: false, error: `${suite.name} is graded by a second model, so it runs only when you name one: --judge "<machine name>", or --judge-url <url> --judge-model <id> (key, if any, in JUDGE_API_KEY).` };
  }
  if (args.judge !== undefined && args.judge.trim() === "") return { ok: false, error: "--judge needs a machine name." };
  if (args.textOnly && args.suite !== "hle") return { ok: false, error: "--text-only applies to the hle test only." };
  if (args.background && args.suite !== "scicode") return { ok: false, error: "--background applies to the scicode test only." };
  if (!Number.isFinite(args.sandboxTimeoutSec) || args.sandboxTimeoutSec < 10 || args.sandboxTimeoutSec > 7200) return { ok: false, error: "--sandbox-timeout takes seconds, from 10 to 7200." };
  if (!/^[A-Za-z0-9_./-]+$/.test(args.docker)) return { ok: false, error: "--docker takes the container command, such as docker or podman." };
  const cap = SUITES[args.suite].of;
  if (args.limit !== null && (!Number.isInteger(args.limit) || args.limit < 1 || (cap !== null && args.limit > cap))) {
    return { ok: false, error: `--limit must be a whole number from 1${cap !== null ? ` to ${cap}` : ""}.` };
  }
  if (SUITES[args.suite].generated && args.limit !== null) return { ok: false, error: "--limit does not apply to the long-context test; choose sizes with --sizes." };
  if (!Number.isInteger(args.streams) || args.streams < 1 || args.streams > 16) return { ok: false, error: "--streams must be a whole number from 1 to 16." };
  const s = parseSettings({ maxTokens: args.maxTokens, ...(args.thinking !== undefined ? { thinking: args.thinking } : {}) });
  if (!s.ok) return { ok: false, error: s.error };
  return { ok: true, args };
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

export interface QualityFile {
  format: "llm-super-bench-quality";
  version: 1;
  createdAt: string;
  benchmark: {
    id: SuiteId;
    name: string;
    source: string;
    paper?: string;
    license: string;
    questions: number;
    /** Questions in the full published set, or null when they are generated. */
    of: number | null;
    /** Prompt sizes, for the long-context test. */
    sizes?: string[];
  };
  /** thinking is "mixed" when the run compared several settings; each machine then carries its own. */
  settings: { maxTokens: number; thinking: Thinking | "mixed"; temperature: 0 };
  /** Present only when a second model graded the answers: which one. Scores without it were checked by code. */
  judge?: { label: string; model: string };
  /** Settings particular to one test (SciCode's background and sandbox, HLE's text-only choice). */
  options?: Record<string, string | number | boolean>;
  tool?: { version: string; commit: string | null };
  machines: {
    id: string;
    label: string;
    model: string;
    setup: MachineSetup | null;
    watts?: number;
    /** Only when the run compared several thinking settings. */
    thinking?: Thinking;
    result: MachineQuality;
  }[];
}

export function buildQualityFile(o: {
  suite: Suite;
  sizes?: PresetId[];
  config: RaceConfig;
  setups: Record<string, MachineSetup>;
  results: MachineQuality[];
  questions: number;
  maxTokens: number;
  thinking: Thinking | "mixed";
  /** Each machine's own setting, in the order of config.lanes, when the run compared several. */
  laneThinking?: Thinking[];
  tool?: QualityFile["tool"];
  judge?: JudgeConfig;
  options?: QualityFile["options"];
  now?: Date;
}): QualityFile {
  return {
    format: "llm-super-bench-quality",
    version: 1,
    createdAt: (o.now ?? new Date()).toISOString(),
    benchmark: {
      id: o.suite.id,
      name: o.suite.name,
      source: o.suite.source,
      ...(o.suite.paper ? { paper: o.suite.paper } : {}),
      license: o.suite.license,
      questions: o.questions,
      of: o.suite.of,
      ...(o.suite.generated && o.sizes ? { sizes: o.sizes } : {}),
    },
    settings: { maxTokens: o.maxTokens, thinking: o.thinking, temperature: 0 },
    ...(o.judge ? { judge: { label: o.judge.label, model: o.judge.model } } : {}),
    ...(o.options && Object.keys(o.options).length > 0 ? { options: o.options } : {}),
    ...(o.tool ? { tool: o.tool } : {}),
    machines: o.results.map((r) => {
      const i = Number(r.laneId.replace("lane-", ""));
      const lane = o.config.lanes[i]!;
      return {
        id: r.laneId,
        label: lane.label,
        model: baseName(lane.displayModel ?? lane.model),
        setup: o.setups[r.laneId] ?? null,
        ...(lane.watts !== undefined ? { watts: lane.watts } : {}),
        ...(o.laneThinking?.[i] ? { thinking: o.laneThinking[i] } : {}),
        result: r,
      };
    }),
  };
}

export function formatTable(file: QualityFile): string {
  const ifeval = file.benchmark.id === "ifeval";
  const scicode = file.benchmark.id === "scicode";
  const loose = SUITES[file.benchmark.id]?.hasLoose ?? true;
  const judged = file.judge !== undefined;
  const toolEval = file.benchmark.id === "tool-eval";
  const head = ifeval ? "PROMPTS RIGHT (STRICT)" : scicode ? "PROBLEMS RIGHT" : file.benchmark.id === "terminal-bench" ? "TASKS PASSED" : toolEval ? "PASSED" : judged ? "RIGHT (JUDGED)" : loose ? "RIGHT (STRICT)" : "RIGHT";
  const rows = [["MACHINE", head, "95% RANGE", ...(loose ? [toolEval ? "PASS OR PARTIAL" : "LOOSE"] : []), ...(toolEval ? ["POINTS"] : []), ...(ifeval ? ["RULES RIGHT"] : []), ...(scicode ? ["STEPS RIGHT"] : []), "NO REPLY", "CUT OFF", "ONLY THINKING", ...(judged ? ["NOT GRADED"] : [])]];
  for (const m of file.machines) {
    const r = m.result;
    rows.push([
      m.label,
      pct(r.score.promptStrict),
      rangeText(file.benchmark.id, r),
      ...(loose ? [pct(r.score.promptLoose)] : []),
      // tool-eval-bench's own score: pass 2 points, partial 1, so the mean of the two shares.
      ...(toolEval ? [pct((r.score.promptStrict + r.score.promptLoose) / 2)] : []),
      ...(ifeval || scicode ? [pct(r.score.ruleStrict)] : []),
      String(r.errors),
      String(r.truncated),
      String(r.thinkingOnly),
      ...(judged ? [String(r.ungraded ?? 0)] : []),
    ]);
  }
  const widths = rows[0]!.map((_, c) => Math.max(...rows.map((r) => r[c]!.length)));
  return rows.map((r) => r.map((cell, c) => cell.padEnd(widths[c]!)).join("  ")).join("\n");
}

/** "74.0-84.9%": where the score would probably land with other questions like these. */
export function rangeText(benchmark: string, r: MachineQuality): string {
  const range = scoreRange(benchmark, r.outcomes);
  return range ? `${(range.low * 100).toFixed(1)}-${pct(range.high)}` : "-";
}

/** Whether each pair of machines really differs, one sentence a pair. Empty for one machine. */
export function comparisonLines(file: QualityFile): string[] {
  const out: string[] = [];
  file.machines.forEach((a, i) => {
    for (const b of file.machines.slice(i + 1)) {
      out.push(compareSentence(a.label, b.label, compareAnswers(file.benchmark.id, a.result.outcomes, b.result.outcomes)));
    }
  });
  return out;
}

/** What the answers cost, one row per machine. Empty when nothing was timed (another harness ran the test). */
export function formatCost(file: QualityFile): string {
  if (!file.machines.some((m) => m.result.cost)) return "";
  const whole = (x: number | null | undefined) => (x === null || x === undefined ? "-" : Math.round(x).toLocaleString("en-US"));
  const rows = [["MACHINE", "TOKENS PER ANSWER", "TOKENS PER RIGHT ANSWER", "SECONDS PER RIGHT ANSWER", "ALL TOKENS", "ANSWERING TIME"]];
  for (const m of file.machines) {
    const c = m.result.cost;
    rows.push([m.label, whole(c?.medianTokens), whole(c?.tokensPerRight), c?.secPerRight != null ? c.secPerRight.toFixed(1) : "-", whole(c?.tokens), c ? durationText(c.busySec) : "-"]);
  }
  const widths = rows[0]!.map((_, c) => Math.max(...rows.map((r) => r[c]!.length)));
  return rows.map((r) => r.map((cell, c) => cell.padEnd(widths[c]!)).join("  ").trimEnd()).join("\n");
}

function durationText(sec: number): string {
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const min = Math.floor(sec / 60);
  return min < 60 ? `${min}m ${Math.round(sec % 60)}s` : `${Math.floor(min / 60)}h ${min % 60}m`;
}

/** One line per machine that will be asked: its name, model and engine. Never its address. */
export function describeMachines(lanes: { label: string; model: string; displayModel?: string }[], setups: Record<string, MachineSetup>, ids: string[]): string[] {
  return ids.map((id) => {
    const lane = lanes[Number(id.replace("lane-", ""))]!;
    const setup = setups[id];
    const parts = [baseName(lane.displayModel ?? lane.model), setup?.engine ?? "engine not reported", setup?.quant ?? null].filter((x): x is string => !!x);
    return `  ${lane.label}: ${parts.join(", ")}`;
  });
}

/** How each kind of question went, one row per kind, one column per machine. Empty for IFEval, which has 25 kinds. */
export function formatGroups(file: QualityFile): string {
  if (file.benchmark.id === "ifeval") return "";
  const kinds = [...new Set(file.machines.flatMap((m) => Object.keys(m.result.byRule)))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  if (kinds.length <= 1) return "";
  const head = ["KIND", ...file.machines.map((m) => m.label)];
  const rows = [head, ...kinds.map((k) => [k, ...file.machines.map((m) => {
    const e = m.result.byRule[k];
    return e ? `${pct(e.strict / e.total)} (${e.strict}/${e.total})` : "-";
  })])];
  const widths = head.map((_, c) => Math.max(...rows.map((r) => r[c]!.length)));
  return rows.map((r) => r.map((cell, c) => cell.padEnd(widths[c]!)).join("  ")).join("\n");
}

/** Builds SciCode's sandbox image from quality/scicode/sandbox/ the first time, so the first run needs no extra step. */
export async function ensureSandboxImage(docker: string): Promise<{ ok: true } | { ok: false; error: string }> {
  let inspect: number;
  try {
    inspect = await Bun.spawn([docker, "image", "inspect", SANDBOX_IMAGE], { stdout: "ignore", stderr: "ignore" }).exited;
  } catch {
    return { ok: false, error: `SciCode runs the model's code inside a container, and "${docker}" was not found. Install Docker Desktop, OrbStack or Docker Engine (or pass --docker podman).` };
  }
  if (inspect === 0) return { ok: true };
  console.log(`Building the SciCode sandbox image ${SANDBOX_IMAGE} (once; a few minutes)...`);
  const build = Bun.spawn([docker, "build", "-t", SANDBOX_IMAGE, resolve(PROJECT_ROOT, "quality/scicode/sandbox")], { stdout: "inherit", stderr: "inherit" });
  if ((await build.exited) !== 0) return { ok: false, error: `Building ${SANDBOX_IMAGE} failed (see above). Is the ${docker} daemon running?` };
  return { ok: true };
}

/**
 * Each machine once per thinking setting, as machines of their own ("CMP 170HX (thinking low)"), so the run,
 * the file and the page treat the settings like any other comparison.
 */
export function laneLevels(config: RaceConfig, ids: string[], levels: Thinking[]): { config: RaceConfig; laneThinking: Thinking[]; from: string[]; groups: string[][] } {
  const lanes: RaceConfig["lanes"] = [];
  const laneThinking: Thinking[] = [];
  const from: string[] = [];
  const groups = levels.map(() => [] as string[]);
  for (const id of ids) {
    const lane = config.lanes[Number(id.replace("lane-", ""))]!;
    levels.forEach((level, g) => {
      groups[g]!.push(`lane-${lanes.length}`);
      lanes.push({ ...lane, label: `${lane.label} (thinking ${level})` });
      laneThinking.push(level);
      from.push(id);
    });
  }
  return { config: { ...config, lanes }, laneThinking, from, groups };
}

/** `--resume [file]` stands alone: everything else comes from the file. */
export function parseResume(argv: string[]): { resume: false } | { resume: true; file: string | null } | { error: string } {
  if (!argv.includes("--resume")) return { resume: false };
  const rest = argv.filter((a) => a !== "--resume");
  if (rest.length > 1 || rest.some((a) => a.startsWith("--"))) return { error: "--resume goes on its own (or with the .partial.jsonl file to finish): the rest of the run's settings are in that file." };
  return { resume: true, file: rest[0] ?? null };
}

const RESULTS_DIR = resolve(PROJECT_ROOT, "results");

/** What the test started that has to be closed again, however it ends. */
interface Started {
  orbstack?: OrbStackWatch;
}

async function main(started: Started): Promise<number> {
  let argv = process.argv.slice(2);
  const asksResume = parseResume(argv);
  if ("error" in asksResume) {
    console.error(asksResume.error);
    return 2;
  }
  let earlier: PartialRun | null = null;
  let partial: PartialFile | null = null;
  if (asksResume.resume) {
    const path = await findPartial(RESULTS_DIR, asksResume.file);
    earlier = path ? await loadPartial(path) : null;
    if (!path || !earlier) {
      console.error(asksResume.file ? `${asksResume.file} is not an unfinished quality run.` : "No unfinished quality run in results/.");
      return 1;
    }
    partial = new PartialFile(path);
    argv = earlier.header.argv;
    console.log(`Finishing the run started ${earlier.header.createdAt.slice(0, 16).replace("T", " ")} UTC: bun run quality ${argv.join(" ")}`);
    console.log(`${earlier.kept} answer(s) kept${earlier.retry > 0 ? `, ${earlier.retry} with no reply or no grade will be asked again` : ""}.`);
  }
  const parsed = parseQualityArgs(argv);
  if (!parsed.ok) {
    console.error(parsed.error);
    return 2;
  }
  const { args } = parsed;
  const suite = SUITES[args.suite];
  const loaded = await loadConfig();
  let judge: JudgeConfig | undefined;
  if (suite.judged) {
    const j = resolveJudge(args, withServedModels(loaded.config, await readLanesState()).lanes);
    if (!j.ok) {
      console.error(j.error);
      return 2;
    }
    judge = j.judge;
    console.log(`Judge: ${judge.label} (${baseName(judge.model)}). Every answer is graded by this model, so say so whenever you publish a score.`);
  }
  let sandbox: ReturnType<typeof dockerSandbox> | undefined;
  if (suite.sandboxed) {
    const data = sciCodeDataReady();
    if (!data.ok) {
      console.error(data.error);
      return 1;
    }
    started.orbstack = await watchOrbStack({ docker: args.docker });
    const ready = await ensureSandboxImage(args.docker);
    if (!ready.ok) {
      console.error(ready.error);
      return 1;
    }
    sandbox = dockerSandbox({ h5File: data.file, docker: args.docker });
  }
  const built = await loadSuite(args.suite, {
    limit: args.limit, sizes: args.sizes, charsPerToken: loaded.config.charsPerToken,
    ...(judge ? { judge } : {}), textOnly: args.textOnly,
    ...(sandbox ? { sandbox } : {}), sandboxTimeoutMs: args.sandboxTimeoutSec * 1000, withBackground: args.background,
  });
  if (!built.ok) {
    console.error(built.error);
    return 1;
  }
  const questions = built.questions;
  if (loaded.usedExample) console.error("No race.config.json yet, so this would ask the example mock machines. Add your machines first.");
  const config: RaceConfig = { ...loaded.config, ...(args.thinking !== undefined ? { thinking: args.thinking } : {}), maxTokens: args.maxTokens };
  const named = laneIdsFor(config, args.machines);
  if (!named.ok) {
    console.error(named.error);
    return 2;
  }
  const own = withServedModels(config, await readLanesState());
  const ownSetups = await setupFor(own, named.ids);
  const thinking = config.thinking ?? "auto";
  const split = laneLevels(own, named.ids, args.levels ?? [thinking]);
  // One setting is the ordinary run, with the machines and ids they always had.
  const served = args.levels ? split.config : own;
  const groups = args.levels ? split.groups : [named.ids];
  const picked = { ids: groups.flat() };
  const levelOf = (laneId: string): Thinking => (args.levels ? split.laneThinking[Number(laneId.replace("lane-", ""))]! : thinking);
  const asked = {
    setups: args.levels ? Object.fromEntries(split.from.flatMap((id, i) => (ownSetups.setups[id] ? [[`lane-${i}`, ownSetups.setups[id]!]] : []))) : ownSetups.setups,
  };
  const laneRun = (laneId: string) => {
    const lane = served.lanes[Number(laneId.replace("lane-", ""))]!;
    return { laneId, lane, extraBody: extraBodyFor(lane, levelOf(laneId), asked.setups[laneId]?.engine ?? lane.engine) };
  };
  console.log("Machines:\n" + describeMachines(served.lanes, asked.setups, picked.ids).join("\n"));
  if (suite.vision) {
    for (const id of picked.ids) {
      if (asked.setups[id]?.vision === false) console.error(`  ${served.lanes[Number(id.replace("lane-", ""))]!.label} says its model does not take pictures: its answers will come back as NO REPLY.`);
    }
  }
  console.log(`Asking ${picked.ids.length} machine(s) ${questions.length} ${suite.name} question(s), ${args.streams} at a time each. Reply limit ${args.maxTokens} tokens, thinking ${(args.levels ?? [thinking]).join(", then ")}.`);
  const options: Record<string, string | number | boolean> = {};
  if (suite.sandboxed) Object.assign(options, { background: args.background, sandboxTimeoutSec: args.sandboxTimeoutSec, sandboxImage: SANDBOX_IMAGE });
  if (args.suite === "hle") options.textOnly = args.textOnly;
  const fingerprint: Fingerprint = {
    test: args.suite,
    questions: questionsHash(questions),
    "reply limit": args.maxTokens,
    machines: JSON.stringify(picked.ids.map((id) => { const l = laneRun(id).lane; return [id, l.label, l.model]; })),
    "request settings": hashOf(picked.ids.map((id) => laneRun(id).extraBody ?? null)),
    judge: judge ? `${judge.label} ${judge.model}` : "",
    options: JSON.stringify(options),
  };
  // The finished file keeps the time the run started, so finishing it twice replaces it instead of leaving two.
  const createdAt = earlier?.header.createdAt ?? new Date().toISOString();
  if (earlier) {
    const changed = fingerprintDiff(earlier.header.fingerprint, fingerprint);
    if (changed.length > 0) {
      console.error(`This run cannot be finished: what it asks has changed since it started (${changed.join(", ")}). Mixing the two would score neither. Put it back, or start a new run.`);
      return 1;
    }
    partial!.startSession();
  } else {
    partial = await PartialFile.create(RESULTS_DIR, { format: PARTIAL_FORMAT, version: 1, createdAt, argv, fingerprint });
  }

  // The first Ctrl-C stops asking and says how to carry on; a second ends the program at once.
  const stop = new AbortController();
  const onSignal = () => (stop.signal.aborted ? process.exit(130) : stop.abort());
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  const results: MachineQuality[] = [];
  // Thinking settings run one after another: two at once on one machine would slow each other down.
  for (const group of groups) {
    if (stop.signal.aborted) break;
    if (args.levels) console.log(`\nThinking ${levelOf(group[0]!)}:`);
    results.push(...await runQuality({
      lanes: group.map(laneRun),
      questions,
      maxTokens: args.maxTokens,
      streams: args.streams,
      timeoutMs: 300_000,
      signal: stop.signal,
      ...(earlier ? { done: earlier.done, earlierBusySec: earlier.busySec } : {}),
      onOutcome: (laneId, index, outcome, busySec) => partial!.add(laneId, index, outcome, busySec),
      onProgress: (laneId, done, total) => {
        if (done === total || done % 10 === 0) console.log(`  ${served.lanes[Number(laneId.replace("lane-", ""))]!.label}: ${done}/${total}`);
      },
    }));
  }
  process.off("SIGINT", onSignal);
  process.off("SIGTERM", onSignal);
  if (stop.signal.aborted) {
    console.log(`\nStopped. Every finished answer is saved. Carry on with:  bun run quality --resume`);
    return 130;
  }
  results.sort((a, b) => picked.ids.indexOf(a.laneId) - picked.ids.indexOf(b.laneId));
  const file = buildQualityFile({ suite, sizes: args.sizes, config: served, setups: asked.setups, results, questions: questions.length, maxTokens: args.maxTokens, thinking: args.levels ? "mixed" : thinking, ...(args.levels ? { laneThinking: split.laneThinking } : {}), tool: await toolInfo(), ...(judge ? { judge } : {}), options, now: new Date(createdAt) });
  const stamp = stampOf(file.createdAt);
  await mkdir(RESULTS_DIR, { recursive: true });
  await writeFile(resolve(RESULTS_DIR, `quality-${stamp}.json`), JSON.stringify(file, null, 2) + "\n");
  const unanswered = results.reduce((n, r) => n + r.errors + (r.ungraded ?? 0), 0);
  if (unanswered === 0) await partial!.remove();
  console.log("\n" + formatTable(file));
  for (const line of comparisonLines(file)) console.log(line);
  const cost = formatCost(file);
  if (cost) console.log("\n" + cost + (args.streams > 1 ? `\nSeconds are with ${args.streams} questions at once, so compare them only with runs that did the same.` : ""));
  console.log(`\nSaved results/quality-${stamp}.json.`);
  if (unanswered > 0) console.log(`${unanswered} question(s) got no reply or no grade and count as not right. To ask only those again:  bun run quality --resume`);
  const kinds = formatGroups(file);
  if (kinds) console.log("\n" + kinds);
  console.log(`\n${suite.name}. Source: ${suite.source}. Licence: ${suite.license}.`);
  if (judge) console.log(`Graded by ${judge.label} (${baseName(judge.model)}), not by code. NOT GRADED counts questions the judge did not answer; they are counted as not right.`);
  if (suite.sandboxed) console.log("PROBLEMS RIGHT counts a problem only when every step passed its tests; STEPS RIGHT is the share of steps that passed. Each step's result is in the results file.");
  console.log("A model with a short reply limit can lose points just for running out of room: see CUT OFF. Say which test and how many questions whenever you publish a score.");
  return results.every((r) => r.answered > 0) ? 0 : 1;
}

if (import.meta.main) {
  const started: Started = {};
  let code = 1;
  try {
    code = await main(started);
  } catch (e) {
    console.error(e);
  }
  await started.orbstack?.release();
  process.exit(code);
}
