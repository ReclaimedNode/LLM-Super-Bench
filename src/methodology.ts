/**
 * `bun run methodology` -- the same numbered tests, run the same way every time. METHODOLOGY.md is the written version.
 *
 *   bun run methodology list
 *   bun run methodology check   --machine "CMP 170HX"
 *   bun run methodology run     --machine "CMP 170HX"                  every core step, in order
 *   bun run methodology run     --machine "CMP 170HX" --steps M01,M05  only these (an optional step runs only when named)
 *   bun run methodology resume                                         finish the newest run that was stopped
 *   bun run methodology compare results/methodology-A.json results/methodology-B.json
 *
 * The steps are in methodology/steps.json. They are only ever added to: test/methodology.test.ts reads every version of
 * that file in Git's history and fails if a step that was once there has changed, moved or gone.
 *
 * Exit status: run and resume 0 when every step finished; compare 0 when every figure repeated; 1 otherwise; 2 for bad arguments.
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setupFor } from "./asked.ts";
import { PROJECT_ROOT, loadConfig } from "./config.ts";
import type { MachineSetup } from "./details.ts";
import { readLanesState, withServedModels } from "./lanes.ts";
import { watchMemory } from "./memory.ts";
import { preflightLane } from "./preflight.ts";
import { PRESET_IDS, buildPrompt } from "./prompt.ts";
import { loadSuite } from "./quality/suites.ts";
import type { SuiteId } from "./quality/suites.ts";
import { hashOf, questionsHash } from "./quality/partial.ts";
import { compareAnswers, compareSentence } from "./stats.ts";
import { laneIdsFor } from "./sweepcli.ts";
import { sizeAndKind } from "./texts.ts";
import type { TextKind } from "./texts.ts";
import { textTable } from "./testfile.ts";
import { openingMessage, parseAgentArgs, turnMessage } from "./tests/agent.ts";
import { pause, readOptions } from "./tests/common.ts";
import { ORDER_SCHEMA, orderTask, parseJsonArgs, taskPrompt } from "./tests/json.ts";
import { arrivals, parseLoadArgs } from "./tests/load.ts";
import { parseSoakArgs } from "./tests/soak.ts";
import { toolInfo } from "./toolinfo.ts";
import type { LaneConfig, PresetId, RaceConfig } from "./types.ts";

export interface Step {
  /** Permanent. A number is never used again for something else. */
  id: string;
  added: string;
  name: string;
  question: string;
  /** Core steps run by default. The others need something installed, or take hours, and run only when named. */
  core: boolean;
  /** Files (with a /) or programs it needs. */
  needs: string[];
  /** The whole command, every setting written out, so a changed default cannot change a step. */
  command: string[];
  /** How far a figure may move between two runs of the same setup and still count as repeated. */
  tolerancePct: number;
  /** Fingerprint of everything the step sends, or null when that is downloaded (then the download's own is recorded) or another program's. */
  inputs: string | null;
}

export interface StepFile {
  format: string;
  version: number;
  /** Settings every step runs under, whatever race.config.json says. */
  pinned: { temperature: number; charsPerToken: number; promptFile: string; maxConcurrency: number; requestTimeoutMs: number; preflightTimeoutMs: number; cooldownSec: number };
  steps: Step[];
}

export const STEPS_PATH = resolve(PROJECT_ROOT, "methodology/steps.json");
const RESULTS = resolve(PROJECT_ROOT, "results");
const RECORD_NAME = /^methodology-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json$/;
export const RECORD_FORMAT = "llm-super-bench-methodology";

export async function loadSteps(path: string = STEPS_PATH): Promise<StepFile> {
  return JSON.parse(await readFile(path, "utf8")) as StepFile;
}

/** Every way `now` breaks the rule that steps are only added at the end. Empty when it keeps it. */
export function appendOnlyProblems(before: StepFile, now: StepFile): string[] {
  const out: string[] = [];
  if (JSON.stringify(before.pinned) !== JSON.stringify(now.pinned)) out.push("the pinned settings changed, which changes every step");
  before.steps.forEach((old, i) => {
    const same = now.steps[i];
    if (!same) out.push(`${old.id} is gone`);
    else if (same.id !== old.id) out.push(`${old.id} was at position ${i + 1} and ${same.id} is there now`);
    else if (JSON.stringify(same) !== JSON.stringify(old)) out.push(`${old.id} changed`);
  });
  return out;
}

// ------------------------------------------------------------------ what a step sends

const option = (command: string[], name: string) => { const i = command.indexOf(`--${name}`); return i < 0 ? undefined : command[i + 1]; };
const words = (v: string | undefined) => (v ?? "").split(",").filter((x) => x !== "");

/**
 * A fingerprint of what a step sends, run ids aside. It is kept in the step, so a change to a prompt, a made-up text,
 * the question picker or the arrival times is caught before it quietly turns an old step into a new one.
 */
export async function inputsOf(step: Step, pinned: StepFile["pinned"], sourceText: string): Promise<string | null> {
  const [kind, ...args] = step.command;
  const cpt = pinned.charsPerToken;
  const prompt = (preset: PresetId, text?: TextKind) => buildPrompt({ preset, sourceText, charsPerToken: cpt, runId: "ID", ...(text ? { text } : {}) }).text;
  if (kind === "sweep") {
    return hashOf(words(option(args, "text")).map((t) => words(option(args, "sizes")).map((s) => prompt(s as PresetId, t as TextKind))));
  }
  if (kind === "agent") {
    const p = parseAgentArgs(args);
    if (!p.ok) throw new Error(`${step.id}: ${p.error}`);
    return hashOf([openingMessage("ID", p.args.startTokens, cpt), ...Array.from({ length: p.args.turns }, (_, i) => turnMessage(i + 1, p.args.stepTokens, cpt))]);
  }
  if (kind === "load") {
    const p = parseLoadArgs(args);
    if (!p.ok) throw new Error(`${step.id}: ${p.error}`);
    // To a tenth of a millisecond: the last bits of a logarithm may differ between processors.
    return hashOf([p.args.rates.map((r) => arrivals(r, p.args).map((a) => [a.atSec.toFixed(4), a.size])), p.args.sizes.map((s) => prompt(s))]);
  }
  if (kind === "jsontest") {
    const p = parseJsonArgs(args);
    if (!p.ok) throw new Error(`${step.id}: ${p.error}`);
    return hashOf([ORDER_SCHEMA, Array.from({ length: p.tasks }, (_, n) => [taskPrompt(n, "ID"), orderTask(n).answer])]);
  }
  if (kind === "soak") {
    const p = parseSoakArgs(args);
    if (!p.ok) throw new Error(`${step.id}: ${p.error}`);
    return hashOf(prompt(p.size));
  }
  if (kind === "router") return hashOf(words(option(args, "sizes")).map((s) => prompt(s as PresetId)));
  const suite = option(args, "suite");
  if (kind === "quality" && (suite === "ifeval" || suite === "longctx")) {
    const q = await loadSuite(suite as SuiteId, { limit: option(args, "limit") ? Number(option(args, "limit")) : null, sizes: words(option(args, "sizes")).filter((s): s is PresetId => (PRESET_IDS as string[]).includes(s)), charsPerToken: cpt });
    if (!q.ok) throw new Error(`${step.id}: ${q.error}`);
    return questionsHash(q.questions);
  }
  return null;
}

/** The downloaded question files a step reads, by their SHA-256. A different download is a different test. */
export async function dataOf(step: Step): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const f of step.needs.filter((n) => n.includes("/") && n.endsWith(".jsonl"))) {
    const path = resolve(PROJECT_ROOT, f);
    if (existsSync(path)) out[f] = createHash("sha256").update(await readFile(path)).digest("hex");
  }
  return out;
}

// ------------------------------------------------------------------ getting ready

/** The saved machines with every race-wide setting replaced by the methodology's. The machines' own settings stay, and are recorded. */
export function pinnedConfig(config: RaceConfig, p: StepFile["pinned"]): RaceConfig {
  const { topP: _p, topK: _k, password: _w, ...rest } = config;
  return { ...rest, maxTokens: 512, thinking: "off", temperature: p.temperature, charsPerToken: p.charsPerToken, promptFile: p.promptFile, maxConcurrency: p.maxConcurrency, requestTimeoutMs: p.requestTimeoutMs, preflightTimeoutMs: p.preflightTimeoutMs };
}

export function commandFor(step: Step, names: { machine: string; router?: string; routerModel?: string }): string[] {
  const args = step.command.map((a) => (a === "{machine}" ? names.machine : a === "{router}" ? (names.router ?? "") : a));
  return step.command.includes("{router}") && names.routerModel ? [...args, "--router-model", names.routerModel] : args;
}

/** Requests the server is already working on, from vLLM's or TensorFold's /metrics or llama-server's /slots. Null when it does not say. */
export async function busyCount(lane: Pick<LaneConfig, "baseUrl" | "apiKey">, fetchImpl: typeof fetch = fetch): Promise<number | null> {
  const headers: Record<string, string> = lane.apiKey ? { Authorization: `Bearer ${lane.apiKey}` } : {};
  const get = async (path: string) => {
    try {
      const r = await fetchImpl(`${lane.baseUrl}${path}`, { headers, signal: AbortSignal.timeout(5000) });
      return r.ok ? await r.text() : null;
    } catch {
      return null;
    }
  };
  const found = [...((await get("/metrics")) ?? "").matchAll(/^(?:vllm:num_requests|tensorfold:requests)_(?:running|waiting)(?:\{[^}]*\})?\s+([\d.]+)/gm)];
  if (found.length > 0) return found.reduce((n, m) => n + Number(m[1]), 0);
  try {
    const slots = JSON.parse((await get("/slots")) ?? "null") as unknown;
    if (Array.isArray(slots) && slots.some((s) => typeof s?.is_processing === "boolean")) return slots.filter((s) => s.is_processing).length;
  } catch {
    /* it has no /slots, or not llama-server's */
  }
  return null;
}

/** What is missing for a step, in words that say how to get it. */
export function missingFor(step: Step, has: { file: (f: string) => boolean; program: (p: string) => boolean; router: boolean }): string[] {
  return step.needs.flatMap((n) => {
    if (n.includes("/") ? has.file(n) : n.startsWith("a second machine") ? has.router : has.program(n)) return [];
    const suite = /^quality\/([\w-]+)\/data\.jsonl$/.exec(n)?.[1];
    if (suite) return [`${step.id} needs its questions: press DOWNLOAD under TESTS on the page, or run bun run quality:fetch ${suite}`];
    if (n.startsWith("a second machine")) return [`${step.id} needs the router's name: --router "<its name in race.config.json>"`];
    return [`${step.id} needs ${n}, which was not found (see README.md)`];
  });
}

// ------------------------------------------------------------------ the record

export type StepStatus = "done" | "gaps" | "failed" | "stopped";
export interface StepRecord {
  id: string;
  status: StepStatus;
  startedAt: string;
  seconds: number;
  /** The result files it wrote, by name, in results/. */
  files: string[];
  /** Requests the server was already handling when it started. null: the server does not say. */
  busyBefore: number | null;
  data: Record<string, string>;
  /** An unfinished quality run a resume can pick up. */
  partial?: string;
}

export interface MethodologyRecord {
  format: typeof RECORD_FORMAT;
  version: 1;
  createdAt: string;
  machine: string;
  router?: string;
  routerModel?: string;
  tool: { version: string; commit: string | null; changed: boolean };
  client: string;
  model: string;
  setup: MachineSetup | null;
  /** Fingerprint of the machine's own extra request fields, so a change in them shows without printing them. */
  requestFields: string;
  /** The steps asked for, in order. */
  plan: string[];
  steps: StepRecord[];
}

const stampOf = (iso: string) => iso.replace(/[:.]/g, "-");
const save = async (r: MethodologyRecord) => {
  await mkdir(RESULTS, { recursive: true });
  await writeFile(resolve(RESULTS, `methodology-${stampOf(r.createdAt)}.json`), JSON.stringify(r, null, 2) + "\n");
};
const resultFiles = async (): Promise<Map<string, number>> => {
  const out = new Map<string, number>();
  for (const n of await readdir(RESULTS).catch(() => [] as string[])) if (/^(?:run-sweep|sweep|quality|test)-.+\.(?:json|csv|jsonl)$/.test(n)) out.set(n, Bun.file(resolve(RESULTS, n)).lastModified);
  return out;
};

/** The files that are new or newer than before, with an unfinished run kept apart from results. */
export function filesSince(before: Map<string, number>, after: Map<string, number>): { files: string[]; partial?: string } {
  const fresh = [...after].filter(([n, t]) => (before.get(n) ?? -1) < t).map(([n]) => n).sort();
  const partial = fresh.find((n) => n.endsWith(".partial.jsonl"));
  return { files: fresh.filter((n) => !n.endsWith(".jsonl")), ...(partial ? { partial } : {}) };
}

export function statusOf(o: { exit: number; stopped: boolean; files: string[]; partial?: string }): StepStatus {
  if (o.stopped) return "stopped";
  // Questions with no reply leave the run open, whatever the exit status: a score with holes is not a finished step.
  if (o.partial) return o.files.length > 0 ? "gaps" : "failed";
  return o.exit === 0 && o.files.length > 0 ? "done" : "failed";
}

async function changedCode(): Promise<boolean> {
  try {
    const p = Bun.spawn(["git", "status", "--porcelain", "--untracked-files=no"], { cwd: PROJECT_ROOT, stdout: "pipe", stderr: "ignore" });
    return (await new Response(p.stdout).text()).trim() !== "" || (await p.exited) !== 0;
  } catch {
    return true;
  }
}

interface RunOptions { machine: string; router?: string; routerModel?: string; plan: Step[]; file: StepFile; earlier?: MethodologyRecord; checkOnly?: boolean }

async function execute(o: RunOptions): Promise<number> {
  const { file } = o;
  const loaded = await loadConfig();
  if (loaded.usedExample) { console.error("No race.config.json yet. Add your machines first (bun run init, or the page)."); return 2; }
  const pinned = pinnedConfig(withServedModels(loaded.config, await readLanesState()), file.pinned);
  for (const name of [o.machine, ...(o.router ? [o.router] : [])]) {
    const p = laneIdsFor(pinned, [name]);
    if (!p.ok) { console.error(p.error); return 2; }
    if (name.includes(",")) { console.error(`"${name}" has a comma in its name, which the commands read as two machines. Rename it first.`); return 2; }
  }
  const laneId = (laneIdsFor(pinned, [o.machine]) as { ids: string[] }).ids[0]!;
  const lane = pinned.lanes[Number(laneId.slice(5))]!;

  // ---- everything that can be known before the first request
  const sourceText = (await readFile(resolve(PROJECT_ROOT, file.pinned.promptFile), "utf8")).replace(/\r\n/g, "\n");
  const stop: string[] = [];
  const warn: string[] = [];
  for (const s of o.plan) {
    if (s.inputs !== (await inputsOf(s, file.pinned, sourceText))) stop.push(`${s.id} would not send what it was defined to send: a prompt, a question file or the code that makes them has changed. Its results would not compare with earlier ones.`);
    stop.push(...missingFor(s, { file: (f) => existsSync(resolve(PROJECT_ROOT, f)), program: (p) => Bun.which(p) !== null, router: !!o.router }));
  }
  const ready = await preflightLane({ lane, timeoutMs: pinned.preflightTimeoutMs });
  (ready.ok ? console.log : console.error)(ready.message);
  if (!ready.ok) stop.push("The machine is not ready.");
  else if (ready.usageSupported !== true) warn.push("The server does not report token counts, so speeds are in chunks and do not compare with machines that do.");
  const setup = ready.ok ? ((await setupFor(pinned, [laneId])).setups[laneId] ?? null) : null;
  if (!lane.notes) warn.push(`${lane.label} has no notes. Put its launch command there (MANAGE MACHINES): the server cannot report most of it, and without it a run cannot be set up again.`);
  const tool = await toolInfo();
  const changed = await changedCode();
  if (changed) warn.push("The tool's own files have uncommitted changes (or this is not a Git copy), so the commit in the record does not fully say what ran.");
  const busy = ready.ok ? await busyCount(lane) : null;
  if (busy === null) warn.push("The server does not say whether it is busy. Make sure nothing else uses it while this runs.");
  else if (busy > 0) warn.push(`The server is handling ${busy} request(s) now. Stop whatever is using it.`);
  if (ready.ok) {
    const watch = watchMemory(pinned.lanes, [laneId]);
    try {
      for (const s of await watch.ready()) (s.ok ? console.log : warn.push.bind(warn))(s.message.replace("Its memory columns will be blank; the sweep is not affected.", "Memory, power and temperature will be blank."));
    } finally { watch.stop(); }
  }
  for (const w of warn) console.error(`Note: ${w}`);
  if (stop.length > 0) { for (const s of stop) console.error(`Stop: ${s}`); return 1; }

  const now: Pick<MethodologyRecord, "tool" | "client" | "model" | "setup" | "requestFields"> = {
    tool: { ...tool, changed }, client: `${process.platform} ${process.arch}, bun ${Bun.version}`, model: lane.displayModel ?? lane.model, setup, requestFields: hashOf(lane.extraBody ?? null),
  };
  if (o.earlier) {
    const diff = setupDifferences(o.earlier, now);
    if (diff.length > 0) { console.error(`Stop: this run cannot be finished, because the setup has changed since it started: ${diff.join("; ")}. Put it back, or start a new run.`); return 1; }
  }
  if (o.checkOnly) { console.log(`Ready: ${o.plan.map((s) => s.id).join(", ")} on ${lane.label}.`); return 0; }

  const record: MethodologyRecord = o.earlier ?? { format: RECORD_FORMAT, version: 1, createdAt: new Date().toISOString(), machine: lane.label, ...(o.router ? { router: o.router } : {}), ...(o.routerModel ? { routerModel: o.routerModel } : {}), ...now, plan: o.plan.map((s) => s.id), steps: [] };
  await save(record);

  // The steps read the machines from a file of their own for this run, so race.config.json is neither used as it is nor touched.
  // The name matches a pattern Git ignores, and only this user can read it: it may hold API keys.
  const configPath = resolve(PROJECT_ROOT, `race.config.methodology-${process.pid}.json`);
  await writeFile(configPath, JSON.stringify(pinned, null, 2), { mode: 0o600 });
  const halt = new AbortController();
  let child: ReturnType<typeof Bun.spawn> | null = null;
  const onInt = () => { halt.abort(); };
  const onTerm = () => { halt.abort(); child?.kill("SIGTERM"); };
  // Ctrl-C reaches the step as well, which saves what it has; this only has to wait for it.
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  // A Mac left alone goes to sleep in the middle of a run, and that looks like a slow server. This ends when we do.
  keepAwake();
  try {
    const left = o.plan.filter((s) => record.steps.find((r) => r.id === s.id)?.status !== "done");
    for (const [n, step] of left.entries()) {
      if (halt.signal.aborted) break;
      if (n > 0) {
        console.log(`\nCooling down for ${file.pinned.cooldownSec}s.`);
        await pause(file.pinned.cooldownSec * 1000, halt.signal);
      }
      let busyBefore = await busyCount(lane);
      for (let tries = 0; busyBefore !== null && busyBefore > 0 && tries < 30 && !halt.signal.aborted; tries++) {
        if (tries === 0) console.log(`${lane.label} is busy with ${busyBefore} request(s) that are not from this test. Waiting up to 5 minutes for it to be free.`);
        await pause(10_000, halt.signal);
        busyBefore = await busyCount(lane);
      }
      if (halt.signal.aborted) break;
      if (busyBefore) console.error(`Note: ${lane.label} is still busy. ${step.id} runs anyway, and the record says so.`);
      const earlier = record.steps.find((r) => r.id === step.id);
      const unfinished = earlier?.partial && existsSync(resolve(RESULTS, earlier.partial)) ? earlier.partial : null;
      const command = unfinished ? ["quality", "--resume", resolve(RESULTS, unfinished)] : commandFor(step, { machine: lane.label, router: o.router, routerModel: o.routerModel });
      console.log(`\n=== ${step.id} ${step.name} (${new Date().toLocaleTimeString()})\nbun run ${command.map((c) => (/^[\w.,@/-]+$/.test(c) ? c : JSON.stringify(c))).join(" ")}`);
      const before = await resultFiles();
      const startedAt = new Date().toISOString();
      const from = performance.now();
      child = Bun.spawn([process.execPath, "run", ...command], { cwd: PROJECT_ROOT, env: { ...process.env, RACE_CONFIG: configPath }, stdout: "inherit", stderr: "inherit", stdin: "inherit" });
      const exit = await child.exited;
      child = null;
      const wrote = filesSince(before, await resultFiles());
      // A resumed run with gaps left keeps the same unfinished file; it counts only while it is still there.
      const partial = wrote.partial ?? (unfinished && existsSync(resolve(RESULTS, unfinished)) ? unfinished : undefined);
      const done: StepRecord = {
        id: step.id, status: statusOf({ exit, stopped: halt.signal.aborted || exit === 130, files: wrote.files, partial }), startedAt: earlier && unfinished ? earlier.startedAt : startedAt,
        seconds: Math.round((performance.now() - from) / 1000) + (earlier && unfinished ? earlier.seconds : 0), files: wrote.files, busyBefore, data: await dataOf(step), ...(partial ? { partial } : {}),
      };
      record.steps = [...record.steps.filter((r) => r.id !== step.id), done].sort((a, b) => record.plan.indexOf(a.id) - record.plan.indexOf(b.id));
      await save(record);
      if (done.status === "stopped") break;
    }
  } finally {
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
    await rm(configPath, { force: true });
  }
  const rows = record.plan.map((id) => { const r = record.steps.find((x) => x.id === id); return [id, file.steps.find((s) => s.id === id)?.name ?? "", r?.status ?? "not run", r ? `${Math.round(r.seconds / 60)} min` : "", r?.files.filter((f) => f.endsWith(".json")).join(", ") ?? ""]; });
  console.log(`\n${textTable(["STEP", "NAME", "STATUS", "TIME", "RESULT"], rows)}`);
  const name = `results/methodology-${stampOf(record.createdAt)}.json`;
  console.log(`\nRecord: ${name}. The results are on the results page under SAVED ON THIS SERVER.`);
  const all = record.plan.every((id) => record.steps.find((r) => r.id === id)?.status === "done");
  if (!all) console.log("Not every step finished. Carry on with:  bun run methodology resume");
  return all ? 0 : 1;
}

/**
 * Keeps this computer from sleeping until the run ends: caffeinate on macOS, systemd-inhibit on Linux, and on Windows
 * the power request PowerShell can make. Each ends by itself when this process does. Where none is there, the run
 * still goes ahead, and the computer's own sleep setting decides.
 */
export function keepAwakeCommand(platform: string, pid: number): string[] | null {
  if (platform === "darwin") return ["caffeinate", "-i", "-w", String(pid)];
  if (platform === "linux") return Bun.which("systemd-inhibit") ? ["systemd-inhibit", "--what=idle:sleep", "--who=LLM-Super-Bench", "--why=A test is running", "--mode=block", "tail", `--pid=${pid}`, "-f", "/dev/null"] : null;
  if (platform === "win32") {
    // ES_CONTINUOUS | ES_SYSTEM_REQUIRED, held while this process lives.
    const script = `$s='[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);';$k=Add-Type -MemberDefinition $s -Name P -Namespace W -PassThru;$k::SetThreadExecutionState(0x80000001)|Out-Null;Wait-Process -Id ${pid}`;
    return ["powershell", "-NoProfile", "-NonInteractive", "-Command", script];
  }
  return null;
}

function keepAwake(): void {
  const argv = keepAwakeCommand(process.platform, process.pid);
  if (!argv) return;
  try {
    Bun.spawn(argv, { stdout: "ignore", stderr: "ignore", stdin: "ignore" }).unref();
  } catch {
    /* not there: the computer's own sleep setting decides */
  }
}

// ------------------------------------------------------------------ comparing two runs

/** What differs between two machines' setups, as sentences. The engine, model and flags decide a number as much as the hardware does. */
export function setupDifferences(a: Pick<MethodologyRecord, "model" | "setup" | "requestFields">, b: Pick<MethodologyRecord, "model" | "setup" | "requestFields">): string[] {
  const out: string[] = [];
  if (a.model !== b.model) out.push(`model ${a.model} / ${b.model}`);
  for (const k of ["engine", "modelFile", "quant", "build", "slots", "contextPerSlot", "notes"] as const) {
    const x = a.setup?.[k] ?? null;
    const y = b.setup?.[k] ?? null;
    if (x !== y) out.push(`${k} ${x ?? "not reported"} / ${y ?? "not reported"}`);
  }
  if (a.requestFields !== b.requestFields) out.push("the machine's extra request fields");
  return out;
}

export interface Figure { name: string; unit: string; value: number }

/** The figures in one result file that a repeat should reproduce. Memory, heat and power are shown on the page and not judged. */
export function figuresOf(raw: unknown): Figure[] {
  const f = raw as Record<string, any>;
  if (f?.format === "llm-super-bench-run") {
    return (f.rows as Record<string, any>[]).flatMap((r) => {
      const at = `${sizeAndKind(r.preset, r.text)}, ${r.concurrency} stream(s)`;
      return ([["firstWordSec", "first word", "seconds"], ["speed", "speed", r.speedUnit], ["throughput", "all streams", r.speedUnit]] as const).flatMap(([k, n, unit]) => (r[k] ? [{ name: `${at}: ${n}`, unit, value: r[k].median as number }] : []));
    });
  }
  if (f?.format === "llm-super-bench-test") {
    // Without the machine's name, so the same step on two machines can be set side by side.
    const plain = (label: string) => (f.machines as { label: string }[]).reduce((s, m, i) => s.replace(m.label, i === 0 ? "it" : "the router"), label);
    return (f.charts as Record<string, any>[]).filter((c) => !/^GPU /.test(c.title)).flatMap((c) =>
      // A soak is judged on its trend, worked out from its table; its minutes one by one are too jumpy to repeat.
      f.kind === "soak" ? [] : (c.series as Record<string, any>[]).flatMap((s) => (s.points as ({ value: number } | null)[]).flatMap((p, i) => (p ? [{ name: `${c.title}, ${plain(s.label)}${c.xLabels ? `, ${c.xTitle} ${c.xLabels[i]}` : ""}`, unit: c.unit as string, value: p.value }] : []))),
    ).concat(f.kind === "soak" ? (f.tables[0].rows as (string | number | null)[][]).flatMap((r) => [["early speed", r[1]], ["late speed", r[2]]].flatMap(([n, v]) => (v !== null && Number.isFinite(Number(v)) ? [{ name: `${plain(String(r[0]))}, ${n}`, unit: "tokens/sec", value: Number(v) }] : []))) : []);
  }
  return [];
}

/** Small numbers jump by large percentages, so a wait has to move by at least 50 ms, and a share by 5 points, to count. */
export function repeated(a: Figure, b: Figure, tolerancePct: number): boolean {
  const floor = a.unit === "seconds" ? 0.05 : a.unit.startsWith("%") ? 5 : 0;
  return a.unit === b.unit && Math.abs(b.value - a.value) <= Math.max(floor, (Math.abs(a.value) * tolerancePct) / 100);
}

export interface StepComparison { id: string; figures: number; outside: string[]; only: number; sentences: string[]; ok: boolean; note?: string }

export function compareStep(step: Step, a: unknown[], b: unknown[]): StepComparison {
  const A = a.flatMap(figuresOf);
  const B = new Map(b.flatMap(figuresOf).map((x) => [x.name, x]));
  const both = A.filter((x) => B.has(x.name));
  const num = (f: Figure) => (f.value < 10 ? f.value.toFixed(2) : f.value.toFixed(1));
  const outside = both.filter((x) => !repeated(x, B.get(x.name)!, step.tolerancePct)).map((x) => { const y = B.get(x.name)!; return `${x.name}: ${num(x)} then ${num(y)} ${x.unit}${x.value !== 0 ? ` (${y.value >= x.value ? "+" : ""}${(((y.value - x.value) / x.value) * 100).toFixed(1)}%)` : ""}`; });
  // Scores are judged question by question, not by a percentage: two runs of 200 questions differ by a few points by luck alone.
  const quality = (list: unknown[]) => list.filter((x) => (x as { format?: string })?.format === "llm-super-bench-quality") as Record<string, any>[];
  const sentences: string[] = [];
  let clear = false;
  // By place in the file, not by name: the step asks the same things in the same order on every machine.
  const others = quality(b).flatMap((q) => q.machines as Record<string, any>[]);
  for (const [i, { id, ma }] of quality(a).flatMap((q) => (q.machines as Record<string, any>[]).map((ma) => ({ id: q.benchmark.id as string, ma }))).entries()) {
    const mb = others[i];
    if (!mb) continue;
    const c = compareAnswers(id, ma.result.outcomes, mb.result.outcomes);
    if (c?.clear) clear = true;
    sentences.push(compareSentence(`the first run (${ma.label})`, `the second (${mb.label})`, c));
  }
  const only = A.length - both.length + (B.size - both.length);
  const empty = both.length === 0 && sentences.length === 0;
  return { id: step.id, figures: both.length, outside, only, sentences, ok: !empty && outside.length === 0 && !clear && only === 0, ...(empty ? { note: "nothing in common to compare" } : {}) };
}

async function compare(pathA: string, pathB: string, file: StepFile): Promise<number> {
  const read = async (p: string) => {
    const r = JSON.parse(await readFile(resolve(process.cwd(), p), "utf8")) as MethodologyRecord;
    if (r.format !== RECORD_FORMAT) throw new Error();
    return r;
  };
  let a: MethodologyRecord, b: MethodologyRecord;
  try { [a, b] = [await read(pathA), await read(pathB)]; } catch { console.error("Give two results/methodology-<time>.json files."); return 2; }
  const when = (r: MethodologyRecord) => `${r.machine}, ${r.createdAt.slice(0, 16).replace("T", " ")} UTC, tool ${r.tool.commit?.slice(0, 7) ?? r.tool.version}${r.tool.changed ? " (changed)" : ""}`;
  console.log(`First:  ${when(a)}\nSecond: ${when(b)}`);
  const differences = setupDifferences(a, b);
  if (a.machine !== b.machine) differences.unshift("different machines");
  console.log(differences.length > 0 ? `\nThe setups differ, so this shows what that changed, not whether the test repeats:\n${differences.map((d) => `  ${d}`).join("\n")}` : "\nSame setup, as far as the server reports it: the second run should repeat the first.");
  if (a.client !== b.client) console.log(`The computer running the test differed too: ${a.client} / ${b.client}.`);
  const files = async (r: StepRecord) => (await Promise.all(r.files.filter((f) => f.endsWith(".json")).map((f) => readFile(resolve(RESULTS, f), "utf8").then((t) => JSON.parse(t) as unknown).catch(() => null)))).filter((x) => x !== null);
  let all = true;
  for (const step of file.steps) {
    const ra = a.steps.find((s) => s.id === step.id);
    const rb = b.steps.find((s) => s.id === step.id);
    if (!ra && !rb) continue;
    console.log(`\n${step.id} ${step.name}`);
    if (!ra || !rb) { console.log(`  Only in the ${ra ? "first" : "second"} run.`); continue; }
    for (const [n, r] of [["first", ra], ["second", rb]] as const) {
      if (r.status !== "done") { console.log(`  The ${n} run did not finish it (${r.status}).`); all = false; }
      if (r.busyBefore) console.log(`  The server was busy with ${r.busyBefore} other request(s) when the ${n} run started it.`);
    }
    if (JSON.stringify(ra.data) !== JSON.stringify(rb.data)) { console.log("  The downloaded questions differ between the runs, so this is not the same test."); all = false; continue; }
    const c = compareStep(step, await files(ra), await files(rb));
    if (c.note) console.log(`  ${c.note}.`);
    if (c.figures > 0) console.log(`  ${c.figures - c.outside.length} of ${c.figures} figures within ${step.tolerancePct}%${c.only > 0 ? `; ${c.only} in only one of the runs` : ""}.`);
    for (const o of c.outside) console.log(`    ${o}`);
    for (const s of c.sentences) console.log(`  ${s[0]!.toUpperCase()}${s.slice(1)}`);
    if (!c.ok) all = false;
  }
  console.log(all ? "\nEverything both runs measured repeated." : "\nNot everything repeated. See METHODOLOGY.md, \"When a figure does not repeat\".");
  return all ? 0 : 1;
}

// ------------------------------------------------------------------ the table in METHODOLOGY.md

/** The step table as METHODOLOGY.md carries it. A test holds the two together. */
export function stepTable(file: StepFile): string {
  const cmd = (s: Step) => `bun run ${s.command.map((c) => (c === "{machine}" || c === "{router}" ? `"${c}"` : c)).join(" ")}`;
  return file.steps.map((s) => `### ${s.id} ${s.name}\n\n${s.question}\n\n\`\`\`bash\n${cmd(s)}\n\`\`\`\n\n${s.core ? "Core" : "Optional: runs only when named"}. Added ${s.added}. Repeats within ${s.tolerancePct}%.${s.needs.length > 0 ? ` Needs: ${s.needs.join(", ")}.` : ""}${s.inputs ? ` Inputs \`${s.inputs}\`.` : ""}`).join("\n\n");
}

async function main(): Promise<number> {
  const [what, ...rest] = process.argv.slice(2);
  const file = await loadSteps();
  if (what === "list") {
    console.log(textTable(["STEP", "NAME", "RUNS", "QUESTION"], file.steps.map((s) => [s.id, s.name, s.core ? "by default" : "when named", s.question])));
    return 0;
  }
  if (what === "compare") {
    if (rest.length !== 2) { console.error("Give two results/methodology-<time>.json files."); return 2; }
    return compare(rest[0]!, rest[1]!, file);
  }
  if (what === "resume") {
    if (rest.length > 1) { console.error("resume takes nothing, or the results/methodology-<time>.json file to finish."); return 2; }
    const names = (await readdir(RESULTS).catch(() => [] as string[])).filter((n) => RECORD_NAME.test(n)).sort();
    const path = rest[0] ? resolve(process.cwd(), rest[0]) : names.length > 0 ? resolve(RESULTS, names.at(-1)!) : null;
    const earlier = path ? ((await Bun.file(path).json().catch(() => null)) as MethodologyRecord | null) : null;
    if (!earlier || earlier.format !== RECORD_FORMAT) { console.error("No methodology run to finish."); return 1; }
    const plan = earlier.plan.map((id) => file.steps.find((s) => s.id === id)).filter((s): s is Step => !!s);
    if (plan.every((s) => earlier.steps.find((r) => r.id === s.id)?.status === "done")) { console.log("That run is already complete."); return 0; }
    return execute({ machine: earlier.machine, router: earlier.router, routerModel: earlier.routerModel, plan, file, earlier });
  }
  if (what !== "run" && what !== "check") { console.error("Use: bun run methodology list | check | run | resume | compare (see METHODOLOGY.md)"); return 2; }
  const o = readOptions(rest, { machine: "text", steps: "list", router: "text", "router-model": "text" });
  if (!o.ok) { console.error(o.error); return 2; }
  if (typeof o.values.machine !== "string") { console.error('Name the machine: --machine "<its name in race.config.json>". One at a time, so no other test shares the moment.'); return 2; }
  const wanted = o.values.steps as string[] | undefined;
  const bad = wanted?.find((id) => !file.steps.some((s) => s.id === id));
  if (bad !== undefined) { console.error(`No step ${bad}. Steps: ${file.steps.map((s) => s.id).join(", ")}.`); return 2; }
  // In the order of the list whatever order they were named in, because a step follows on from the heat of the one before.
  const plan = file.steps.filter((s) => (wanted ? wanted.includes(s.id) : s.core));
  return execute({ machine: o.values.machine, router: o.values.router as string | undefined, routerModel: o.values["router-model"] as string | undefined, plan, file, checkOnly: what === "check" });
}

if (import.meta.main) process.exit(await main());
