/**
 * The quality tests this tool knows, and where each one's questions come from.
 *
 * IFEval, MMLU-Pro, MMLU, GSM8K and MATH-500 are published datasets: `bun run quality:fetch <id>`
 * downloads each one unchanged into quality/<id>/ and checks it. The long-context test is made here.
 */

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { PROJECT_ROOT } from "../config.ts";
import type { PresetId } from "../types.ts";
import { IFEVAL_COUNT, parseIfEval, pickQuestions } from "./data.ts";
import { checkResponse } from "./ifeval.ts";
import { DEFAULT_LONGCTX_SIZES, LONGCTX_SIZES, longContextQuestions } from "./longctx.ts";
import { gsm8kQuestions, gsm8kRow, mathQuestions, mathRow } from "./math.ts";
import type { Gsm8kRow, MathRow } from "./math.ts";
import { mcQuestions, mmluProRow, mmluRow } from "./mc.ts";
import type { McRow } from "./mc.ts";
import type { Question, SuiteInfo } from "./suite.ts";
import { hleQuestions, hleRow } from "./hle.ts";
import type { HleRow } from "./hle.ts";
import type { JudgeConfig } from "./judge.ts";
import { missingImages, mmmuProQuestions, mmmuProRow } from "./mmmupro.ts";
import type { MmmuProRow } from "./mmmupro.ts";
import { GIVEN_STEPS, givenStepFile, sciCodeQuestions, sciCodeRow } from "./scicode.ts";
import type { Sandbox, SciCodeFiles, SciCodeRow } from "./scicode.ts";

export type SuiteId = "ifeval" | "mmlu-pro" | "mmlu" | "gsm8k" | "math500" | "longctx" | "mmmu-pro" | "scicode" | "hle" | "terminal-bench" | "tool-eval";

/** Where a published suite's rows are downloaded from: the Hugging Face dataset viewer's row service. */
export interface HfSource {
  dataset: string;
  config: string;
  split: string;
}

export interface Suite extends SuiteInfo {
  id: SuiteId;
  /** Null for ifeval (its own downloader) and for the generated suite. */
  hf: HfSource | null;
  /** True when the questions are written here from a seed. */
  generated: boolean;
  /** One line for the README and the help text. */
  measures: string;
  /** Graded by a second model: runs only with --judge. */
  judged?: boolean;
  /** Needs a model that takes pictures. */
  vision?: boolean;
  /** Runs the model's code: needs Docker. */
  sandboxed?: boolean;
  /** Run by another program and read back in (`bun run tbench`), not by `bun run quality`. */
  external?: boolean;
  /** Fewer rows than this in a download means it is not the published set. For a set whose size changes. */
  minRows?: number;
}

export const SUITES: Record<SuiteId, Suite> = {
  ifeval: {
    id: "ifeval", name: "IFEval", measures: "following instructions that code can check",
    source: "https://github.com/google-research/google-research/tree/master/instruction_following_eval",
    paper: "https://arxiv.org/abs/2311.07911", license: "Apache-2.0", of: IFEVAL_COUNT, hasLoose: true, hf: null, generated: false,
  },
  "mmlu-pro": {
    id: "mmlu-pro", name: "MMLU-Pro", measures: "knowledge and reasoning, 10-option multiple choice across 14 subjects",
    source: "https://huggingface.co/datasets/TIGER-Lab/MMLU-Pro", paper: "https://arxiv.org/abs/2406.01574",
    license: "MIT", of: 12032, hasLoose: true, hf: { dataset: "TIGER-Lab/MMLU-Pro", config: "default", split: "test" }, generated: false,
  },
  mmlu: {
    id: "mmlu", name: "MMLU", measures: "general knowledge, 4-option multiple choice across 57 subjects",
    source: "https://huggingface.co/datasets/cais/mmlu", paper: "https://arxiv.org/abs/2009.03300",
    license: "MIT", of: 14042, hasLoose: true, hf: { dataset: "cais/mmlu", config: "all", split: "test" }, generated: false,
  },
  gsm8k: {
    id: "gsm8k", name: "GSM8K", measures: "grade-school maths word problems, final number checked",
    source: "https://huggingface.co/datasets/openai/gsm8k", paper: "https://arxiv.org/abs/2110.14168",
    license: "MIT", of: 1319, hasLoose: true, hf: { dataset: "openai/gsm8k", config: "main", split: "test" }, generated: false,
  },
  math500: {
    id: "math500", name: "MATH-500", measures: "competition maths, final answer checked after normalising",
    source: "https://huggingface.co/datasets/HuggingFaceH4/MATH-500", paper: "https://arxiv.org/abs/2305.20050",
    license: "MIT (the source repositories openai/prm800k and the MATH dataset; the Hugging Face copy states none)",
    of: 500, hasLoose: true, hf: { dataset: "HuggingFaceH4/MATH-500", config: "default", split: "test" }, generated: false,
  },
  longctx: {
    id: "longctx", name: "Long context (needle, multi-key, variable chain)", measures: "finding facts buried in 4K to 128K tokens of text",
    source: "made in this project after RULER (NVIDIA, Apache-2.0) and needle-in-a-haystack (Kamradt, MIT)",
    paper: "https://arxiv.org/abs/2404.06654", license: "MIT (this project)", of: null, hasLoose: true, hf: null, generated: true,
  },
  "mmmu-pro": {
    id: "mmmu-pro", name: "MMMU-Pro (standard, 10 options)", measures: "college-level questions about pictures (charts, diagrams, art), 10-option multiple choice",
    source: "https://huggingface.co/datasets/MMMU/MMMU_Pro", paper: "https://arxiv.org/abs/2409.02813",
    license: "Apache-2.0", of: 1730, hasLoose: true, hf: { dataset: "MMMU/MMMU_Pro", config: "standard (10 options)", split: "test" }, generated: false, vision: true,
  },
  scicode: {
    id: "scicode", name: "SciCode", measures: "writing scientific Python, step by step, checked by running the test's own test cases",
    source: "https://github.com/scicode-bench/SciCode", paper: "https://arxiv.org/abs/2407.13168",
    license: "Apache-2.0", of: 65, hasLoose: false, hf: { dataset: "SciCode1/SciCode", config: "default", split: "test" }, generated: false, sandboxed: true,
  },
  hle: {
    id: "hle", name: "Humanity's Last Exam", measures: "expert-level questions with one exact answer, graded by a judge model",
    source: "https://huggingface.co/datasets/cais/hle", paper: "https://arxiv.org/abs/2501.14249",
    license: "MIT", of: null, minRows: 2000, hasLoose: false, hf: { dataset: "cais/hle", config: "default", split: "test" }, generated: false, judged: true,
  },
  "terminal-bench": {
    id: "terminal-bench", name: "Terminal-Bench", measures: "an agent doing real tasks in a terminal, checked by each task's own tests (run with bun run tbench)",
    source: "https://github.com/laude-institute/terminal-bench-2", paper: "https://www.tbench.ai",
    license: "Apache-2.0", of: null, hasLoose: false, hf: null, generated: false, external: true,
  },
  "tool-eval": {
    id: "tool-eval", name: "tool-eval-bench", measures: "calling tools in deterministic scenarios (choice, arguments, chains, restraint, error recovery, safety), graded pass, partial or fail by code (run with bun run tooleval)",
    source: "https://github.com/SeraphimSerapis/tool-eval-bench",
    license: "MIT", of: null, hasLoose: true, hf: null, generated: false, external: true,
  },
};

export const SUITE_IDS = Object.keys(SUITES) as SuiteId[];
/** The tests `bun run quality` runs itself. */
export const QUALITY_SUITE_IDS = SUITE_IDS.filter((i) => !SUITES[i].external);
/** The tests `bun run quality:fetch all` downloads: every published one, but not the judged one, which needs an account. */
export const FETCH_ALL_IDS = SUITE_IDS.filter((i) => !SUITES[i].generated && !SUITES[i].external && !SUITES[i].judged);

export function isSuiteId(v: string): v is SuiteId {
  return (SUITE_IDS as string[]).includes(v);
}

export const suiteDir = (id: SuiteId) => resolve(PROJECT_ROOT, "quality", id);
export const suiteFile = (id: SuiteId) => resolve(suiteDir(id), id === "ifeval" ? "input_data.jsonl" : "data.jsonl");

/** Parses a downloaded file of one JSON row per line into rows, checking the count and each row. */
export function parseRows<T>(text: string, convert: (raw: unknown, i: number) => T | null, expected: number | null): { ok: true; rows: T[] } | { ok: false; error: string } {
  const rows: T[] = [];
  const lines = text.split("\n").filter((l) => l.trim() !== "");
  for (let i = 0; i < lines.length; i++) {
    let raw: unknown;
    try {
      raw = JSON.parse(lines[i]!);
    } catch {
      return { ok: false, error: `Line ${i + 1} is not valid JSON.` };
    }
    const row = convert(raw, i);
    if (row === null) return { ok: false, error: `Line ${i + 1} is not a question this test understands.` };
    rows.push(row);
  }
  if (expected !== null && rows.length !== expected) return { ok: false, error: `Expected ${expected} questions and found ${rows.length}.` };
  return { ok: true, rows };
}

export interface LoadOptions {
  limit: number | null;
  sizes: PresetId[];
  charsPerToken: number;
  /** Override the file, for tests. */
  file?: string;
  /** Skip the check that the file holds the full published set, for tests. */
  anyCount?: boolean;
  /** The judge, for a judged test. */
  judge?: JudgeConfig;
  /** HLE: leave out the questions with a picture. */
  textOnly?: boolean;
  /** SciCode: where its code runs, how long a step may take, and whether the step's background is given. */
  sandbox?: Sandbox;
  sandboxTimeoutMs?: number;
  withBackground?: boolean;
  /** Override the folder the test's files are in, for tests. */
  dir?: string;
}

/** The three text files SciCode's harness reads beside its questions. */
export const SCICODE_TEMPLATE_FILES = { template: "background_comment_template.txt", backgroundTemplate: "multistep_template.txt" } as const;

export async function readSciCodeFiles(dir: string): Promise<{ ok: true; files: SciCodeFiles } | { ok: false; error: string }> {
  try {
    const given: Record<string, string> = {};
    for (const id of Object.keys(GIVEN_STEPS)) given[id] = await readFile(resolve(dir, givenStepFile(id)), "utf8");
    return {
      ok: true,
      files: {
        template: await readFile(resolve(dir, SCICODE_TEMPLATE_FILES.template), "utf8"),
        backgroundTemplate: await readFile(resolve(dir, SCICODE_TEMPLATE_FILES.backgroundTemplate), "utf8"),
        given,
      },
    };
  } catch {
    return { ok: false, error: "SciCode's prompt templates are missing. Run:  bun run quality:fetch scicode" };
  }
}

export const sciCodeDataFile = (dir: string) => resolve(dir, "test_data.h5");

/** Turns the text of a downloaded file into questions, refusing a file that is not the full, well-formed set. */
export function questionsFromText(
  id: SuiteId,
  text: string,
  o: Pick<LoadOptions, "limit" | "anyCount" | "judge" | "textOnly" | "sandbox" | "sandboxTimeoutMs" | "withBackground" | "dir"> & { sciCodeFiles?: SciCodeFiles },
): { ok: true; questions: Question[] } | { ok: false; error: string } {
  const expected = o.anyCount ? null : SUITES[id].of;
  if (id === "mmmu-pro") {
    const parsed = parseRows<MmmuProRow>(text, mmmuProRow, expected);
    return parsed.ok ? { ok: true, questions: mmmuProQuestions(parsed.rows, o.limit, o.dir ?? suiteDir(id)) } : parsed;
  }
  if (id === "scicode") {
    const parsed = parseRows<SciCodeRow>(text, sciCodeRow, expected);
    if (!parsed.ok) return parsed;
    // Checking a download needs only the rows; running it needs the sandbox and the templates too.
    if (!o.sandbox || !o.sciCodeFiles) return { ok: true, questions: parsed.rows.map((r) => ({ key: r.problem_id, prompt: "", check: () => ({ key: r.problem_id, strict: false, loose: false, rules: [], empty: true }) })) };
    return { ok: true, questions: sciCodeQuestions(parsed.rows, { limit: o.limit, files: o.sciCodeFiles, sandbox: o.sandbox, withBackground: o.withBackground ?? false, timeoutMs: o.sandboxTimeoutMs ?? 600_000 }) };
  }
  if (id === "hle") {
    const parsed = parseRows<HleRow | "cut">(text, hleRow, null);
    if (!parsed.ok) return parsed;
    // A row the download service cut short is left out: it is not the question as written.
    const rows = parsed.rows.filter((r): r is HleRow => r !== "cut");
    const min = o.anyCount ? 0 : SUITES.hle.minRows ?? 0;
    if (parsed.rows.length < min) return { ok: false, error: `Expected at least ${min} questions and found ${parsed.rows.length}.` };
    if (!o.judge) return { ok: true, questions: rows.map((r) => ({ key: r.id, prompt: r.question, check: () => ({ key: r.id, strict: false, loose: false, rules: [], empty: true }) })) };
    return { ok: true, questions: hleQuestions(rows, { limit: o.limit, textOnly: o.textOnly ?? false, judge: o.judge }) };
  }
  if (id === "terminal-bench" || id === "tool-eval" || id === "longctx") return { ok: false, error: `${SUITES[id].name} has no downloaded questions.` };
  if (id === "ifeval") {
    const parsed = parseIfEval(text, expected);
    if (!parsed.ok) return parsed;
    return { ok: true, questions: pickQuestions(parsed.rows, o.limit).map((row) => ({ key: row.key, prompt: row.prompt, check: (r: string) => checkResponse(row, r) })) };
  }
  if (id === "mmlu-pro" || id === "mmlu") {
    const parsed = parseRows<McRow>(text, id === "mmlu-pro" ? mmluProRow : mmluRow, expected);
    return parsed.ok ? { ok: true, questions: mcQuestions(parsed.rows, o.limit) } : parsed;
  }
  if (id === "gsm8k") {
    const parsed = parseRows<Gsm8kRow>(text, gsm8kRow, expected);
    return parsed.ok ? { ok: true, questions: gsm8kQuestions(parsed.rows, o.limit) } : parsed;
  }
  const parsed = parseRows<MathRow>(text, mathRow, expected);
  return parsed.ok ? { ok: true, questions: mathQuestions(parsed.rows, o.limit) } : parsed;
}

export async function loadSuite(id: SuiteId, o: LoadOptions): Promise<{ ok: true; questions: Question[] } | { ok: false; error: string }> {
  const suite = SUITES[id];
  if (suite.generated) return { ok: true, questions: longContextQuestions({ sizes: o.sizes, charsPerToken: o.charsPerToken }) };
  if (suite.external) return { ok: false, error: `${suite.name} is run by its own harness. Use:  bun run tbench` };
  if (suite.judged && !o.judge) {
    return { ok: false, error: `${suite.name} is graded by a second model, so it runs only when you name one: --judge "<machine name>", or --judge-url <url> --judge-model <id>.` };
  }
  const dir = o.dir ?? suiteDir(id);
  let sciCodeFiles: SciCodeFiles | undefined;
  if (id === "scicode") {
    if (!o.sandbox) return { ok: false, error: "SciCode runs the model's code, so it needs its sandbox." };
    const files = await readSciCodeFiles(dir);
    if (!files.ok) return files;
    sciCodeFiles = files.files;
  }
  let text: string;
  try {
    text = await readFile(o.file ?? (o.dir ? resolve(o.dir, "data.jsonl") : suiteFile(id)), "utf8");
  } catch {
    return { ok: false, error: `The ${suite.name} questions are not downloaded yet. Run:  bun run quality:fetch ${id}${suite.judged ? "   (it needs a Hugging Face token with access to the dataset: see quality/hle/NOTICE.md)" : ""}` };
  }
  if (id === "mmmu-pro") {
    const parsed = parseRows<MmmuProRow>(text, mmmuProRow, o.anyCount ? null : suite.of);
    if (!parsed.ok) return parsed;
    const missing = missingImages(parsed.rows, dir);
    if (missing > 0) return { ok: false, error: `${missing} of MMMU-Pro's pictures are missing from quality/mmmu-pro/images/. Run:  bun run quality:fetch mmmu-pro` };
  }
  return questionsFromText(id, text, { ...o, dir, ...(sciCodeFiles ? { sciCodeFiles } : {}) });
}

/** The SciCode test-data file, or why it is not there. */
export function sciCodeDataReady(dir: string = suiteDir("scicode")): { ok: true; file: string } | { ok: false; error: string } {
  const file = sciCodeDataFile(dir);
  if (existsSync(file)) return { ok: true, file };
  return {
    ok: false,
    error:
      "SciCode's test data (test_data.h5) is not in quality/scicode/. Its authors share it only through Google Drive, so it cannot be fetched automatically:\n" +
      "  1. Open https://drive.google.com/drive/folders/1W5GZW6_bdiDAiipuFMqdUhvUaHIj6-pR and download test_data.h5\n" +
      "  2. Put it at quality/scicode/test_data.h5",
  };
}

export { DEFAULT_LONGCTX_SIZES, LONGCTX_SIZES };
