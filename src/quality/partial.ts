/**
 * Answers written down as they arrive, so a quality run that is stopped, crashes or loses a machine can be
 * finished later with `bun run quality --resume` instead of starting again.
 *
 * results/quality-<start time>.partial.jsonl holds one header line (what was asked, of which machines), then
 * one line per answer. The header carries a fingerprint of everything that decides an answer: a resumed run
 * that would ask different questions, or ask them differently, is refused, because half a score from each of
 * two settings is a score of neither.
 */

import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { QuestionOutcome } from "./runner.ts";
import type { Question } from "./suite.ts";

export const PARTIAL_FORMAT = "llm-super-bench-quality-partial";
const PARTIAL_NAME = /^quality-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.partial\.jsonl$/;

/** Everything that decides an answer. Compared field by field, so a refusal can say what changed. */
export interface Fingerprint {
  test: string;
  questions: string;
  "reply limit": number;
  machines: string;
  "request settings": string;
  judge: string;
  options: string;
}

export interface PartialHeader {
  format: typeof PARTIAL_FORMAT;
  version: 1;
  createdAt: string;
  /** The command line of the run, without --resume, so a resume needs nothing typed again. */
  argv: string[];
  fingerprint: Fingerprint;
}

export interface PartialRun {
  header: PartialHeader;
  /** Answers worth keeping, by machine and question number. No-reply and ungraded ones are left out, so they are asked again. */
  done: Map<string, Map<number, QuestionOutcome>>;
  /** Seconds each machine spent answering, over every session so far. */
  busySec: Record<string, number>;
  /** How many answers are kept, and how many will be asked again. */
  kept: number;
  retry: number;
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

/** The questions as asked: their keys, text, system message and pictures' names, in order. */
export function questionsHash(questions: Question[]): string {
  return sha(JSON.stringify(questions.map((q) => [q.key, q.prompt, q.system ?? null, q.images ?? null])));
}

export const hashOf = (value: unknown) => sha(JSON.stringify(value ?? null));

export function fingerprintDiff(saved: Fingerprint, now: Fingerprint): string[] {
  return (Object.keys(now) as (keyof Fingerprint)[]).filter((k) => saved[k] !== now[k]);
}

export const stampOf = (createdAt: string) => createdAt.replace(/[:.]/g, "-");

export class PartialFile {
  readonly path: string;
  constructor(path: string) {
    this.path = path;
  }

  static async create(dir: string, header: PartialHeader): Promise<PartialFile> {
    const file = new PartialFile(resolve(dir, `quality-${stampOf(header.createdAt)}.partial.jsonl`));
    await mkdir(dirname(file.path), { recursive: true });
    await writeFile(file.path, JSON.stringify(header) + "\n");
    return file;
  }

  /** Marks the start of a resumed session, so its seconds add to the earlier ones. A cut-off last line is closed first. */
  startSession(): void {
    appendFileSync(this.path, `\n${JSON.stringify({ session: new Date().toISOString() })}\n`);
  }

  /** Written at once, not buffered: the point is to survive the next second. */
  add(laneId: string, i: number, outcome: QuestionOutcome, busySec: number): void {
    appendFileSync(this.path, JSON.stringify({ l: laneId, i, b: Math.round(busySec * 1000) / 1000, o: outcome }) + "\n");
  }

  async remove(): Promise<void> {
    await rm(this.path, { force: true });
  }
}

/** Reads a partial file. A last line cut short by a crash is skipped. Null when it is not a partial file. */
export function readPartial(text: string): PartialRun | null {
  let header: PartialHeader | null = null;
  const latest = new Map<string, Map<number, QuestionOutcome>>();
  const past: Record<string, number> = {};
  let session: Record<string, number> = {};
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (header === null) {
      if (o.format !== PARTIAL_FORMAT || o.version !== 1 || !Array.isArray(o.argv) || typeof o.fingerprint !== "object") return null;
      header = o as unknown as PartialHeader;
      continue;
    }
    if (o.session !== undefined) {
      for (const [l, b] of Object.entries(session)) past[l] = (past[l] ?? 0) + b;
      session = {};
      continue;
    }
    if (typeof o.l !== "string" || typeof o.i !== "number" || typeof o.o !== "object" || o.o === null) continue;
    const mine = latest.get(o.l) ?? new Map<number, QuestionOutcome>();
    mine.set(o.i, o.o as QuestionOutcome);
    latest.set(o.l, mine);
    if (typeof o.b === "number") session[o.l] = Math.max(session[o.l] ?? 0, o.b);
  }
  if (header === null) return null;
  for (const [l, b] of Object.entries(session)) past[l] = (past[l] ?? 0) + b;
  let kept = 0;
  let retry = 0;
  const done = new Map<string, Map<number, QuestionOutcome>>();
  for (const [l, outcomes] of latest) {
    const good = new Map([...outcomes].filter(([, x]) => x.error === null && !x.ungraded));
    kept += good.size;
    retry += outcomes.size - good.size;
    done.set(l, good);
  }
  return { header, done, busySec: past, kept, retry };
}

/** The file to resume: the one named, or the newest in results/. */
export async function findPartial(dir: string, named: string | null): Promise<string | null> {
  if (named !== null) return resolve(process.cwd(), named);
  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => PARTIAL_NAME.test(n));
  } catch {
    return null;
  }
  names.sort();
  const newest = names.at(-1);
  return newest ? resolve(dir, newest) : null;
}

export async function loadPartial(path: string): Promise<PartialRun | null> {
  try {
    return readPartial(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}
