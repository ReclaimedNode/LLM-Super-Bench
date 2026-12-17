/**
 * The run files kept in results/. Writing, listing and reading all live here so the file name
 * is checked in exactly one place: a name that does not match is never opened.
 */

import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { PROJECT_ROOT } from "./config.ts";
import { hasFinishedRun } from "./runfile.ts";
import type { RunFile } from "./runfile.ts";

export const RUNS_DIR = resolve(PROJECT_ROOT, "results");
/** The only names ever served: run-race-2026-10-24T04-05-24-350Z.json */
export const RUN_NAME = /^run-(?:race|sweep)-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json$/;
const MAX_LISTED = 50;
const MAX_BYTES = 5 * 1024 * 1024;

export function runFileName(file: Pick<RunFile, "kind" | "createdAt">): string {
  return `run-${file.kind}-${file.createdAt.replace(/[:.]/g, "-")}.json`;
}

/** Saves a finished run. A run with nothing finished in it is not kept. Returns the name, or null. */
export async function saveRun(file: RunFile, dir: string = RUNS_DIR): Promise<string | null> {
  if (!hasFinishedRun(file)) return null;
  const name = runFileName(file);
  if (!RUN_NAME.test(name)) return null;
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(resolve(dir, name), JSON.stringify(file, null, 2) + "\n");
    return name;
  } catch {
    return null;
  }
}

export interface SavedRun {
  name: string;
  kind: "race" | "sweep";
  createdAt: string;
  complete: boolean;
}

/** Newest first. Files that do not read as run files are skipped, never trusted. */
export async function listRuns(dir: string = RUNS_DIR): Promise<SavedRun[]> {
  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => RUN_NAME.test(n));
  } catch {
    return [];
  }
  names.sort().reverse();
  const out: SavedRun[] = [];
  for (const name of names.slice(0, MAX_LISTED)) {
    const file = await readRun(name, dir);
    if (file) out.push({ name, kind: file.kind, createdAt: file.createdAt, complete: file.complete !== false });
  }
  return out;
}

/** The text of one saved run, or null if the name is not a run file's name or it cannot be read. */
export async function readRunText(name: string, dir: string = RUNS_DIR): Promise<string | null> {
  if (!RUN_NAME.test(name)) return null;
  try {
    const f = Bun.file(resolve(dir, name));
    if (f.size > MAX_BYTES) return null;
    return await f.text();
  } catch {
    return null;
  }
}

async function readRun(name: string, dir: string): Promise<RunFile | null> {
  const text = await readRunText(name, dir);
  if (text === null) return null;
  try {
    const o = JSON.parse(text) as RunFile;
    return o && o.format === "llm-super-bench-run" && (o.kind === "race" || o.kind === "sweep") && typeof o.createdAt === "string" ? o : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- answer quality and the single-purpose tests

/** results/quality-<time>.json (bun run quality, tbench, tooleval) and results/test-<kind>-<time>.json. */
export const QUALITY_NAME = /^quality-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json$/;
export const TEST_NAME = /^test-(?:agent|load|json|router|soak)-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json$/;
/** A full MMLU-Pro run keeps the start of 12,000 answers a machine. */
const MAX_QUALITY_BYTES = 200 * 1024 * 1024;

export interface SavedResult {
  name: string;
  /** "quality", or a test's kind. */
  kind: string;
  createdAt: string;
  /** What was run, and on which machines, for the list. */
  title: string;
  complete: boolean;
}

/** Options worth showing beside a score. The rest (folders of reports, job names) stay in the file. */
const SHOWN_OPTIONS = /^(?:harness|version|scenarios|dataset|agent|attemptsPerTask|background|textOnly|benchThinking|(?:score|rating|medianTurnSec|medianAgentSec|safetyWarnings|passAtK|passHatK|trials):lane-\d+)$/;

/**
 * A quality file without the models' answers and notes: what the results page draws, at a small part of the size.
 * The page needs to know which questions were right, not what was written.
 */
export function slimQuality(raw: unknown): unknown {
  const f = raw as { machines?: { result?: { outcomes?: Record<string, unknown>[] } }[]; options?: Record<string, unknown> };
  return {
    ...f,
    ...(f.options ? { options: Object.fromEntries(Object.entries(f.options).filter(([k]) => SHOWN_OPTIONS.test(k))) } : {}),
    machines: (f.machines ?? []).map((m) => ({
      ...m,
      result: { ...m.result, outcomes: (m.result?.outcomes ?? []).map((o) => ({ key: o.key, strict: o.strict === true, loose: o.loose === true, ...(o.error ? { error: true } : {}) })) },
    })),
  };
}

async function readJson(path: string, maxBytes: number): Promise<Record<string, unknown> | null> {
  try {
    const f = Bun.file(path);
    if (f.size > maxBytes) return null;
    const o = JSON.parse(await f.text()) as unknown;
    return typeof o === "object" && o !== null ? (o as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** One quality or test file as the text to send to the page, or null for any other name. */
export async function readResultText(name: string, dir: string = RUNS_DIR): Promise<string | null> {
  if (TEST_NAME.test(name)) {
    const o = await readJson(resolve(dir, name), MAX_BYTES);
    return o && o.format === "llm-super-bench-test" ? JSON.stringify(o) : null;
  }
  if (!QUALITY_NAME.test(name)) return null;
  const o = await readJson(resolve(dir, name), MAX_QUALITY_BYTES);
  return o && o.format === "llm-super-bench-quality" ? JSON.stringify(slimQuality(o)) : null;
}

// What the list says about each file, kept while the file is unchanged: quality files can be large, and the list
// is asked for every time the page opens.
const described = new Map<string, { stamp: string; saved: SavedResult | null }>();

function describe(name: string, o: Record<string, unknown> | null): SavedResult | null {
  if (!o || typeof o.createdAt !== "string" || !Array.isArray(o.machines)) return null;
  const machines = (o.machines as { label?: unknown }[]).map((m) => String(m?.label ?? "")).filter((l) => l !== "").join(", ");
  const test = o.format === "llm-super-bench-test";
  if (!test && o.format !== "llm-super-bench-quality") return null;
  const b = (o.benchmark ?? {}) as { name?: unknown; questions?: unknown };
  const what = test ? String(o.title ?? o.kind) : `${String(b.name ?? "Quality")} (${String(b.questions ?? "?")})`;
  return { name, kind: test ? String(o.kind) : "quality", createdAt: o.createdAt, title: `${what}: ${machines}`.slice(0, 200), complete: o.complete !== false };
}

/** Saved quality and test files, newest first. */
export async function listResults(dir: string = RUNS_DIR): Promise<SavedResult[]> {
  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => QUALITY_NAME.test(n) || TEST_NAME.test(n));
  } catch {
    return [];
  }
  const time = (n: string) => n.slice(n.search(/\d{4}-/));
  names.sort((a, b) => time(b).localeCompare(time(a)));
  const out: SavedResult[] = [];
  for (const name of names.slice(0, MAX_LISTED)) {
    const path = resolve(dir, name);
    let stamp: string;
    try {
      const s = await stat(path);
      stamp = `${s.mtimeMs}-${s.size}`;
    } catch {
      continue;
    }
    let known = described.get(path);
    if (!known || known.stamp !== stamp) {
      known = { stamp, saved: describe(name, await readJson(path, MAX_QUALITY_BYTES)) };
      described.set(path, known);
    }
    if (known.saved) out.push(known.saved);
  }
  return out;
}
