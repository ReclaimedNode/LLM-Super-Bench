/**
 * `bun run tbench` -- Terminal-Bench on your machines, through its own harness (Harbor), read back
 * into an ordinary results/quality-<time>.json so it sits beside the other tests.
 *
 *   bun run tbench --machines "Mac Studio" --n-tasks 10            a first, short run
 *   bun run tbench --machines "Mac Studio,CMP 170HX" --concurrent 2
 *   bun run tbench --dry-run                                        print the Harbor commands only
 *   bun run tbench --yes ...                                        let Harbor answer its own questions (unattended runs)
 *   bun run tbench import --job "Mac Studio=results/tbench/<job>"   read in a run made earlier
 *
 * An agent (mini-swe-agent by default, the one Artificial Analysis uses) works in a Docker container on
 * each task, using the machine's model through its OpenAI-compatible address; the task's own tests decide
 * pass or fail in a separate container. Nothing here re-implements the harness or the grading.
 *
 * Needs, on the computer that runs this: Harbor (`uv tool install harbor` or `pip install harbor`) and
 * Docker. A task can take many model calls, so at local speeds a full run is hours per machine; start
 * with --n-tasks and raise --timeout-multiplier for slow machines (a task that times out counts as failed).
 * Exit status: 0 when it finished, 1 when it could not, 2 for bad arguments.
 */

import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { setupFor } from "../asked.ts";
import { PROJECT_ROOT, loadConfig } from "../config.ts";
import { readLanesState, withServedModels } from "../lanes.ts";
import { laneIdsFor } from "../sweepcli.ts";
import { toolInfo } from "../toolinfo.ts";
import type { LaneConfig, RaceConfig } from "../types.ts";
import { buildQualityFile, formatTable } from "./cli.ts";
import type { QualityFile } from "./cli.ts";
import { watchOrbStack } from "./orbstack.ts";
import { summarize } from "./runner.ts";
import type { MachineQuality, QuestionOutcome } from "./runner.ts";
import { SUITES } from "./suites.ts";

export interface TbenchArgs {
  mode: "run" | "import";
  machines: string[] | null;
  dataset: string;
  agent: string;
  attempts: number;
  concurrent: number;
  nTasks: number | null;
  timeoutMultiplier: number;
  harbor: string;
  dryRun: boolean;
  /** Pass --yes to Harbor, so its own questions (such as passing host environment to a task) do not stop an unattended run. */
  yes: boolean;
  /** For import: machine name and Harbor job folder. */
  jobs: { label: string; dir: string }[];
}

const list = (v: string) => v.split(",").map((s) => s.trim()).filter((s) => s !== "");
const whole = (v: number, min: number, max: number) => Number.isInteger(v) && v >= min && v <= max;

export function parseTbenchArgs(argv: string[]): { ok: true; args: TbenchArgs } | { ok: false; error: string } {
  const args: TbenchArgs = {
    mode: "run", machines: null, dataset: "terminal-bench@2.0", agent: "mini-swe-agent", attempts: 1, concurrent: 1,
    nTasks: null, timeoutMultiplier: 1, harbor: "harbor", dryRun: false, yes: false, jobs: [],
  };
  let i = 0;
  if (argv[0] === "import" || argv[0] === "run") args.mode = argv[i++] as TbenchArgs["mode"];
  for (; i < argv.length; i++) {
    const a = argv[i]!;
    const next = () => argv[++i] ?? "";
    switch (a) {
      case "--machines": args.machines = list(next()); break;
      case "--dataset": args.dataset = next(); break;
      case "--agent": args.agent = next(); break;
      case "--attempts": args.attempts = Number(next()); break;
      case "--concurrent": args.concurrent = Number(next()); break;
      case "--n-tasks": args.nTasks = Number(next()); break;
      case "--timeout-multiplier": args.timeoutMultiplier = Number(next()); break;
      case "--harbor": args.harbor = next(); break;
      case "--dry-run": args.dryRun = true; break;
      case "--yes": args.yes = true; break;
      case "--job": {
        const v = next();
        const eq = v.indexOf("=");
        if (eq < 1 || eq === v.length - 1) return { ok: false, error: '--job takes "<machine name>=<Harbor job folder>".' };
        args.jobs.push({ label: v.slice(0, eq).trim(), dir: v.slice(eq + 1).trim() });
        break;
      }
      default: return { ok: false, error: `Unknown option ${a}. Options: --machines, --dataset, --agent, --attempts, --concurrent, --n-tasks, --timeout-multiplier, --harbor, --dry-run, --yes; import --job "<machine>=<folder>".` };
    }
  }
  if (args.mode === "import" && args.jobs.length === 0) return { ok: false, error: 'import needs at least one --job "<machine name>=<Harbor job folder>".' };
  if (args.mode === "run" && args.jobs.length > 0) return { ok: false, error: "--job is for import: bun run tbench import --job ..." };
  if (!/^[\w.@/-]+$/.test(args.dataset)) return { ok: false, error: "--dataset takes a Harbor dataset name such as terminal-bench@2.0." };
  if (!/^[\w.-]+$/.test(args.agent)) return { ok: false, error: "--agent takes a Harbor agent name such as mini-swe-agent or terminus-2." };
  if (!/^[\w./-]+$/.test(args.harbor)) return { ok: false, error: "--harbor takes the command to run Harbor." };
  if (!whole(args.attempts, 1, 10)) return { ok: false, error: "--attempts must be a whole number from 1 to 10." };
  if (!whole(args.concurrent, 1, 32)) return { ok: false, error: "--concurrent must be a whole number from 1 to 32." };
  if (args.nTasks !== null && !whole(args.nTasks, 1, 10_000)) return { ok: false, error: "--n-tasks must be a whole number from 1." };
  if (!(args.timeoutMultiplier >= 0.1 && args.timeoutMultiplier <= 100)) return { ok: false, error: "--timeout-multiplier must be from 0.1 to 100." };
  return { ok: true, args };
}

/** The Harbor command for one machine. Pure, so it can be tested. The model is reached through its own OpenAI-compatible address. */
export function harborCommand(lane: Pick<LaneConfig, "baseUrl" | "model">, a: TbenchArgs, o: { jobsDir: string; jobName: string }): string[] {
  return [
    a.harbor, "run",
    "--dataset", a.dataset,
    "--agent", a.agent,
    "--model", `openai/${lane.model}`,
    "--base-url", `${lane.baseUrl.replace(/\/+$/, "")}/v1`,
    "--n-concurrent", String(a.concurrent),
    "--n-samples", String(a.attempts),
    "--agent-timeout-multiplier", String(a.timeoutMultiplier),
    "--jobs-dir", o.jobsDir,
    "--job-name", o.jobName,
    ...(a.nTasks !== null ? ["--n-tasks", String(a.nTasks)] : []),
    ...(a.yes ? ["--yes"] : []),
  ];
}

/** What one Harbor trial (one attempt at one task) left in its result.json, as far as a score needs it. */
export interface Trial {
  task: string;
  trial: string;
  reward: number | null;
  error: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  agentSec: number | null;
}

const seconds = (t: unknown): number | null => {
  const timing = t as { started_at?: unknown; finished_at?: unknown } | null | undefined;
  if (typeof timing?.started_at !== "string" || typeof timing.finished_at !== "string") return null;
  const s = (Date.parse(timing.finished_at) - Date.parse(timing.started_at)) / 1000;
  return Number.isFinite(s) && s >= 0 ? s : null;
};

/** One trial's result.json, or null when the file is something else (the job's own result.json). */
export function readTrial(raw: unknown): Trial | null {
  const r = raw as Record<string, unknown>;
  if (typeof r?.task_name !== "string" || typeof r.trial_name !== "string") return null;
  const rewards = (r.verifier_result as { rewards?: Record<string, unknown> } | null | undefined)?.rewards;
  const values = rewards ? Object.values(rewards).filter((v): v is number => typeof v === "number") : [];
  const reward = rewards && typeof rewards.reward === "number" ? rewards.reward : values.length > 0 ? values[0]! : null;
  const ex = r.exception_info as { exception_type?: unknown; exception_message?: unknown } | null | undefined;
  const agent = r.agent_result as { n_input_tokens?: unknown; n_output_tokens?: unknown } | null | undefined;
  return {
    task: r.task_name,
    trial: r.trial_name,
    reward,
    error: ex ? `${String(ex.exception_type ?? "error")}: ${String(ex.exception_message ?? "").slice(0, 200)}` : null,
    inputTokens: typeof agent?.n_input_tokens === "number" ? agent.n_input_tokens : null,
    outputTokens: typeof agent?.n_output_tokens === "number" ? agent.n_output_tokens : null,
    agentSec: seconds(r.agent_execution),
  };
}

/** Every trial under a Harbor job folder (one level of trial folders, each with result.json). */
export async function readJob(dir: string): Promise<Trial[]> {
  const trials: Trial[] = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(join(dir, e.name, "result.json"), "utf8"));
    } catch {
      continue; // A trial that never finished has no result yet.
    }
    const t = readTrial(raw);
    if (t) trials.push(t);
  }
  return trials.sort((a, b) => a.task.localeCompare(b.task) || a.trial.localeCompare(b.trial));
}

/**
 * Trials as quality outcomes. A task passes when its tests gave full reward. A trial that ended in an
 * error with no reward is counted as failed (NO REPLY), as the harness itself counts it.
 */
export function trialsToQuality(laneId: string, trials: Trial[]): MachineQuality {
  const outcomes: QuestionOutcome[] = trials.map((t) => {
    const passed = t.reward !== null && t.reward >= 1;
    return {
      key: t.trial,
      strict: passed,
      loose: passed,
      rules: [{ id: "tasks", strict: passed, loose: passed }],
      empty: false,
      truncated: false,
      thinkingOnly: false,
      error: t.reward === null ? (t.error ?? "no result from the task's tests") : null,
      response: "",
      detail: `${t.task}: reward ${t.reward ?? "none"}${t.error ? `; ${t.error}` : ""}${t.agentSec !== null ? `; agent ${Math.round(t.agentSec)}s` : ""}${t.outputTokens !== null ? `; ${t.outputTokens} output tokens` : ""}`,
    };
  });
  return summarize(laneId, trials.length, outcomes);
}

const median = (xs: number[]): number | null => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

/** A results file for Terminal-Bench, in the same shape as every other test's. */
export function tbenchFile(o: { config: RaceConfig; laneIds: string[]; trials: Trial[][]; args: TbenchArgs; jobs: string[]; tool?: QualityFile["tool"]; now?: Date }): QualityFile {
  const results = o.laneIds.map((id, i) => trialsToQuality(id, o.trials[i]!));
  const tasks = new Set(o.trials.flat().map((t) => t.task)).size;
  const file = buildQualityFile({
    suite: SUITES["terminal-bench"],
    config: o.config,
    setups: {},
    results,
    questions: tasks,
    maxTokens: 0,
    thinking: o.config.thinking ?? "auto",
    ...(o.tool ? { tool: o.tool } : {}),
    options: {
      harness: "Harbor",
      dataset: o.args.dataset,
      agent: o.args.agent,
      attemptsPerTask: o.args.attempts,
      ...Object.fromEntries(o.laneIds.map((id, i) => [`job:${id}`, o.jobs[i]!])),
      // The median time the agent spent on a task, per machine, where the harness recorded it.
      ...Object.fromEntries(
        o.laneIds.flatMap((id, i) => {
          const m = median(o.trials[i]!.map((t) => t.agentSec).filter((s): s is number => s !== null));
          return m === null ? [] : [[`medianAgentSec:${id}`, Math.round(m)]];
        }),
      ),
    },
    ...(o.now ? { now: o.now } : {}),
  });
  return file;
}

async function save(file: QualityFile): Promise<string> {
  const stamp = file.createdAt.replace(/[:.]/g, "-");
  await mkdir(resolve(PROJECT_ROOT, "results"), { recursive: true });
  const path = resolve(PROJECT_ROOT, `results/quality-${stamp}.json`);
  await writeFile(path, JSON.stringify(file, null, 2) + "\n");
  return relative(PROJECT_ROOT, path);
}

function report(file: QualityFile, saved: string): void {
  console.log("\n" + formatTable(file));
  console.log(`\nSaved ${saved}.`);
  console.log(`Terminal-Bench (${file.options?.dataset}, agent ${file.options?.agent}), ${file.benchmark.questions} task(s). NO REPLY counts attempts that ended in an error before the task's tests ran; they are counted as failed.`);
}

async function main(): Promise<number> {
  const parsed = parseTbenchArgs(process.argv.slice(2));
  if (!parsed.ok) {
    console.error(parsed.error);
    return 2;
  }
  const { args } = parsed;
  const loaded = await loadConfig();
  const served = withServedModels(loaded.config, await readLanesState());

  if (args.mode === "import") {
    const lanes: LaneConfig[] = [];
    const trials: Trial[][] = [];
    for (const job of args.jobs) {
      const dir = resolve(process.cwd(), job.dir);
      const found = await readJob(dir).catch(() => null);
      if (!found || found.length === 0) {
        console.error(`No finished Harbor trials in ${job.dir} (expected one folder per trial, each with result.json).`);
        return 1;
      }
      const known = served.lanes.find((l) => l.label.toLowerCase() === job.label.toLowerCase());
      lanes.push(known ?? ({ label: job.label, baseUrl: "", model: "(not in race.config.json)" } as LaneConfig));
      trials.push(found);
    }
    const config: RaceConfig = { ...served, lanes };
    const file = tbenchFile({ config, laneIds: lanes.map((_, i) => `lane-${i}`), trials, args, jobs: args.jobs.map((j) => j.dir), tool: await toolInfo() });
    report(file, await save(file));
    return 0;
  }

  const picked = laneIdsFor(served, args.machines);
  if (!picked.ok) {
    console.error(picked.error);
    return 2;
  }
  const jobsDir = resolve(PROJECT_ROOT, "results/tbench");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const plans = picked.ids.map((id) => {
    const lane = served.lanes[Number(id.replace("lane-", ""))]!;
    const jobName = `${stamp}-${lane.label.replace(/[^A-Za-z0-9_-]+/g, "_")}`;
    return { id, lane, jobName, cmd: harborCommand(lane, args, { jobsDir, jobName }) };
  });
  for (const p of plans) console.log(`${p.lane.label}:\n  ${p.cmd.map((c) => (/\s/.test(c) ? JSON.stringify(c) : c)).join(" ")}`);
  if (args.dryRun) return 0;

  try {
    if ((await Bun.spawn([args.harbor, "--version"], { stdout: "ignore", stderr: "ignore" }).exited) !== 0) throw new Error();
  } catch {
    console.error(`"${args.harbor}" was not found. Install Harbor (uv tool install harbor, or pip install harbor) and Docker, then run this again.`);
    return 1;
  }
  await setupFor(served, picked.ids).catch(() => null);
  const trials: Trial[][] = [];
  // Stopping waits for Harbor to end, so what it started can be closed. Ctrl-C reaches Harbor by itself; SIGTERM
  // (the page's STOP) has to be passed on. A second one ends this at once.
  let child: ReturnType<typeof Bun.spawn> | null = null;
  let stopped = false;
  const onSignal = (signal: NodeJS.Signals) => {
    if (stopped) process.exit(130);
    stopped = true;
    if (signal === "SIGTERM") child?.kill("SIGTERM");
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  const orbstack = await watchOrbStack();
  try {
    // One machine at a time: every task already runs its own containers, and two agents at once on one computer would slow both.
    for (const p of plans) {
      if (stopped) break;
      console.log(`\n=== ${p.lane.label} (${new Date().toLocaleTimeString()})`);
      const env = { ...process.env, OPENAI_API_KEY: p.lane.apiKey ?? process.env.OPENAI_API_KEY ?? "local" };
      child = Bun.spawn(p.cmd, { stdout: "inherit", stderr: "inherit", env });
      const code = await child.exited;
      child = null;
      if (stopped) break;
      const found = await readJob(join(jobsDir, p.jobName)).catch(() => [] as Trial[]);
      if (code !== 0) console.error(`Harbor exited with status ${code} for ${p.lane.label}; reading the trials it finished.`);
      trials.push(found);
    }
  } finally {
    await orbstack.release();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
  if (stopped) {
    console.log("\nStopped, and nothing was saved. Trials that finished are in results/tbench/. To save them:  bun run tbench import --job \"<machine>=<job folder>\"");
    return 130;
  }
  if (trials.every((t) => t.length === 0)) {
    console.error("No trial finished on any machine, so nothing was saved.");
    return 1;
  }
  const file = tbenchFile({ config: served, laneIds: picked.ids, trials, args, jobs: plans.map((p) => relative(PROJECT_ROOT, join(jobsDir, p.jobName))), tool: await toolInfo() });
  report(file, await save(file));
  return 0;
}

if (import.meta.main) process.exit(await main());
