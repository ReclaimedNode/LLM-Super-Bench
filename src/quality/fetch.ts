/**
 * `bun run quality:fetch [suite|all]` -- downloads a published test's questions, unchanged, into
 * quality/<suite>/, checks them, and prints a fingerprint. Run once per suite.
 *
 *   bun run quality:fetch              IFEval (default)
 *   bun run quality:fetch mmlu-pro
 *   bun run quality:fetch all
 *
 * IFEval comes from Google Research's repository, with its Apache 2.0 licence file. The others
 * come from the Hugging Face dataset viewer's row service, 100 rows a request, and are written one
 * row per line exactly as the service returns them. Nothing is saved unless the download is the
 * full published set and every row is the shape this tool reads.
 */

import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { IFEVAL_DIR } from "./data.ts";
import { FETCH_ALL_IDS, SCICODE_TEMPLATE_FILES, SUITES, SUITE_IDS, isSuiteId, questionsFromText, sciCodeDataReady, suiteDir, suiteFile } from "./suites.ts";
import { GIVEN_STEPS, givenStepFile } from "./scicode.ts";
import type { HfSource, Suite, SuiteId } from "./suites.ts";

const GOOGLE = "https://raw.githubusercontent.com/google-research/google-research/master";
export const IFEVAL_DATA_URL = `${GOOGLE}/instruction_following_eval/data/input_data.jsonl`;
export const IFEVAL_LICENSE_URL = `${GOOGLE}/LICENSE`;
const PAGE = 100;

/**
 * An optional Hugging Face access token, read from the HF_TOKEN environment variable (the name
 * Hugging Face's own tools use). A free token raises the download limits. It is only ever sent to
 * the Hugging Face row service, never written to disk or printed, and the tool works without it.
 */
export function hfHeaders(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const token = env.HF_TOKEN?.trim();
  return token ? { authorization: `Bearer ${token}` } : {};
}

type Fetch = typeof fetch;

async function getText(url: string, f: Fetch): Promise<string> {
  const response = await f(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`${url} answered HTTP ${response.status}`);
  return response.text();
}

interface HfEntry {
  row: unknown;
  truncated_cells?: string[];
}

/** One page of rows, retried with a growing pause when the service says to slow down. */
async function hfPage(src: HfSource, offset: number, f: Fetch, pause: (ms: number) => Promise<void>, length: number = PAGE): Promise<{ rows: HfEntry[]; total: number }> {
  const url = `https://datasets-server.huggingface.co/rows?dataset=${encodeURIComponent(src.dataset)}&config=${encodeURIComponent(src.config)}&split=${encodeURIComponent(src.split)}&offset=${offset}&length=${length}`;
  let last = "";
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      const response = await f(url, { signal: AbortSignal.timeout(60_000), headers: hfHeaders() });
      if (response.ok) {
        const body = (await response.json()) as { rows?: HfEntry[]; num_rows_total?: number };
        if (!Array.isArray(body.rows) || typeof body.num_rows_total !== "number") throw new Error("the reply was not a page of rows");
        return { rows: body.rows, total: body.num_rows_total };
      }
      last =
        response.status === 401 ? "HTTP 401 (HF_TOKEN was not accepted; check it, or unset it to download without one)"
        : response.status === 403 ? "HTTP 403 (this dataset is gated: accept its terms on its Hugging Face page, then set HF_TOKEN to a token from that account)"
        : `HTTP ${response.status}`;
      if (response.status !== 429 && response.status < 500) break;
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    await pause(Math.min(30_000, 1000 * 2 ** attempt));
  }
  throw new Error(`rows ${offset}+ failed: ${last}`);
}

export interface DownloadExtras {
  /** Called on each row as its page arrives (before the next page), so short-lived links in it can be used in time. */
  transform?: (row: unknown, index: number, fresh: () => Promise<unknown>) => Promise<unknown>;
  /**
   * The service cuts very large cells (a picture written out as text) to keep a page small. Ask again for
   * such a row on its own; if it is still cut, the row is kept with `_truncated` naming the cut cells.
   */
  refetchTruncated?: boolean;
}

export async function downloadHf(
  src: HfSource,
  f: Fetch = fetch,
  pause: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  pacing: () => Promise<void> = () => new Promise((r) => setTimeout(r, 400)),
  extras: DownloadExtras = {},
): Promise<string> {
  const lines: string[] = [];
  let total = Infinity;
  for (let offset = 0; offset < total; offset += PAGE) {
    const page = await hfPage(src, offset, f, pause);
    total = page.total;
    for (let i = 0; i < page.rows.length; i++) {
      let entry = page.rows[i]!;
      if (extras.refetchTruncated && (entry.truncated_cells?.length ?? 0) > 0) {
        await pacing();
        const alone = await hfPage(src, offset + i, f, pause, 1);
        if (alone.rows[0]) entry = alone.rows[0];
      }
      let row = entry.row;
      if ((entry.truncated_cells?.length ?? 0) > 0) row = { ...(row as object), _truncated: entry.truncated_cells };
      if (extras.transform) {
        const at = offset + i;
        // The same row asked for again, for links that were refused or ran out.
        const fresh = async () => (await hfPage(src, at, f, pause, 1)).rows[0]?.row ?? null;
        row = await extras.transform(row, at, fresh);
      }
      lines.push(JSON.stringify(row));
    }
    if (page.rows.length === 0) break;
    // Go gently: the service rate-limits fast downloaders, and a long set is over a hundred requests.
    if (offset + PAGE < total) await pacing();
  }
  return lines.join("\n") + "\n";
}

export async function fetchSuite(id: SuiteId, f: Fetch = fetch, pause?: (ms: number) => Promise<void>): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  const suite: Suite = SUITES[id];
  if (suite.generated) return { ok: false, error: `${suite.name} is made by this tool and has nothing to download.` };
  try {
    if (id === "ifeval") {
      const [data, license] = await Promise.all([getText(IFEVAL_DATA_URL, f), getText(IFEVAL_LICENSE_URL, f)]);
      const checked = questionsFromText(id, data, { limit: null });
      if (!checked.ok) return { ok: false, error: `The download was not the IFEval file, so nothing was saved. ${checked.error}` };
      if (!/Apache License/i.test(license) || !/Version 2\.0/i.test(license)) {
        return { ok: false, error: "The licence file did not read as the Apache License 2.0, so nothing was saved." };
      }
      await mkdir(IFEVAL_DIR, { recursive: true });
      await writeFile(suiteFile(id), data);
      await writeFile(resolve(IFEVAL_DIR, "LICENSE-APACHE-2.0.txt"), license);
      return { ok: true, message: `IFEval: saved ${checked.questions.length} questions and the Apache 2.0 licence to quality/ifeval/. SHA-256: ${createHash("sha256").update(data).digest("hex")}` };
    }
    if (suite.judged && !hfHeaders().authorization) {
      return { ok: false, error: `${suite.name} is a gated dataset: accept its terms at ${suite.source} while signed in to Hugging Face, make a read token at huggingface.co/settings/tokens, then run:  HF_TOKEN=hf_yourtoken bun run quality:fetch ${id}` };
    }
    const extras: DownloadExtras = id === "hle" ? { refetchTruncated: true } : {};
    // MMMU-Pro's picture links from the dataset viewer are refused (S3 AccessDenied), so its rows and
    // pictures come from the Parquet files Hugging Face publishes, read by a small Python helper.
    const text = id === "mmmu-pro" ? await mmmuProFromParquet(suiteDir(id)) : await downloadHf(suite.hf!, f, pause, undefined, extras);
    const checked = questionsFromText(id, text, { limit: null, dir: suiteDir(id) });
    if (!checked.ok) return { ok: false, error: `The download was not the ${suite.name} set, so nothing was saved. ${checked.error}` };
    await mkdir(suiteDir(id), { recursive: true });
    const notes: string[] = [];
    if (id === "scicode") notes.push(...(await fetchSciCodeFiles(f)));
    await writeFile(suiteFile(id), text);
    const sha = createHash("sha256").update(text).digest("hex");
    if (id === "mmmu-pro") {
      await rm(resolve(suiteDir(id), "data.jsonl.new"), { force: true });
      notes.push(`Read from the Parquet files of ${suite.hf!.dataset} (refs/convert/parquet) by quality/mmmu-pro/from_parquet.py; each picture was saved to images/ and its field replaced with {"file": ...}.`);
    }
    if (id === "hle") {
      const cut = text.split("\n").filter((l) => l.includes('"_truncated"')).length;
      if (cut > 0) notes.push(`${cut} row(s) came back cut short by the download service even when asked for alone; they are kept, marked _truncated, and left out when the test runs.`);
    }
    await writeFile(
      resolve(suiteDir(id), "SOURCE.txt"),
      `${suite.name}\nDownloaded ${new Date().toISOString()}\nFrom ${suite.hf!.dataset} (config ${suite.hf!.config}, split ${suite.hf!.split}) through the Hugging Face dataset viewer.\n${checked.questions.length} questions, one row per line, as returned.\n${notes.map((n) => `${n}\n`).join("")}SHA-256 of data.jsonl: ${sha}\nLicence: ${suite.license}\n`,
    );
    let message = `${suite.name}: saved ${checked.questions.length} questions to quality/${id}/. SHA-256: ${sha}`;
    if (id === "scicode") {
      const data = sciCodeDataReady();
      message += data.ok ? "\nSciCode's test data (test_data.h5) is in place." : `\n${data.error}`;
    }
    return { ok: true, message };
  } catch (err) {
    return { ok: false, error: `Could not download ${suite.name}: ${err instanceof Error ? err.message : String(err)}` };
  }
}

const SCICODE_COMMIT = "e3158ea011d4235245a547460d3688d7ccbf9900";
const SCICODE_RAW = `https://raw.githubusercontent.com/scicode-bench/SciCode/${SCICODE_COMMIT}`;

/** SciCode's prompt templates, its three given steps and its licence, from its repository at a fixed commit. */
async function fetchSciCodeFiles(f: Fetch): Promise<string[]> {
  const dir = suiteDir("scicode");
  const names = [SCICODE_TEMPLATE_FILES.template, SCICODE_TEMPLATE_FILES.backgroundTemplate, ...Object.keys(GIVEN_STEPS).map(givenStepFile)];
  const got = await Promise.all(names.map((n) => getText(`${SCICODE_RAW}/eval/data/${n}`, f)));
  const license = await getText(`${SCICODE_RAW}/LICENSE`, f);
  if (!/Apache License/i.test(license)) throw new Error("SciCode's licence file did not read as the Apache License");
  if (!got[0]!.includes("{next_step_str}") || !got[1]!.includes("{next_step_str}")) throw new Error("SciCode's prompt templates are not the ones this tool reads");
  for (let i = 0; i < names.length; i++) await writeFile(resolve(dir, names[i]!), got[i]!);
  await writeFile(resolve(dir, "LICENSE-APACHE-2.0.txt"), license);
  return [`Prompt templates, the three given steps and the licence from scicode-bench/SciCode at commit ${SCICODE_COMMIT}.`];
}

/** The command that runs the Parquet helper: uv with pyarrow when uv is installed, else python3 (which then needs pyarrow). */
export function parquetHelperCommand(hasUv: boolean, script: string, dir: string): string[] {
  return hasUv ? ["uv", "run", "--quiet", "--with", "pyarrow", "python3", script, dir] : ["python3", script, dir];
}

async function mmmuProFromParquet(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  // A conversion that finished but was not saved (it failed the check) is used again instead of downloaded again.
  const pending = resolve(dir, "data.jsonl.new");
  if (existsSync(pending) && existsSync(resolve(dir, "images")) && Date.now() - statSync(pending).mtimeMs < 7 * 24 * 3600_000) {
    console.log("MMMU-Pro: using the download already in quality/mmmu-pro/ (data.jsonl.new and images/). Delete data.jsonl.new to download again.");
    return readFile(pending, "utf8");
  }
  let hasUv = false;
  try {
    hasUv = (await Bun.spawn(["uv", "--version"], { stdout: "ignore", stderr: "ignore" }).exited) === 0;
  } catch {
    hasUv = false;
  }
  const cmd = parquetHelperCommand(hasUv, resolve(dir, "from_parquet.py"), dir);
  console.log(`MMMU-Pro: downloading about 680 MB of Parquet files and saving the pictures (${hasUv ? "uv + pyarrow" : "python3"})...`);
  let code: number;
  try {
    code = await Bun.spawn(cmd, { stdout: "inherit", stderr: "inherit" }).exited;
  } catch {
    throw new Error("python3 was not found. Install uv (brew install uv) and run this again.");
  }
  if (code === 3) throw new Error("the helper needs pyarrow. Install uv (brew install uv) and run this again; uv supplies pyarrow by itself.");
  if (code !== 0) throw new Error(`the Parquet helper stopped with status ${code} (see above)`);
  return readFile(resolve(dir, "data.jsonl.new"), "utf8");
}

async function main(): Promise<number> {
  const arg = process.argv[2] ?? "ifeval";
  const fetchable = SUITE_IDS.filter((i) => !SUITES[i].generated && !SUITES[i].external);
  const ids: SuiteId[] = arg === "all" ? FETCH_ALL_IDS : isSuiteId(arg) && fetchable.includes(arg) ? [arg] : [];
  if (ids.length === 0) {
    console.error(`Unknown test "${arg}". Choose from: ${fetchable.join(", ")}, all (every one but hle, which needs a Hugging Face account).`);
    return 2;
  }
  let status = 0;
  for (const id of ids) {
    const result = await fetchSuite(id);
    if (result.ok) console.log(result.message);
    else {
      console.error(result.error);
      status = 1;
    }
  }
  if (status === 0) console.log("Commit the downloaded files with the NOTICE in the same folder, or leave them out of git: they are large.");
  return status;
}

if (import.meta.main) process.exit(await main());
