/**
 * SciCode (Tian et al., Apache-2.0): 65 research problems from physics, chemistry, biology, maths and
 * materials science, split into 288 numbered steps. Each step asks for one Python function; later
 * steps build on the model's OWN code for the earlier ones, the way the test's own harness runs it.
 *
 * Every step's code is run against the test's own test cases, whose expected values come from the
 * test's data file (test_data.h5). The code runs in a Docker container with no network, a memory
 * cap and a time limit, never on this machine directly: it is code a model wrote.
 *
 * Scores: a PROBLEM is right when every one of its steps passes; STEPS RIGHT is the share of steps
 * that pass. Three steps (13.6, 62.1, 76.3) are given by the test's authors rather than asked, as
 * in the test's own harness, and are not counted in either number.
 */

import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptResult } from "./ifeval.ts";
import type { Answer } from "./runner.ts";
import { spread } from "./suite.ts";
import type { AskFn, Question } from "./suite.ts";

export interface SciCodeStep {
  step_number: string;
  step_description_prompt: string;
  step_background: string;
  function_header: string;
  return_line: string;
  test_cases: string[];
}

export interface SciCodeRow {
  problem_id: string;
  problem_name: string;
  required_dependencies: string;
  sub_steps: SciCodeStep[];
}

/** Steps whose code the authors supply instead of asking for it, by problem and step position (0-based). */
export const GIVEN_STEPS: Record<string, number> = { "13": 5, "62": 0, "76": 2 };
export const givenStepFile = (problemId: string) => `${problemId}.${GIVEN_STEPS[problemId]! + 1}.txt`;

export function sciCodeRow(raw: unknown): SciCodeRow | null {
  const r = raw as Record<string, unknown>;
  if (typeof r?.problem_id !== "string" || typeof r.required_dependencies !== "string" || !Array.isArray(r.sub_steps) || r.sub_steps.length === 0) return null;
  for (const s of r.sub_steps as Record<string, unknown>[]) {
    if (typeof s?.step_number !== "string" || typeof s.step_description_prompt !== "string" || typeof s.function_header !== "string") return null;
    if (!Array.isArray(s.test_cases) || !s.test_cases.every((t) => typeof t === "string")) return null;
    // The steps the authors supply (13.6, 62.1, 76.3) are published with no return line and no test cases.
    if (s.return_line === null || s.return_line === undefined) s.return_line = "";
    if (typeof s.return_line !== "string") return null;
    if (typeof s.step_background !== "string") s.step_background = "";
  }
  return { problem_id: r.problem_id, problem_name: String(r.problem_name ?? ""), required_dependencies: r.required_dependencies, sub_steps: r.sub_steps as SciCodeStep[] };
}

/** The test's own templates and the three given steps, as downloaded beside the questions. */
export interface SciCodeFiles {
  /** background_comment_template.txt: the default, the model writes its own background as a comment. */
  template: string;
  /** multistep_template.txt: used with --background, where the step's background is given. */
  backgroundTemplate: string;
  /** Code for the given steps, by problem id. */
  given: Record<string, string>;
}

/** The code in a reply, read the way the test's own harness reads it (scicode/gen/models.py, extract_python_script). */
export function extractPython(response: string): string {
  let code: string;
  if (response.includes("```")) {
    code = response.includes("```python") ? response.split("```python")[1]!.split("```")[0]! : (response.split("```")[1] ?? "").split("```")[0]!;
  } else {
    code = response;
  }
  // The dependencies are added once, above everything; imports the model wrote are taken out.
  return code.replace(/^\s*(import .*|from .*\s+import\s+.*)/gm, "");
}

/** The prompt for step `n` (0-based) given the code so far, as the test's own harness builds it (eval/inspect_ai/scicode.py). */
export function stepPrompt(row: SciCodeRow, n: number, previous: string[], files: SciCodeFiles, withBackground: boolean): string {
  const describe = (s: SciCodeStep) => (withBackground ? `${s.step_description_prompt}\n${s.step_background}` : s.step_description_prompt);
  const lines: string[] = [];
  for (let i = 0; i < n; i++) lines.push(describe(row.sub_steps[i]!), previous[i] ?? "", "------");
  const step = row.sub_steps[n]!;
  const next = [describe(step), `${step.function_header}\n\n${step.return_line}`].join("\n\n");
  const template = withBackground ? files.backgroundTemplate : files.template;
  return template
    .replace("{problem_steps_str}", () => lines.slice(0, -1).join("\n\n"))
    .replace("{next_step_str}", () => next)
    .replace("{dependencies}", () => row.required_dependencies);
}

/** The script that tests step `n`: dependencies, the earlier steps' code, this step's code, then the test cases. */
export function testScript(row: SciCodeRow, n: number, previous: string[], code: string, h5Path: string): string {
  const step = row.sub_steps[n]!;
  const parts = [
    `${row.required_dependencies}\n${previous.slice(0, n).join("\n")}\n`,
    code,
    "\n\nfrom scicode.parse.parse import process_hdf5_to_tuple\n\n",
    `targets = process_hdf5_to_tuple(${JSON.stringify(step.step_number)}, ${step.test_cases.length}, ${JSON.stringify(h5Path)})\n`,
  ];
  step.test_cases.forEach((tc, i) => parts.push(`target = targets[${i}]\n\n${tc}\n`));
  return parts.join("\n");
}

export interface SandboxResult {
  passed: boolean;
  timedOut: boolean;
  /** The end of what the script printed, for the results file. */
  output: string;
}

export interface Sandbox {
  /** Where the test data file is, as the script inside the sandbox sees it. */
  h5Path: string;
  run(script: string, timeoutMs: number): Promise<SandboxResult>;
}

export const SANDBOX_IMAGE = "llm-super-bench-scicode:1";

/** The command line that runs one script in a locked-down container. Pure, so it can be tested. */
export function dockerArgs(o: { name: string; workDir: string; h5File: string; image: string }): string[] {
  return [
    "run", "--rm", "--name", o.name,
    "--network", "none",
    "--memory", "4g", "--cpus", "2", "--pids-limit", "256",
    "--read-only", "--tmpfs", "/tmp:size=512m",
    "--security-opt", "no-new-privileges",
    "-v", `${o.workDir}:/work:ro`,
    "-v", `${o.h5File}:/data/test_data.h5:ro`,
    "-w", "/tmp",
    "-e", "MPLBACKEND=Agg", "-e", "MPLCONFIGDIR=/tmp/mpl",
    o.image, "python", "/work/step.py",
  ];
}

/** Runs each script in a fresh container from SANDBOX_IMAGE (built from quality/scicode/sandbox/). `docker` can be `podman`. */
export function dockerSandbox(o: { h5File: string; docker?: string; image?: string }): Sandbox {
  const docker = o.docker ?? "docker";
  const image = o.image ?? SANDBOX_IMAGE;
  return {
    h5Path: "/data/test_data.h5",
    async run(script, timeoutMs) {
      const dir = await mkdtemp(join(tmpdir(), "slb-scicode-"));
      const name = `slb-scicode-${randomUUID().slice(0, 12)}`;
      try {
        await writeFile(join(dir, "step.py"), script);
        const proc = Bun.spawn([docker, ...dockerArgs({ name, workDir: dir, h5File: o.h5File, image })], { stdout: "pipe", stderr: "pipe" });
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          Bun.spawn([docker, "kill", name], { stdout: "ignore", stderr: "ignore" });
          proc.kill();
        }, timeoutMs);
        const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
        clearTimeout(timer);
        return { passed: code === 0 && !timedOut, timedOut, output: `${out}\n${err}`.trim().slice(-600) };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

/** The last line of an error, which is usually the one that says what went wrong. */
const lastLine = (text: string) => text.split("\n").map((l) => l.trim()).filter((l) => l !== "").pop() ?? "";

export function sciCodeQuestions(rows: SciCodeRow[], o: { limit: number | null; files: SciCodeFiles; sandbox: Sandbox; withBackground: boolean; timeoutMs: number }): Question[] {
  return spread(rows, o.limit).map((row) => ({
    key: row.problem_id,
    prompt: `SciCode problem ${row.problem_id} (${row.sub_steps.length} steps)`,
    check: () => ({ key: row.problem_id, strict: false, loose: false, rules: [], empty: true }),
    solve: async (ask: AskFn) => {
      const previous: string[] = [];
      const rules: PromptResult["rules"] = [];
      const notes: string[] = [];
      const replies: string[] = [];
      let error: string | null = null;
      let truncated = false;
      let thinkingOnly = 0;
      let asked = 0;
      const given = GIVEN_STEPS[row.problem_id];
      for (let n = 0; n < row.sub_steps.length; n++) {
        const step = row.sub_steps[n]!;
        if (given === n) {
          previous[n] = o.files.given[row.problem_id] ?? "";
          continue;
        }
        const answer = await ask(stepPrompt(row, n, previous, o.files, o.withBackground));
        asked++;
        if (answer.truncated) truncated = true;
        if (answer.thinkingOnly) thinkingOnly++;
        replies.push(`--- step ${step.step_number} ---\n${answer.text}`);
        // A step that got no reply still leaves a place for its code, so the later steps are asked as the harness asks them.
        const code = answer.error === null ? extractPython(answer.text) : "";
        previous[n] = code;
        if (answer.error !== null) {
          error ??= `step ${step.step_number}: ${answer.error}`;
          rules.push({ id: "steps", strict: false, loose: false });
          notes.push(`${step.step_number} no reply`);
          continue;
        }
        const run = await o.sandbox.run(testScript(row, n, previous, code, o.sandbox.h5Path), o.timeoutMs);
        rules.push({ id: "steps", strict: run.passed, loose: run.passed });
        notes.push(`${step.step_number} ${run.passed ? "pass" : run.timedOut ? "timed out" : `fail (${lastLine(run.output).slice(0, 160)})`}`);
      }
      const all = rules.length > 0 && rules.every((r) => r.strict);
      const result: PromptResult = {
        key: row.problem_id,
        strict: all,
        loose: all,
        rules,
        empty: replies.every((r) => r.endsWith("---\n")),
        detail: `${rules.filter((r) => r.strict).length}/${rules.length} steps passed: ${notes.join("; ")}`,
      };
      const answer: Answer = { text: replies.join("\n\n"), truncated, thinkingOnly: asked > 0 && thinkingOnly === asked, error };
      return { result, answer };
    },
  }));
}
