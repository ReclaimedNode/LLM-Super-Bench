import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PROJECT_ROOT } from "../src/config.ts";
import type { MethodologyRecord } from "../src/methodology.ts";
import { buildSubmission, checkSubmission, issueUrl, mask, maskNotes, prepare } from "../src/submit.ts";
// @ts-ignore plain module
import { PRIVATE_PATTERNS, privateIn, slug } from "../public/submission-check.js";

const setup = { engine: "llama.cpp", modelFile: "Qwen4-32B-Q8_0.gguf", quant: "Q8_0", build: "b6123", slots: 4, contextPerSlot: 32768, vision: false, notes: "llama-server -m /Users/jody/models/Qwen4-32B-Q8_0.gguf --host 192.168.10.204 --api-key hunter2hunter2 -c 131072 -np 4" };
const runFile = (label: string) => ({
  format: "llm-super-bench-run", version: 1, kind: "sweep", createdAt: "2026-12-17T10:00:00.000Z", settings: { maxTokens: 512, thinking: "off", temperature: 0 }, complete: true,
  tool: { version: "1.0.0", commit: "c9cdf89aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
  machines: [{ id: "lane-0", label, model: "Qwen4-32B", setup }],
  rows: [
    { laneId: "lane-0", label, preset: "short", concurrency: 1, speedUnit: "tokens/sec", speed: { median: 41.25, min: 40, max: 42 }, throughput: { median: 41.25, min: 40, max: 42 }, firstWordSec: { median: 0.21, min: 0.2, max: 0.3 } },
    { laneId: "lane-0", label, preset: "short", concurrency: 16, speedUnit: "tokens/sec", speed: { median: 20.5, min: 20, max: 21 }, throughput: { median: 310.4, min: 300, max: 320 }, firstWordSec: { median: 0.9, min: 0.8, max: 1 } },
  ],
});
const qualityFile = (label: string) => ({
  format: "llm-super-bench-quality", version: 1, createdAt: "2026-12-17T11:00:00.000Z", benchmark: { id: "gsm8k", name: "GSM8K", source: "https://huggingface.co/datasets/openai/gsm8k", license: "MIT", questions: 2, of: 1319 },
  settings: { maxTokens: 1024, thinking: "off", temperature: 0 },
  machines: [{ id: "lane-0", label, model: "Qwen4-32B", setup, result: { laneId: "lane-0", asked: 2, answered: 2, errors: 0, truncated: 0, thinkingOnly: 0, score: { strict: 0.5 }, approximateRules: 0, byRule: {}, outcomes: [{ id: "q1", correct: true, truncated: false, thinkingOnly: false, error: null, response: "The answer is 18, as worked out at jody@studio", tokens: 90, sec: 2.1 }, { id: "q2", correct: false, truncated: false, thinkingOnly: false, error: "fetch failed: http://192.168.10.204:8000/v1/chat/completions", response: "", tokens: null, sec: 0.1 }] } }],
});
const record = (over: Partial<MethodologyRecord> = {}): MethodologyRecord => ({
  format: "llm-super-bench-methodology", version: 1, createdAt: "2026-12-17T09:59:00.000Z", machine: "studio-big", tool: { version: "1.0.0", commit: "c9cdf89aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", changed: false }, client: "darwin arm64, bun 1.3.0", model: "Qwen4-32B", setup, requestFields: "abc123", plan: ["M01", "M08", "M09"],
  steps: [
    { id: "M01", status: "done", startedAt: "2026-12-17T10:00:00.000Z", seconds: 900, files: ["run-sweep-2026-12-17T10-00-00-000Z.json", "sweep-2026-12-17T10-00-00-000Z.csv"], busyBefore: 0, data: {} },
    { id: "M08", status: "done", startedAt: "2026-12-17T11:00:00.000Z", seconds: 300, files: ["quality-2026-12-17T11-00-00-000Z.json"], busyBefore: null, data: { "quality/gsm8k/data.jsonl": "f".repeat(64) } },
    { id: "M09", status: "stopped", startedAt: "2026-12-17T12:00:00.000Z", seconds: 30, files: [], busyBefore: 0, data: {}, partial: "quality-2026-12-17T12-00-00-000Z.partial.jsonl" },
  ],
  ...over,
});
const files: Record<string, unknown> = { "run-sweep-2026-12-17T10-00-00-000Z.json": runFile("studio-big"), "quality-2026-12-17T11-00-00-000Z.json": qualityFile("studio-big") };
const build = (over: Partial<MethodologyRecord> = {}, hardware = "Mac Studio M3 Ultra, 512 GB") => buildSubmission({ record: record(over), hardware, read: async (n) => files[n] ?? null, now: new Date("2026-12-18T00:00:00.000Z") });

describe("masking what says where a machine is", () => {
  const samples = [
    "--host 192.168.10.204 --port 8000", "ssh jody@mac-studio-local", "curl http://studio.local:8000/v1", "/Users/jody/models/x.gguf", "/home/alisha/llama.cpp/build", "C:\\Users\\Jody\\models\\x.gguf",
    "--api-key hunter2hunter2", "--hf-token=hf_abcdefghijklmnopqrstuv", "OPENAI_API_KEY=sk-abcdefghijklmnop1234", "Authorization: Bearer abcdef1234567890", "password: correct-horse-battery", "mail me at someone@example.com", "aa:bb:cc:dd:ee:ff on eth0", "nas.lan and box.internal",
  ];
  test("every private pattern is gone after masking, and masking again changes nothing", () => {
    for (const s of samples) {
      expect(privateIn(s)).not.toBeNull();
      const once = mask(s);
      expect(privateIn(once)).toBeNull();
      expect(mask(once)).toBe(once);
    }
  });
  test("what a result legitimately says is left alone", () => {
    for (const s of ["41.3 tokens/sec", "first token: 0.25s", "Pass@3 82.6%, Pass^3 66.7%", "Pass@k", "llama-server -c 131072 -np 4 -ngl 99 --flash-attn", "vLLM 0.11.0", "run-sweep-2026-12-17T10-00-00-000Z.json", "short, 16 stream(s): all streams", "Qwen/Qwen4-32B-AWQ", "max_tokens: 512", "12:34:56"]) {
      expect(privateIn(s)).toBeNull();
      expect(mask(s)).toBe(s);
    }
  });
  test("launch notes lose every web address as well", () => {
    expect(maskNotes("vllm serve Qwen/Qwen4 --served-model-name qwen # behind https://litellm.example.club/v1")).toBe("vllm serve Qwen/Qwen4 --served-model-name qwen # behind <address>");
  });
  test("there is a mask for every pattern the repository refuses", () => {
    expect(PRIVATE_PATTERNS.length).toBe(11);
  });
});

describe("the submission file", () => {
  test("holds the finished steps under the hardware name, with nothing private, and would be accepted", async () => {
    const { bundle, masked, missing } = await build();
    expect(missing).toEqual([]);
    expect(masked).toBeGreaterThan(0);
    const text = JSON.stringify(bundle);
    for (const gone of ["studio-big", "192.168", "jody", "hunter2", "The answer is 18"]) expect(text).not.toContain(gone);
    expect(bundle.record.machine).toBe("Mac Studio M3 Ultra, 512 GB");
    expect(bundle.record.setup?.notes).toBe("llama-server -m /Users/<user>/models/Qwen4-32B-Q8_0.gguf --host x.x.x.x --api-key <key> -c 131072 -np 4");
    // Only JSON results travel, and only for steps that finished; an unfinished run's own file is not named.
    expect(Object.keys(bundle.files).sort()).toEqual(["quality-2026-12-17T11-00-00-000Z.json", "run-sweep-2026-12-17T10-00-00-000Z.json"]);
    expect(bundle.record.steps.map((s) => [s.id, s.files.length, "partial" in s])).toEqual([["M01", 1, false], ["M08", 1, false], ["M09", 0, false]]);
    const run = bundle.files["run-sweep-2026-12-17T10-00-00-000Z.json"] as ReturnType<typeof runFile>;
    expect(run.machines[0]!.label).toBe("Mac Studio M3 Ultra, 512 GB");
    expect(run.rows[0]!.speed.median).toBe(41.25);
    const check = checkSubmission(bundle);
    expect(check.errors).toEqual([]);
    expect(check.summary).toMatchObject({ hardware: "Mac Studio M3 Ultra, 512 GB", model: "Qwen4-32B", engine: "llama.cpp", quant: "Q8_0", tool: "c9cdf89", steps: ["M01", "M08"], headline: { speed: 41.25, unit: "tokens/sec", streams: 16, throughput: 310.4 } });
    expect(check.warnings.join(" ")).toContain("M09");
  });

  test("launch notes given at the time replace the machine's own everywhere, and are masked like them", async () => {
    const { bundle } = await buildSubmission({ record: record(), hardware: "Mac Studio M3 Ultra, 512 GB", launchNotes: "llama-server -c 131072 -np 4 --host 10.0.0.9", read: async (n) => files[n] ?? null });
    const want = "llama-server -c 131072 -np 4 --host x.x.x.x";
    expect(bundle.record.setup?.notes).toBe(want);
    expect((bundle.files["run-sweep-2026-12-17T10-00-00-000Z.json"] as ReturnType<typeof runFile>).machines[0]!.setup.notes).toBe(want);
    expect(JSON.stringify(bundle)).not.toContain("models/Qwen4");
    expect(checkSubmission(bundle).errors).toEqual([]);
  });

  test("a router's name is replaced too, the longer name first", async () => {
    const { bundle } = await build({ machine: "studio", router: "studio router" });
    expect(bundle.record.router).toBe("Router");
  });

  test("is refused, without repeating what was found, when private text is put back by hand", async () => {
    const { bundle } = await build();
    (bundle.record.setup as { notes: string }).notes = "served from 10.0.0.7 with --api-key s3cr3tvalue";
    const { errors } = checkSubmission(bundle);
    expect(errors.length).toBe(2);
    expect(errors.join(" ")).toContain("a network address");
    expect(errors.join(" ")).toContain("an API key");
    expect(errors.join(" ")).not.toContain("10.0.0.7");
    expect(errors.join(" ")).not.toContain("s3cr3tvalue");
  });

  test("is refused for the things that would mislead or break the results table", async () => {
    const good = (await build()).bundle;
    const bad = (change: (b: any) => void) => { const b = structuredClone(good); change(b); return checkSubmission(b).errors.join(" "); };
    expect(bad((b) => { b.format = "llm-super-bench-run"; })).toContain("not a submission file");
    expect(bad((b) => { b.version = 2; })).toContain("version 2");
    expect(bad((b) => { b.hardware = "<img src=x onerror=alert(1)>"; })).toContain("hardware name");
    expect(bad((b) => { b.hardware = "ask @someone | see"; })).toContain("hardware name");
    expect(bad((b) => { delete b.files["run-sweep-2026-12-17T10-00-00-000Z.json"]; })).toContain("M01's result is missing");
    expect(bad((b) => { b.files["test-extra.json"] = { format: "llm-super-bench-test" }; })).toContain("no finished step names");
    expect(bad((b) => { b.record.steps[0].files = ["../../etc/passwd.json"]; })).toContain("unexpected name");
    expect(bad((b) => { b.files["quality-2026-12-17T11-00-00-000Z.json"] = { format: "something-else" }; })).toContain("not in a format");
    expect(bad((b) => { for (const s of b.record.steps) s.status = "failed"; b.files = {}; })).toContain("No step in this run finished");
    expect(bad((b) => { b.record.tool.commit = "not a commit"; })).toContain("which version of the tool");
    expect(bad((b) => { b.record.plan = ["M01", "rm -rf"]; })).toContain("list of steps");
    expect(bad((b) => { b.notes = "x".repeat(501); })).toContain("notes");
    let deep: unknown = "end";
    for (let i = 0; i < 60; i++) deep = [deep];
    expect(bad((b) => { b.files["run-sweep-2026-12-17T10-00-00-000Z.json"].rows = deep; })).toContain("nested too deeply");
    for (const junk of [null, 3, "text", [], {}]) expect(checkSubmission(junk).errors.length).toBe(1);
  });

  test("says so, as a note and not a refusal, when the tool was changed or the server was busy", async () => {
    const { bundle } = await build({ tool: { version: "1.0.0", commit: "c9cdf89aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", changed: true } });
    bundle.record.steps[0]!.busyBefore = 2;
    const check = checkSubmission(bundle);
    expect(check.errors).toEqual([]);
    expect(check.warnings.join(" ")).toContain("uncommitted changes");
    expect(check.warnings.join(" ")).toContain("already handling 2");
  });

  test("the form's address carries the hardware and model, and nothing else from the run", async () => {
    const { bundle } = await build();
    const url = new URL(issueUrl(bundle));
    expect(url.origin + url.pathname).toBe("https://github.com/ReclaimedNode/LLM-SUPERBENCH-RESULTS/issues/new");
    expect(Object.fromEntries(url.searchParams)).toEqual({ template: "submit.yml", title: "Results: Mac Studio M3 Ultra, 512 GB · Qwen4-32B", hardware: "Mac Studio M3 Ultra, 512 GB", model: "Qwen4-32B" });
  });

  test("names become folders that cannot leave their place", () => {
    expect(slug("Mac Studio M3 Ultra, 512 GB")).toBe("mac-studio-m3-ultra-512-gb");
    expect(slug("../../.github/workflows")).toBe("github-workflows");
    expect(slug("Qwen/Qwen4-32B:AWQ")).toBe("qwen-qwen4-32b-awq");
    expect(slug("///")).toBe("unnamed");
    expect(slug("x".repeat(200)).length).toBe(60);
  });
});

describe("preparing a run from results/", () => {
  const dir = mkdtempSync(join(tmpdir(), "lsb-submit-"));
  const name = "methodology-2026-12-17T09-59-00-000Z.json";
  writeFileSync(join(dir, name), JSON.stringify(record()));
  test("refuses, and writes nothing, while a finished step's result is gone", async () => {
    const p = await prepare({ record: name, hardware: "Mac Studio M3 Ultra, 512 GB", dir });
    expect(p.ok).toBe(false);
    expect(p.name).toBeNull();
    expect(p.lines.join(" ")).toContain("no longer in results/");
  });
  test("writes the file beside the run and says what is in it", async () => {
    for (const [n, f] of Object.entries(files)) writeFileSync(join(dir, n), JSON.stringify(f));
    const p = await prepare({ record: name, hardware: "Mac Studio M3 Ultra, 512 GB", notes: "Room at 21C. Reach me at jody@example.com", dir });
    expect(p.ok).toBe(true);
    expect(p.name).toBe("submission-2026-12-17T09-59-00-000Z.json");
    expect(p.url).toContain("github.com/ReclaimedNode/LLM-SUPERBENCH-RESULTS");
    const saved = JSON.parse(readFileSync(join(dir, p.name!), "utf8"));
    expect(checkSubmission(saved).errors).toEqual([]);
    expect(saved.notes).toBe("Room at 21C. Reach me at <login>");
    expect(p.lines.join("\n")).toContain("Steps finished: M01, M08.");
    expect(p.lines.join("\n")).toContain("--api-key <key>");
  });
  test("a name that is not a run in results/ is refused", async () => {
    for (const bad of ["../race.config.json", "methodology-x.json/../../secret", "race.config.json"]) expect((await prepare({ record: bad, hardware: "Some machine", dir })).ok).toBe(false);
  });
});

describe("the page and the command", () => {
  const page = readFileSync(resolve(PROJECT_ROOT, "public/index.html"), "utf8");
  const script = readFileSync(resolve(PROJECT_ROOT, "public/tools.js"), "utf8");
  test("every share control the script looks up is in the page", () => {
    const wanted = [...script.matchAll(/\$\("(tools-[a-z-]+)"\)/g)].map((m) => m[1]!);
    expect(wanted).toContain("tools-share");
    for (const id of wanted) expect(page).toContain(`id="${id}"`);
  });
  test("bun run submit is a command", () => {
    expect(JSON.parse(readFileSync(resolve(PROJECT_ROOT, "package.json"), "utf8")).scripts.submit).toBe("bun run src/submit.ts");
  });
});

describe("the results page opens a submission", () => {
  test("as each result inside it, named for the hardware and the test", async () => {
    // @ts-ignore plain browser module
    const { submissionParts } = await import("../public/more-results.js");
    const { bundle } = await build();
    expect(submissionParts(bundle).map((p: [string, unknown]) => p[0]).sort()).toEqual(["Mac Studio M3 Ultra, 512 GB · quality", "Mac Studio M3 Ultra, 512 GB · run-sweep"]);
    expect(submissionParts({ format: "llm-super-bench-run" })).toBeNull();
    expect(submissionParts({ format: "llm-super-bench-submission", files: {} })).toEqual([]);
  });
});
