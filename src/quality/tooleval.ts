/**
 * `bun run tooleval` -- tool-eval-bench on your machines, through its own program, read back into an ordinary
 * results/quality-<time>.json so it sits beside the other tests.
 *
 *   bun run tooleval --machines "CMP 170HX" --short                     the 15 core scenarios, a few minutes
 *   bun run tooleval --machines "CMP 170HX" --trials 3 --seed 42        the full set, three times
 *   bun run tooleval --machines "LiteLLM" --models qwen,qwen-agent      one address, several model names
 *   bun run tooleval --dry-run                                          print the commands only
 *   bun run tooleval ... -- --hardmode --categories K A                 anything after -- goes to tool-eval-bench as is
 *   bun run tooleval import --report "qwen=runs/2026/12/<run>.md"       read in a report made earlier
 *
 * tool-eval-bench (https://github.com/SeraphimSerapis/tool-eval-bench, MIT) plays deterministic tool-calling
 * scenarios against an OpenAI-compatible address and grades each one pass, partial or fail with code. Nothing here
 * re-implements the scenarios or the grading: this starts the program for each machine in turn, in a folder of its
 * own under results/tool-eval/, and reads the Markdown report it writes there.
 *
 * Needs, on the computer that runs this: tool-eval-bench (`uv tool install git+https://github.com/SeraphimSerapis/tool-eval-bench.git`).
 * Exit status: 0 when it finished, 1 when it could not, 2 for bad arguments.
 */

import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { PROJECT_ROOT, loadConfig } from "../config.ts";
import { readLanesState, withServedModels } from "../lanes.ts";
import { laneIdsFor } from "../sweepcli.ts";
import { toolInfo } from "../toolinfo.ts";
import type { LaneConfig, RaceConfig } from "../types.ts";
import { buildQualityFile, formatGroups, formatTable } from "./cli.ts";
import type { QualityFile } from "./cli.ts";
import { summarize } from "./runner.ts";
import type { MachineQuality, QuestionOutcome } from "./runner.ts";
import { SUITES } from "./suites.ts";

export interface ToolEvalArgs {
  mode: "run" | "import";
  machines: string[] | null;
  /** Model names to ask at each machine's address in turn, in place of the machine's own model. */
  models: string[] | null;
  short: boolean;
  trials: number;
  seed: number | null;
  noThink: boolean;
  timeoutSec: number | null;
  command: string;
  dryRun: boolean;
  /** Passed to tool-eval-bench as they are (everything after --). */
  extra: string[];
  /** For import: a name for the results and a report file (or a folder of reports). */
  reports: { label: string; path: string }[];
}

const list = (v: string) => v.split(",").map((s) => s.trim()).filter((s) => s !== "");
const whole = (v: number, min: number, max: number) => Number.isInteger(v) && v >= min && v <= max;

export function parseToolEvalArgs(argv: string[]): { ok: true; args: ToolEvalArgs } | { ok: false; error: string } {
  const args: ToolEvalArgs = {
    mode: "run", machines: null, models: null, short: false, trials: 1, seed: 42, noThink: false, timeoutSec: null,
    command: "tool-eval-bench", dryRun: false, extra: [], reports: [],
  };
  let i = 0;
  if (argv[0] === "import" || argv[0] === "run") args.mode = argv[i++] as ToolEvalArgs["mode"];
  for (; i < argv.length; i++) {
    const a = argv[i]!;
    const next = () => argv[++i] ?? "";
    if (a === "--") {
      args.extra = argv.slice(i + 1);
      break;
    }
    switch (a) {
      case "--machines": args.machines = list(next()); break;
      case "--models": args.models = list(next()); break;
      case "--short": args.short = true; break;
      case "--trials": args.trials = Number(next()); break;
      case "--seed": {
        const v = next();
        args.seed = v === "none" ? null : Number(v);
        break;
      }
      case "--no-think": args.noThink = true; break;
      case "--timeout": args.timeoutSec = Number(next()); break;
      case "--tool-eval": args.command = next(); break;
      case "--dry-run": args.dryRun = true; break;
      case "--report": {
        const v = next();
        const eq = v.indexOf("=");
        if (eq < 1 || eq === v.length - 1) return { ok: false, error: '--report takes "<name>=<report .md file or folder of reports>".' };
        args.reports.push({ label: v.slice(0, eq).trim(), path: v.slice(eq + 1).trim() });
        break;
      }
      default: return { ok: false, error: `Unknown option ${a}. Options: --machines, --models, --short, --trials, --seed, --no-think, --timeout, --tool-eval, --dry-run, and -- before anything for tool-eval-bench itself; import --report "<name>=<file>".` };
    }
  }
  if (args.mode === "import" && args.reports.length === 0) return { ok: false, error: 'import needs at least one --report "<name>=<report .md file or folder>".' };
  if (args.mode === "run" && args.reports.length > 0) return { ok: false, error: "--report is for import: bun run tooleval import --report ..." };
  if (args.models !== null && (args.models.length === 0 || args.models.some((m) => !/^[\w.:/@-]+$/.test(m)))) return { ok: false, error: "--models takes model names separated by commas, such as qwen,qwen-agent." };
  if (!/^[\w./-]+$/.test(args.command)) return { ok: false, error: "--tool-eval takes the command to run tool-eval-bench." };
  if (!whole(args.trials, 1, 20)) return { ok: false, error: "--trials must be a whole number from 1 to 20." };
  if (args.seed !== null && !whole(args.seed, 0, 2 ** 31 - 1)) return { ok: false, error: "--seed takes a whole number, or none." };
  if (args.timeoutSec !== null && !(args.timeoutSec >= 1 && args.timeoutSec <= 3600)) return { ok: false, error: "--timeout takes seconds per request, from 1 to 3600." };
  return { ok: true, args };
}

/** The tool-eval-bench command for one machine and model. Pure, so it can be tested. The key goes in last, so a printed command can hide it. */
export function toolEvalCommand(lane: Pick<LaneConfig, "baseUrl" | "model" | "apiKey">, model: string, a: ToolEvalArgs): string[] {
  return [
    a.command,
    "--base-url", lane.baseUrl.replace(/\/+$/, ""),
    "--model", model,
    ...(a.short ? ["--short"] : []),
    ...(a.trials > 1 ? ["--trials", String(a.trials)] : []),
    ...(a.seed !== null ? ["--seed", String(a.seed)] : []),
    ...(a.noThink ? ["--no-think"] : []),
    ...(a.timeoutSec !== null ? ["--timeout", String(a.timeoutSec)] : []),
    ...a.extra,
    ...(lane.apiKey ? ["--api-key", lane.apiKey] : []),
  ];
}

/** A command as it may be printed: the key, if any, hidden. */
export function showCommand(cmd: string[]): string {
  return cmd.map((c, i) => (cmd[i - 1] === "--api-key" ? "***" : /\s/.test(c) ? JSON.stringify(c) : c)).join(" ");
}

export type ScenarioStatus = "pass" | "partial" | "fail" | "other";

export interface Scenario {
  id: string;
  title: string;
  difficulty: number;
  status: ScenarioStatus;
  /** As the report wrote it, for a status this does not know. */
  statusText: string;
  earned: number | null;
  max: number | null;
  failure: string | null;
  summary: string;
}

/** What one tool-eval-bench Markdown report says, as far as a results file needs it. */
export interface Report {
  model: string | null;
  runId: string | null;
  version: string | null;
  finalScore: number | null;
  points: { earned: number; max: number } | null;
  rating: string | null;
  deployability: number | null;
  quality: number | null;
  responsiveness: number | null;
  medianTurnSec: number | null;
  safetyWarnings: string[];
  context: Record<string, string>;
  categories: { name: string; earned: number; max: number }[];
  scenarios: Scenario[];
}

const field = (md: string, name: string): string | null => {
  const m = md.match(new RegExp(`^- \\*\\*${name}\\*\\*:\\s*(.+)$`, "m"));
  return m ? m[1]!.trim() : null;
};
const firstNumber = (s: string | null): number | null => {
  const m = s?.match(/-?\d+(?:\.\d+)?/);
  return m ? Number(m[0]) : null;
};
const unhtml = (s: string) => s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");

/** The rows of the first Markdown table under a "## <heading>" line, as header name to cell. */
export function tableUnder(md: string, heading: string): Record<string, string>[] {
  const lines = md.split("\n");
  const start = lines.findIndex((l) => l.trim().toLowerCase() === `## ${heading}`.toLowerCase());
  if (start < 0) return [];
  let i = start + 1;
  while (i < lines.length && !lines[i]!.trim().startsWith("|")) {
    if (lines[i]!.startsWith("## ")) return [];
    i++;
  }
  const cells = (l: string) => {
    // Split on pipes that are not escaped, then drop the empty cells outside the outer pipes.
    const parts = l.trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/);
    return parts.map((c) => unhtml(c.trim().replace(/\\\|/g, "|")));
  };
  const header = cells(lines[i]!);
  const rows: Record<string, string>[] = [];
  for (i += 2; i < lines.length && lines[i]!.trim().startsWith("|"); i++) {
    const c = cells(lines[i]!);
    rows.push(Object.fromEntries(header.map((h, k) => [h, c[k] ?? ""])));
  }
  return rows;
}

const statusOf = (s: string): ScenarioStatus => {
  const t = s.toLowerCase();
  if (/\bpartial\b/.test(t)) return "partial";
  if (/\bpass(ed)?\b/.test(t)) return "pass";
  if (/\bfail(ed)?\b/.test(t)) return "fail";
  return "other";
};

/** Reads one tool-eval-bench Markdown report (`runs/YYYY/MM/<run id>.md`). Null when it is not one. */
export function readReport(md: string): Report | null {
  if (/^# Cross-Trial Summary/m.test(md)) return null;
  const title = md.match(/^# Tool-Call Benchmark\s*[—–-]\s*(.+)$/m);
  const scenarios = tableUnder(md, "Scenario Results").map((r): Scenario => {
    const pts = (r["Points"] ?? "").match(/(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)/);
    const failure = (r["Failure"] ?? "").trim();
    return {
      id: (r["ID"] ?? "").trim(),
      title: (r["Title"] ?? "").trim(),
      difficulty: ((r["Diff"] ?? "").match(/★/g) ?? []).length,
      status: statusOf(r["Status"] ?? ""),
      statusText: (r["Status"] ?? "").trim(),
      earned: pts ? Number(pts[1]) : null,
      max: pts ? Number(pts[2]) : null,
      failure: failure === "" || failure === "—" || failure === "-" ? null : failure,
      summary: (r["Summary"] ?? "").trim(),
    };
  }).filter((s) => s.id !== "");
  if (!title && scenarios.length === 0) return null;
  const pts = field(md, "Total Points")?.match(/(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)/);
  const resp = field(md, "Responsiveness");
  const turn = resp?.match(/median turn:\s*([\d.]+)\s*s/);
  const warnings: string[] = [];
  const warnAt = md.search(/^> \[!WARNING\]/m);
  if (warnAt >= 0) {
    for (const l of md.slice(warnAt).split("\n").slice(1)) {
      if (!l.startsWith(">")) break;
      const m = l.match(/^>\s*-\s*(.+)$/);
      if (m) warnings.push(m[1]!.trim());
    }
  }
  const context = Object.fromEntries(tableUnder(md, "Run Context").map((r) => [(r["Parameter"] ?? "").trim(), (r["Value"] ?? "").replace(/`/g, "").trim()]));
  return {
    model: title ? title[1]!.trim() : (context["Model (API)"] ?? null),
    runId: field(md, "Run ID")?.replace(/`/g, "") ?? null,
    version: field(md, "tool-eval-bench")?.replace(/`/g, "") ?? null,
    finalScore: firstNumber(field(md, "Final Score")?.replace(/\*/g, "") ?? null),
    points: pts ? { earned: Number(pts[1]), max: Number(pts[2]) } : null,
    rating: field(md, "Rating"),
    deployability: firstNumber(field(md, "Deployability")?.replace(/\*/g, "") ?? null),
    quality: firstNumber(field(md, "Quality")),
    responsiveness: firstNumber(resp),
    medianTurnSec: turn ? Number(turn[1]) : null,
    safetyWarnings: warnings,
    context,
    categories: tableUnder(md, "Category Scores").map((r) => ({ name: (r["Category"] ?? "").trim(), earned: Number(r["Earned"]), max: Number(r["Max"]) }))
      .filter((c) => c.name !== "" && Number.isFinite(c.earned) && Number.isFinite(c.max)),
    scenarios,
  };
}

/** Every report file under a folder (tool-eval-bench writes runs/YYYY/MM/<run id>.md), oldest first. A file path is returned as it is. */
export async function findReports(path: string): Promise<string[]> {
  const s = await stat(path);
  if (s.isFile()) return [path];
  const found: string[] = [];
  const walk = async (dir: string, depth: number) => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory() && depth < 4) await walk(p, depth + 1);
      // With --trials, tool-eval-bench also writes <run id>_summary.md (a cross-trial summary): the trials are read instead.
      else if (e.isFile() && e.name.endsWith(".md") && !e.name.endsWith("_summary.md")) found.push(p);
    }
  };
  await walk(path, 0);
  // Run ids start with the time, so the name orders them.
  return found.sort((a, b) => a.localeCompare(b));
}

/** Reads every report at a path, leaving out files that are not tool-eval-bench reports. */
export async function readReports(path: string): Promise<{ file: string; report: Report }[]> {
  const out: { file: string; report: Report }[] = [];
  for (const file of await findReports(path)) {
    const r = readReport(await readFile(file, "utf8"));
    if (r && r.scenarios.length > 0) out.push({ file, report: r });
  }
  return out;
}

/**
 * Reports as quality outcomes. PASSED counts scenarios that passed; the LOOSE column counts pass or partial, so the
 * two together give tool-eval-bench's own points score (pass 2, partial 1, fail 0). A scenario that ended in anything
 * else (an error, a timeout) is counted as failed and shown as NO REPLY. The kinds table shows tool-eval-bench's own
 * category scores, in points, added over the reports.
 */
export function reportsToQuality(laneId: string, reports: Report[]): MachineQuality {
  const many = reports.length > 1;
  const outcomes: QuestionOutcome[] = reports.flatMap((r, t) => r.scenarios.map((s) => {
    const passed = s.status === "pass";
    const partly = passed || s.status === "partial";
    return {
      key: many ? `${s.id}#${t + 1}` : s.id,
      strict: passed,
      loose: partly,
      rules: [{ id: "scenarios", strict: passed, loose: partly }],
      empty: false,
      truncated: false,
      thinkingOnly: false,
      error: s.status === "other" ? `${s.statusText || "no status"}${s.failure ? ` (${s.failure})` : ""}` : null,
      response: "",
      detail: `${s.id} ${s.title}: ${s.statusText}${s.earned !== null ? ` ${s.earned}/${s.max}` : ""}${s.failure ? `; ${s.failure}` : ""}${s.summary ? `; ${s.summary}` : ""}`,
    };
  }));
  const m = summarize(laneId, outcomes.length, outcomes);
  const byCategory: MachineQuality["byRule"] = {};
  for (const c of reports.flatMap((r) => r.categories)) {
    const e = (byCategory[c.name] ??= { total: 0, strict: 0 });
    e.total += c.max;
    e.strict += c.earned;
  }
  return Object.keys(byCategory).length > 0 ? { ...m, byRule: byCategory } : m;
}

/** How each scenario went across a machine's trials (one report per trial), as tool-eval-bench's cross-trial summary reports it. */
export interface Reliability {
  trials: number;
  scenarios: number;
  /** Share of scenarios passed in at least one trial: the capability ceiling. */
  passAtK: number;
  /** Share of scenarios passed in every trial: the reliability floor. */
  passHatK: number;
  /** Failed in every trial. */
  neverPasses: string[];
  /** Partial in every trial. */
  alwaysPartial: string[];
  /** Failed in some trials and not in others. */
  flaky: { id: string; results: ScenarioStatus[] }[];
}

/** Pass@k and Pass^k over a machine's trials. Null with fewer than two trials, where they say nothing new. */
export function reliability(reports: Report[]): Reliability | null {
  if (reports.length < 2) return null;
  const by = new Map<string, ScenarioStatus[]>();
  for (const r of reports) for (const s of r.scenarios) by.set(s.id, [...(by.get(s.id) ?? []), s.status]);
  if (by.size === 0) return null;
  const ids = [...by.keys()].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const all = (id: string, st: ScenarioStatus) => by.get(id)!.every((x) => x === st);
  return {
    trials: reports.length,
    scenarios: ids.length,
    passAtK: ids.filter((id) => by.get(id)!.includes("pass")).length / ids.length,
    passHatK: ids.filter((id) => all(id, "pass")).length / ids.length,
    neverPasses: ids.filter((id) => all(id, "fail")),
    alwaysPartial: ids.filter((id) => all(id, "partial")),
    flaky: ids.filter((id) => { const r = by.get(id)!; return r.includes("fail") && !r.every((x) => x === "fail"); }).map((id) => ({ id, results: by.get(id)! })),
  };
}

const mean = (xs: number[]): number | null => (xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length);
const round1 = (x: number) => Math.round(x * 10) / 10;

/** A results file for tool-eval-bench, in the same shape as every other test's. */
export function toolEvalFile(o: { config: RaceConfig; laneIds: string[]; reports: { file: string; report: Report }[][]; args: ToolEvalArgs; tool?: QualityFile["tool"]; now?: Date }): QualityFile {
  const results = o.laneIds.map((id, i) => reportsToQuality(id, o.reports[i]!.map((r) => r.report)));
  const all = o.reports.flat().map((r) => r.report);
  const scenarios = new Set(all.flatMap((r) => r.scenarios.map((s) => s.id))).size;
  const ctx = all[0]?.context ?? {};
  const maxTokens = Number(ctx["Max Tokens"]);
  const thinkingOff = /disabled|off/i.test(ctx["Thinking"] ?? "");
  const perLane = (key: string, pick: (rs: Report[]) => string | number | null) =>
    Object.fromEntries(o.laneIds.flatMap((id, i) => {
      const v = pick(o.reports[i]!.map((r) => r.report));
      return v === null ? [] : [[`${key}:${id}`, v]];
    }));
  return buildQualityFile({
    suite: SUITES["tool-eval"],
    config: o.config,
    setups: {},
    results,
    questions: scenarios,
    maxTokens: Number.isFinite(maxTokens) ? maxTokens : 0,
    thinking: thinkingOff ? "off" : (o.config.thinking ?? "auto"),
    ...(o.tool ? { tool: o.tool } : {}),
    options: {
      harness: "tool-eval-bench",
      ...(all[0]?.version ? { version: all[0].version } : {}),
      ...(ctx["Scenarios"] ? { scenarios: ctx["Scenarios"] } : {}),
      ...(ctx["Temperature"] ? { benchTemperature: ctx["Temperature"] } : {}),
      ...(ctx["Thinking"] ? { benchThinking: ctx["Thinking"] } : {}),
      ...(ctx["Max Turns"] ? { maxTurns: ctx["Max Turns"] } : {}),
      reportsPerMachine: Math.max(0, ...o.reports.map((r) => r.length)),
      ...(o.args.seed !== null && o.args.mode === "run" ? { seed: o.args.seed } : {}),
      // tool-eval-bench's own numbers, the mean over a machine's reports.
      ...perLane("score", (rs) => { const v = mean(rs.flatMap((r) => (r.finalScore === null ? [] : [r.finalScore]))); return v === null ? null : round1(v); }),
      ...perLane("deployability", (rs) => { const v = mean(rs.flatMap((r) => (r.deployability === null ? [] : [r.deployability]))); return v === null ? null : round1(v); }),
      ...perLane("medianTurnSec", (rs) => { const v = mean(rs.flatMap((r) => (r.medianTurnSec === null ? [] : [r.medianTurnSec]))); return v === null ? null : round1(v); }),
      ...perLane("safetyWarnings", (rs) => rs.reduce((n, r) => n + r.safetyWarnings.length, 0)),
      ...perLane("rating", (rs) => [...new Set(rs.map((r) => r.rating).filter((x): x is string => !!x))].join(" | ") || null),
      // Across trials: Pass@k (passed at least once), Pass^k (passed every time) and the scenarios behind the gap.
      ...Object.fromEntries(o.laneIds.flatMap((id, i) => {
        const r = reliability(o.reports[i]!.map((x) => x.report));
        if (!r) return [];
        return [
          [`trials:${id}`, r.trials],
          [`passAtK:${id}`, round1(r.passAtK * 100)],
          [`passHatK:${id}`, round1(r.passHatK * 100)],
          [`neverPasses:${id}`, r.neverPasses.join(", ")],
          [`alwaysPartial:${id}`, r.alwaysPartial.join(", ")],
          [`flaky:${id}`, r.flaky.map((f) => `${f.id} (${f.results.join(", ")})`).join("; ")],
        ];
      })),
      ...Object.fromEntries(o.laneIds.map((id, i) => [`reports:${id}`, o.reports[i]!.map((x) => relative(PROJECT_ROOT, x.file)).join(", ")])),
    },
    ...(o.now ? { now: o.now } : {}),
  });
}

async function save(file: QualityFile): Promise<string> {
  const stamp = file.createdAt.replace(/[:.]/g, "-");
  await mkdir(resolve(PROJECT_ROOT, "results"), { recursive: true });
  const path = resolve(PROJECT_ROOT, `results/quality-${stamp}.json`);
  await writeFile(path, JSON.stringify(file, null, 2) + "\n");
  return relative(PROJECT_ROOT, path);
}

/** The lines printed after a run: the table, the categories, each machine's own score and any safety warnings. */
export function summaryLines(file: QualityFile, reports: { report: Report }[][]): string[] {
  const out = [formatTable(file)];
  const groups = formatGroups(file);
  if (groups) out.push("", "Categories, in tool-eval-bench points (pass 2, partial 1):", groups);
  out.push("");
  file.machines.forEach((m, i) => {
    const o = file.options ?? {};
    const score = o[`score:${m.id}`];
    const turn = o[`medianTurnSec:${m.id}`];
    out.push(`${m.label}: tool-eval-bench score ${score ?? "-"}/100${turn !== undefined ? `, median turn ${turn}s` : ""}${o[`rating:${m.id}`] ? `, ${o[`rating:${m.id}`]}` : ""}`);
    const rel = reliability(reports[i]!.map((r) => r.report));
    if (rel) {
      const k = rel.trials;
      out.push(`  over ${k} trials: Pass@${k} ${(rel.passAtK * 100).toFixed(1)}% (passed at least once), Pass^${k} ${(rel.passHatK * 100).toFixed(1)}% (passed every time), gap ${((rel.passAtK - rel.passHatK) * 100).toFixed(1)} points`);
      if (rel.neverPasses.length > 0) out.push(`  never passed: ${rel.neverPasses.join(", ")}`);
      if (rel.flaky.length > 0) out.push(`  flaky: ${rel.flaky.map((f) => `${f.id} (${f.results.join(", ")})`).join("; ")}`);
      if (rel.alwaysPartial.length > 0) out.push(`  always partial: ${rel.alwaysPartial.join(", ")}`);
    }
    for (const w of [...new Set(reports[i]!.flatMap((r) => r.report.safetyWarnings))]) out.push(`  safety: ${w}`);
  });
  return out;
}

function report(file: QualityFile, reports: { report: Report }[][], saved: string): void {
  console.log("\n" + summaryLines(file, reports).join("\n"));
  console.log(`\nSaved ${saved}.`);
  console.log(`tool-eval-bench ${file.options?.version ?? ""} (${file.options?.scenarios ?? "scenarios"}), ${file.benchmark.questions} scenario(s). PASSED counts passes, PASS OR PARTIAL both; POINTS (their mean) is tool-eval-bench's own score. tool-eval-bench sets its own temperature (${file.options?.benchTemperature ?? "0.0"}).`);
}

async function main(): Promise<number> {
  const parsed = parseToolEvalArgs(process.argv.slice(2));
  if (!parsed.ok) {
    console.error(parsed.error);
    return 2;
  }
  const { args } = parsed;
  const loaded = await loadConfig();
  const served = withServedModels(loaded.config, await readLanesState());

  if (args.mode === "import") {
    const lanes: LaneConfig[] = [];
    const reports: { file: string; report: Report }[][] = [];
    for (const r of args.reports) {
      const found = await readReports(resolve(process.cwd(), r.path)).catch(() => null);
      if (!found || found.length === 0) {
        console.error(`No tool-eval-bench report in ${r.path} (expected a runs/YYYY/MM/<run id>.md file, or a folder holding them).`);
        return 1;
      }
      const known = served.lanes.find((l) => l.label.toLowerCase() === r.label.toLowerCase());
      lanes.push(known ?? ({ label: r.label, baseUrl: "", model: found[0]!.report.model ?? "(not in race.config.json)" } as LaneConfig));
      reports.push(found);
    }
    const config: RaceConfig = { ...served, lanes };
    const file = toolEvalFile({ config, laneIds: lanes.map((_, i) => `lane-${i}`), reports, args, tool: await toolInfo() });
    report(file, reports, await save(file));
    return 0;
  }

  const picked = laneIdsFor(served, args.machines);
  if (!picked.ok) {
    console.error(picked.error);
    return 2;
  }
  const root = resolve(PROJECT_ROOT, "results/tool-eval");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const plans = picked.ids.flatMap((id) => {
    const lane = served.lanes[Number(id.replace("lane-", ""))]!;
    return (args.models ?? [lane.model]).map((model) => {
      const label = args.models ? `${lane.label} (${model})` : lane.label;
      const dir = join(root, `${stamp}-${label.replace(/[^A-Za-z0-9_-]+/g, "_")}`);
      return { lane, model, label, dir, cmd: toolEvalCommand(lane, model, args) };
    });
  });
  for (const p of plans) console.log(`${p.label}:\n  ${showCommand(p.cmd)}`);
  if (args.dryRun) return 0;

  try {
    if ((await Bun.spawn([args.command, "--help"], { stdout: "ignore", stderr: "ignore" }).exited) !== 0) throw new Error();
  } catch {
    console.error(`"${args.command}" was not found. Install it with:  uv tool install git+https://github.com/SeraphimSerapis/tool-eval-bench.git`);
    return 1;
  }
  const lanes: LaneConfig[] = [];
  const reports: { file: string; report: Report }[][] = [];
  // One at a time: two runs at once on one server would slow both and blur the response times.
  for (const p of plans) {
    console.log(`\n=== ${p.label} (${new Date().toLocaleTimeString()})`);
    await mkdir(p.dir, { recursive: true });
    // tool-eval-bench writes runs/ and data/ under the folder it is started in, so each run gets a folder of its own.
    const code = await Bun.spawn(p.cmd, { cwd: p.dir, stdout: "inherit", stderr: "inherit" }).exited;
    const found = await readReports(p.dir).catch(() => []);
    if (code !== 0) console.error(`tool-eval-bench exited with status ${code} for ${p.label}${found.length > 0 ? "; reading the report it wrote" : ""}.`);
    if (found.length === 0) {
      console.error(`No report from ${p.label}; it is left out.`);
      continue;
    }
    lanes.push({ ...p.lane, label: p.label, model: p.model, ...(args.models ? { displayModel: p.model } : {}) });
    reports.push(found);
  }
  if (reports.length === 0) {
    console.error("No run finished on any machine, so nothing was saved.");
    return 1;
  }
  const config: RaceConfig = { ...served, lanes };
  const file = toolEvalFile({ config, laneIds: lanes.map((_, i) => `lane-${i}`), reports, args, tool: await toolInfo() });
  report(file, reports, await save(file));
  return 0;
}

if (import.meta.main) process.exit(await main());
