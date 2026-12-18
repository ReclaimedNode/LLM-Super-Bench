/**
 * `bun run submit` -- one file of a methodology run's results, ready to send to the public results repository
 * (https://github.com/ReclaimedNode/LLM-SUPERBENCH-RESULTS), where anyone's machines can be set beside anyone else's.
 *
 *   bun run submit --hardware "Mac Studio M3 Ultra, 512 GB"                         the newest run
 *   bun run submit results/methodology-<time>.json --hardware "4x CMP 170HX" --open  that run; then open GitHub
 *   bun run submit --hardware "..." --launch-notes "llama-server -c 131072 -np 4"   publish these launch notes, not the machine's own
 *
 * Nothing is sent from here. This writes results/submission-<time>.json, says what is in it, and gives the address of
 * the form on GitHub where you attach it yourself, signed in as yourself. So no key or login of yours is in the tool.
 *
 * Before it is written, the machine's name becomes the hardware name you give, and anything that says where a machine
 * is or how to get into it (addresses, host names, home folders, logins, keys) is masked: in the launch notes above
 * all, which are the one free text in a run. The start of each answer in a quality run is left out. Then the file is
 * checked by the same code the repository uses (public/submission-check.js), so what would be refused is said here.
 *
 * Exit status: 0 when the file was written and would be accepted; 1 when not; 2 for bad arguments.
 */

import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { PROJECT_ROOT } from "./config.ts";
import { openCommand } from "./jobs.ts";
import { RECORD_FORMAT } from "./methodology.ts";
import type { MethodologyRecord } from "./methodology.ts";
import { readOptions } from "./tests/common.ts";
// @ts-ignore plain module, shared with the results repository
import * as rules from "../public/submission-check.js";

export const SUBMISSION_FORMAT = rules.SUBMISSION_FORMAT as string;
export const RESULTS_REPO = "ReclaimedNode/LLM-SUPERBENCH-RESULTS";
const RESULTS = resolve(PROJECT_ROOT, "results");
const RECORD_NAME = /^methodology-[\w-]+\.json$/;
export const SUBMISSION_NAME = /^submission-[\w-]+\.json$/;

export interface Submission {
  format: string;
  version: 1;
  createdAt: string;
  /** What the machine is, in the submitter's words. It stands in for the machine's own name everywhere in the file. */
  hardware: string;
  notes?: string;
  record: MethodologyRecord;
  /** The finished steps' results, by the names the record gives them. */
  files: Record<string, unknown>;
}

export interface Check {
  errors: string[];
  warnings: string[];
  summary: { hardware: string; model: string; engine: string | null; quant: string | null; build: string | null; tool: string; ranAt: string; steps: string[]; headline: { speed: number; unit: string; streams?: number; throughput?: number } | null } | null;
}

export const checkSubmission = (bundle: unknown): Check => rules.checkSubmission(bundle) as Check;

// ------------------------------------------------------------------ masking

/** Each private thing and what it becomes. What it becomes never matches again, so masking twice changes nothing. */
const MASKS: [RegExp, string | ((...m: string[]) => string)][] = [
  [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{12,}\b/g, "<key>"],
  [/\b(?:hf|ghp|gho|ghs|ghu|github_pat)_[A-Za-z0-9_]{16,}\b/g, "<key>"],
  [/\b(Bearer\s+)(?!<)[A-Za-z0-9._~+/=-]{8,}/gi, (_m, lead) => `${lead}<key>`],
  [/(--[A-Za-z0-9-]*(?:api[-_]?key|token|password|passwd|secret)[A-Za-z0-9-]*(?:=|\s+)["']?)(?!<)[^\s"'<-][^\s"'<]{3,}/gi, (_m, lead) => `${lead}<key>`],
  [/((?:api[-_]?key|token|password|passwd|secret)["']?\s*[=:]\s*["']?)(?!<)[^\s"'<,;]{8,}/gi, (_m, lead) => `${lead}<key>`],
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z][A-Za-z0-9-]{2,}(?:\.[A-Za-z0-9-]+)*\b/g, "<login>"],
  [/\b(?:[0-9a-f]{2}:){5}[0-9a-f]{2}\b/gi, "xx:xx:xx:xx:xx:xx"],
  [/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "x.x.x.x"],
  [/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:local|lan|home|internal|localdomain)\b/gi, "<host>"],
  [/\/(Users|home)\/(?!<user>)[^/\s"'<]+/g, (_m, top) => `/${top}/<user>`],
  [/([A-Za-z]:\\Users\\)(?!<user>)[^\\\s"'<]+/g, (_m, lead) => `${lead}<user>`],
];

/** Text with everything that says where a machine is, or how to get into it, masked. */
export function mask(text: string): string {
  let out = text;
  for (const [pattern, to] of MASKS) out = typeof to === "string" ? out.replace(pattern, to) : out.replace(pattern, to as (...m: string[]) => string);
  return out;
}

/** Launch notes: the same, and every web address too, since a server's own address is the likeliest one there. */
export const maskNotes = (text: string): string => mask(text.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, "<address>"));

// ------------------------------------------------------------------ building the file

export interface BuildOptions {
  record: MethodologyRecord;
  /** A result file's contents by its name in results/, or null when it is not there. */
  read: (name: string) => Promise<unknown>;
  hardware: string;
  notes?: string;
  /** Launch notes to publish in place of the machine's own, for when those say more than should be public. */
  launchNotes?: string;
  now?: Date;
}

export interface Built {
  bundle: Submission;
  /** Pieces of text that were changed by masking. The machine's name becoming the hardware name is not counted. */
  masked: number;
  /** Result files a finished step names that are no longer in results/. */
  missing: string[];
}

export async function buildSubmission(o: BuildOptions): Promise<Built> {
  const hardware = o.hardware.trim();
  // Longest first, so a router named "Mac Studio router" is not half renamed by a machine named "Mac Studio".
  const names = ([[o.record.machine, hardware], ...(o.record.router ? [[o.record.router, "Router"]] : [])] as [string, string][]).filter(([from]) => from !== "").sort((a, b) => b[0].length - a[0].length);
  let masked = 0;
  const clean = (text: string, notes = false): string => {
    const named = names.reduce((s, [from, to]) => s.split(from).join(to), text);
    const out = notes ? maskNotes(named) : mask(named);
    if (out !== named) masked++;
    return out;
  };
  const launchNotes = o.launchNotes?.trim();
  const walk = (value: unknown, key?: string): unknown => {
    // Every result carries the machine's setup, so the replacement goes in each of them, not only in the record.
    if (launchNotes && key === "setup" && value !== null && typeof value === "object" && !Array.isArray(value)) value = { ...value, notes: launchNotes };
    if (typeof value === "string") return clean(value, key === "notes");
    if (Array.isArray(value)) return value.map((v) => walk(v));
    if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [clean(k), walk(v, k)]));
    return value;
  };

  const files: Record<string, unknown> = {};
  const missing: string[] = [];
  const steps = [];
  for (const s of o.record.steps) {
    const { partial: _p, ...step } = s;
    if (s.status !== "done") { steps.push({ ...step, files: [] }); continue; }
    const json = s.files.filter((f) => f.endsWith(".json"));
    for (const name of json) {
      const content = await o.read(name);
      if (content === null || content === undefined) { missing.push(name); continue; }
      files[name] = walk(withoutAnswers(content));
    }
    steps.push({ ...step, files: json });
  }
  const { router: _r, ...rest } = o.record;
  const record = walk({ ...rest, ...(o.record.router ? { router: o.record.router } : {}), steps }) as MethodologyRecord;
  const notes = o.notes?.trim();
  return {
    bundle: { format: SUBMISSION_FORMAT, version: 1, createdAt: (o.now ?? new Date()).toISOString(), hardware, ...(notes ? { notes: maskNotes(notes) } : {}), record, files },
    masked,
    missing,
  };
}

/** A quality file without the start of each answer: it is there to look at a failure, is most of the file, and is the model's words, not a measurement. */
function withoutAnswers(content: unknown): unknown {
  const f = content as { format?: string; machines?: { result?: { outcomes?: Record<string, unknown>[] } }[] };
  if (f?.format !== "llm-super-bench-quality" || !Array.isArray(f.machines)) return content;
  return { ...f, machines: f.machines.map((m) => (Array.isArray(m?.result?.outcomes) ? { ...m, result: { ...m.result, outcomes: m.result.outcomes.map(({ response: _r, ...rest }) => rest) } } : m)) };
}

/** The form on GitHub, with what the file already says filled in. The file itself is attached there by hand. */
export function issueUrl(bundle: Pick<Submission, "hardware"> & { record: Pick<MethodologyRecord, "model"> }): string {
  const q = new URLSearchParams({ template: "submit.yml", title: `Results: ${bundle.hardware} · ${bundle.record.model}`, hardware: bundle.hardware, model: bundle.record.model });
  return `https://github.com/${RESULTS_REPO}/issues/new?${q.toString().replace(/\+/g, "%20")}`;
}

// ------------------------------------------------------------------ from a record on disk

export interface Prepared {
  ok: boolean;
  /** The file's name in results/, when it was written. */
  name: string | null;
  bytes: number;
  url: string | null;
  masked: number;
  /** The launch notes as they are in the file, so they can be read before they are sent. */
  notes: string | null;
  check: Check;
  lines: string[];
}

/** Builds, checks and saves the submission for one methodology record in results/. */
export async function prepare(o: { record: string; hardware: string; notes?: string; launchNotes?: string; dir?: string; now?: Date }): Promise<Prepared> {
  const dir = o.dir ?? RESULTS;
  const nothing = (error: string): Prepared => ({ ok: false, name: null, bytes: 0, url: null, masked: 0, notes: null, check: { errors: [error], warnings: [], summary: null }, lines: [error] });
  if (!RECORD_NAME.test(o.record)) return nothing("Pick a methodology run.");
  const record = (await readFile(resolve(dir, o.record), "utf8").then((t) => JSON.parse(t) as MethodologyRecord).catch(() => null));
  if (!record || record.format !== RECORD_FORMAT) return nothing("That methodology run could not be read.");
  const built = await buildSubmission({ record, hardware: o.hardware, notes: o.notes, launchNotes: o.launchNotes, now: o.now, read: (name) => readFile(resolve(dir, name), "utf8").then((t) => JSON.parse(t) as unknown).catch(() => null) });
  const text = JSON.stringify(built.bundle, null, 1) + "\n";
  const bytes = Buffer.byteLength(text);
  const check = checkSubmission(built.bundle);
  for (const name of built.missing) check.errors.push(`${name} is named by the run but is no longer in results/. Without it the step cannot be shown.`);
  if (bytes > (rules.MAX_BYTES as number)) check.errors.push(`The file is ${(bytes / 1048576).toFixed(1)} MB, and the repository takes at most ${(rules.MAX_BYTES as number) / 1048576} MB.`);
  const ok = check.errors.length === 0;
  const name = o.record.replace(/^methodology-/, "submission-");
  if (ok) {
    await mkdir(dir, { recursive: true });
    await writeFile(resolve(dir, name), text);
  }
  const notes = built.bundle.record.setup?.notes ?? null;
  const s = check.summary;
  const lines = ok && s
    ? [
        `${s.hardware} · ${s.model}${s.engine ? ` · ${s.engine}` : ""}${s.quant ? ` · ${s.quant}` : ""}`,
        `Steps finished: ${s.steps.join(", ")}.`,
        ...(s.headline ? [`Writes at ${s.headline.speed.toFixed(1)} ${s.headline.unit} for one user on a short question.`] : []),
        `Masked: ${built.masked === 0 ? "nothing needed it" : `${built.masked} piece${built.masked === 1 ? "" : "s"} of text (addresses, host names, home folders, logins or keys)`}. The machine's name is replaced by the hardware name. The start of each answer in a quality run is left out.`,
        notes ? `Launch notes as they will be published: ${notes}` : "No launch notes are in the file.",
        ...check.warnings.map((w) => `Note: ${w}`),
      ]
    : check.errors.map((e) => `Stop: ${e}`);
  return { ok, name: ok ? name : null, bytes, url: ok ? issueUrl(built.bundle) : null, masked: built.masked, notes, check, lines };
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const given = argv[0] && !argv[0].startsWith("--") ? argv.shift()! : null;
  const o = readOptions(argv, { hardware: "text", notes: "text", "launch-notes": "text", open: "flag" });
  if (!o.ok) { console.error(o.error); return 2; }
  if (typeof o.values.hardware !== "string") { console.error('Say what the machine is: --hardware "Mac Studio M3 Ultra, 512 GB". It is published in place of the machine\'s own name.'); return 2; }
  const names = (await readdir(RESULTS).catch(() => [] as string[])).filter((n) => RECORD_NAME.test(n)).sort();
  const record = given ? given.replace(/\\/g, "/").split("/").pop()! : names.at(-1);
  if (!record) { console.error("No methodology run yet. Run one first: bun run methodology run --machine \"<name>\" (or RUN under TESTS on the page)."); return 1; }
  const p = await prepare({ record, hardware: o.values.hardware, notes: o.values.notes as string | undefined, launchNotes: o.values["launch-notes"] as string | undefined });
  for (const line of p.lines) (p.ok ? console.log : console.error)(line);
  if (!p.ok) return 1;
  console.log(`\nWritten: results/${p.name} (${(p.bytes / 1024).toFixed(0)} KB). Look it over: it is plain text.`);
  console.log(`\nTo send it: open the form below, drag that file into the box marked RESULTS FILE, and press Submit.\nYou need a GitHub account. Results are published under CC BY 4.0.\n\n  ${p.url}\n`);
  if (o.values.open) {
    try {
      Bun.spawn(openCommand(process.platform, p.url!), { stdout: "ignore", stderr: "ignore", stdin: "ignore" }).unref();
    } catch {
      /* no browser here: the address is printed above */
    }
  }
  return 0;
}

if (import.meta.main) process.exit(await main());
