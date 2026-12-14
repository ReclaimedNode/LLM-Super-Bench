import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadHf, saveMmmuProImages } from "../../src/quality/fetch.ts";
import { parseQualityArgs, buildQualityFile, formatTable } from "../../src/quality/cli.ts";
import { HLE_SYSTEM_PROMPT, hleQuestions, hleRow, judgePrompt } from "../../src/quality/hle.ts";
import type { HleRow } from "../../src/quality/hle.ts";
import { readVerdict, resolveJudge } from "../../src/quality/judge.ts";
import type { JudgeConfig } from "../../src/quality/judge.ts";
import { imageOrder, mmmuProQuestions, mmmuProRow } from "../../src/quality/mmmupro.ts";
import { parsePyStringList } from "../../src/quality/pylist.ts";
import { buildMessages, runQuality } from "../../src/quality/runner.ts";
import { dockerArgs, extractPython, sciCodeQuestions, sciCodeRow, stepPrompt, testScript } from "../../src/quality/scicode.ts";
import type { Sandbox, SciCodeFiles, SciCodeRow } from "../../src/quality/scicode.ts";
import { FETCH_ALL_IDS, QUALITY_SUITE_IDS, SUITES, loadSuite, questionsFromText } from "../../src/quality/suites.ts";
import { harborCommand, parseTbenchArgs, readJob, readTrial, tbenchFile, trialsToQuality } from "../../src/quality/tbench.ts";
import type { RaceConfig } from "../../src/types.ts";

const lane = { label: "A", baseUrl: "http://a", model: "m" };
const reply = (content: string) => new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }] }));

describe("Python list text", () => {
  test("reads lists of strings in either quote, with escapes", () => {
    expect(parsePyStringList("['a', 'b']")).toEqual(["a", "b"]);
    expect(parsePyStringList(`["it's", 'say "hi"', 'x\\ny']`)).toEqual(["it's", 'say "hi"', "x\ny"]);
    expect(parsePyStringList("['caf\\xe9', 'back\\\\slash', '\\d']")).toEqual(["café", "back\\slash", "\\d"]);
    expect(parsePyStringList("[]")).toEqual([]);
    expect(parsePyStringList("['a',]")).toEqual(["a"]);
  });
  test("refuses anything that is not a list of strings", () => {
    expect(parsePyStringList("['a', 3]")).toBeNull();
    expect(parsePyStringList("['a'")).toBeNull();
    expect(parsePyStringList("'a'")).toBeNull();
    expect(parsePyStringList("['a'] extra")).toBeNull();
  });
});

describe("MMMU-Pro", () => {
  const raw = {
    id: "test_History_1",
    question: "Compare <image 2> with <image 1>.",
    options: "['Rise', 'Fall', 'Flat']",
    image_1: { file: "images/0_1.png", width: 10, height: 10 },
    image_2: { file: "images/0_2.jpg" },
    image_3: null, image_4: null, image_5: null, image_6: null, image_7: null,
    img_type: "['Diagrams']", answer: "B", topic_difficulty: "Medium", subject: "History", explanation: "?",
  };
  test("rows: options from Python text, the letter, pictures in the order the text names them", () => {
    const row = mmmuProRow(raw, 0)!;
    expect(row).toMatchObject({ id: "test_History_1", category: "History", options: ["Rise", "Fall", "Flat"], answer: 1 });
    expect(row.images).toEqual(["images/0_2.jpg", "images/0_1.png"]);
    expect(imageOrder("no names", [1, 3])).toEqual([1, 3]);
    expect(imageOrder("<image 3> then <image 3> and <image 1>", [1, 2, 3])).toEqual([3, 1, 2]);
  });
  test("refuses rows with no pictures, a bad letter, or a picture path that leaves the folder", () => {
    expect(mmmuProRow({ ...raw, image_1: null, image_2: null }, 0)).toBeNull();
    expect(mmmuProRow({ ...raw, answer: "J" }, 0)).toBeNull();
    expect(mmmuProRow({ ...raw, image_1: { file: "../../etc/passwd" } }, 0)).toBeNull();
    expect(mmmuProRow({ ...raw, image_1: { src: "https://still-a-link" } }, 0)).toBeNull();
  });
  test("questions carry the pictures as files and score like MMLU-Pro", () => {
    const [q] = mmmuProQuestions([mmmuProRow(raw, 0)!], null, "/data/mmmu");
    expect(q!.images).toEqual(["/data/mmmu/images/0_2.jpg", "/data/mmmu/images/0_1.png"]);
    expect(q!.prompt).toContain("B. Fall");
    expect(q!.check("The answer is (B)")).toMatchObject({ strict: true });
    expect(q!.check("The answer is (A)")).toMatchObject({ strict: false });
  });
  test("a question with pictures is sent as text and image parts, files inlined", async () => {
    const dir = await mkdtemp(join(tmpdir(), "slb-img-"));
    try {
      await writeFile(join(dir, "p.png"), new Uint8Array([1, 2, 3]));
      const messages = (await buildMessages("Q?", { system: "S", images: [join(dir, "p.png"), "data:image/gif;base64,AA=="] })) as { role: string; content: unknown }[];
      expect(messages[0]).toEqual({ role: "system", content: "S" });
      const parts = messages[1]!.content as { type: string; text?: string; image_url?: { url: string } }[];
      expect(parts[0]).toEqual({ type: "text", text: "Q?" });
      expect(parts[1]!.image_url!.url).toBe("data:image/png;base64,AQID");
      expect(parts[2]!.image_url!.url).toBe("data:image/gif;base64,AA==");
      expect(await buildMessages("plain")).toEqual([{ role: "user", content: "plain" }]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("fetch saves each picture and puts the file where the link was", async () => {
    const dir = await mkdtemp(join(tmpdir(), "slb-mmmu-"));
    try {
      const f = (async (url: string) => {
        expect(url).toBe("https://signed/1");
        return new Response(new Uint8Array([9, 9]), { headers: { "content-type": "image/jpeg" } });
      }) as unknown as typeof fetch;
      const out = (await saveMmmuProImages(dir, f)({ ...raw, image_1: { src: "https://signed/1", width: 5, height: 6 }, image_2: null }, 7)) as Record<string, unknown>;
      expect(out.image_1).toEqual({ file: "images/7_1.jpg", width: 5, height: 6 });
      expect([...(await readFile(join(dir, "images/7_1.jpg")))]).toEqual([9, 9]);
      // A refused link is replaced with a freshly signed one from the same row.
      const tried: string[] = [];
      const g = (async (url: string) => {
        tried.push(url);
        return url === "https://signed/new" ? new Response(new Uint8Array([1]), { headers: { "content-type": "image/png" } }) : new Response("AccessDenied", { status: 403 });
      }) as unknown as typeof fetch;
      const again = (await saveMmmuProImages(dir, g, {}, async () => {})({ ...raw, image_1: { src: "https://signed/old" }, image_2: null }, 8, async () => ({ image_1: { src: "https://signed/new" } }))) as Record<string, unknown>;
      expect(tried).toEqual(["https://signed/old", "https://signed/new"]);
      expect(again.image_1).toEqual({ file: "images/8_1.png" });
      const never = (async () => new Response("AccessDenied", { status: 403 })) as unknown as typeof fetch;
      await expect(saveMmmuProImages(dir, never, {}, async () => {})({ ...raw, image_1: { src: "https://x" }, image_2: null }, 9)).rejects.toThrow("HTTP 403 (AccessDenied)");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("loading refuses a download whose pictures are missing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "slb-mmmu-"));
    try {
      await writeFile(join(dir, "data.jsonl"), JSON.stringify(raw) + "\n");
      const r = await loadSuite("mmmu-pro", { limit: null, sizes: [], charsPerToken: 4, dir, anyCount: true });
      expect(r.ok).toBe(false);
      await mkdir(join(dir, "images"));
      await writeFile(join(dir, "images/0_1.png"), "x");
      await writeFile(join(dir, "images/0_2.jpg"), "x");
      const ok = await loadSuite("mmmu-pro", { limit: null, sizes: [], charsPerToken: 4, dir, anyCount: true });
      expect(ok.ok && ok.questions.length).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("the download service", () => {
  test("rows are transformed as their page arrives, and a cut row is asked for alone", async () => {
    const asked: string[] = [];
    const f = (async (url: string) => {
      asked.push(url);
      if (url.endsWith("length=1")) return new Response(JSON.stringify({ rows: [{ row: { n: 1, big: "full" }, truncated_cells: [] }], num_rows_total: 2 }));
      return new Response(JSON.stringify({ rows: [{ row: { n: 0 } }, { row: { n: 1, big: "cut" }, truncated_cells: ["big"] }], num_rows_total: 2 }));
    }) as unknown as typeof fetch;
    const text = await downloadHf({ dataset: "d", config: "c", split: "s" }, f, async () => {}, async () => {}, {
      refetchTruncated: true,
      transform: async (row, i) => ({ ...(row as object), i }),
    });
    expect(text.trimEnd().split("\n").map((l) => JSON.parse(l))).toEqual([{ n: 0, i: 0 }, { n: 1, big: "full", i: 1 }]);
    expect(asked[1]).toContain("offset=1&length=1");
  });
  test("a row still cut when asked alone is kept and marked", async () => {
    const f = (async () => new Response(JSON.stringify({ rows: [{ row: { n: 0 }, truncated_cells: ["image"] }], num_rows_total: 1 }))) as unknown as typeof fetch;
    const text = await downloadHf({ dataset: "d", config: "c", split: "s" }, f, async () => {}, async () => {}, { refetchTruncated: true });
    expect(JSON.parse(text)).toEqual({ n: 0, _truncated: ["image"] });
  });
});

describe("the judge", () => {
  test("reads the last yes or no, in plain lines or markdown", () => {
    expect(readVerdict("extracted_final_answer: 42\nreasoning: same\ncorrect: yes\nconfidence: 90")).toEqual({ correct: true, extracted: "42" });
    expect(readVerdict("**extracted_final_answer:** None\n**correct:** no")).toEqual({ correct: false, extracted: "None" });
    expect(readVerdict('{"extracted_final_answer": "B", "correct": "yes"}')).toEqual({ correct: true, extracted: "B" });
    expect(readVerdict("I think it matches.")).toBeNull();
  });
  test("is a named machine, or a URL and model with the key from JUDGE_API_KEY", () => {
    const lanes = [{ label: "Claude", baseUrl: "http://router:4000", model: "claude-x", apiKey: "k" }] as never;
    expect(resolveJudge({ judge: "claude" }, lanes)).toMatchObject({ ok: true, judge: { label: "Claude", baseUrl: "http://router:4000", apiKey: "k" } });
    expect(resolveJudge({ judge: "nobody" }, lanes).ok).toBe(false);
    expect(resolveJudge({ judgeUrl: "http://j:4000/v1/", judgeModel: "gpt" }, [], { JUDGE_API_KEY: "s" })).toMatchObject({ ok: true, judge: { baseUrl: "http://j:4000", model: "gpt", apiKey: "s" } });
    expect(resolveJudge({ judgeUrl: "http://j" }, []).ok).toBe(false);
  });
});

describe("Humanity's Last Exam", () => {
  const raw = { id: "abc", question: "What is 6*7?", image: "", answer: "42", answer_type: "exactMatch", category: "Math", raw_subject: "x", rationale: "r", author_name: "a", canary: "c" };
  const judge: JudgeConfig = { label: "J", baseUrl: "http://judge", model: "jm", maxTokens: 100, timeoutMs: 1000 };
  test("rows: a picture is a data URL; a cut row is set aside", () => {
    expect(hleRow(raw)).toMatchObject({ id: "abc", image: null, category: "Math" });
    expect((hleRow({ ...raw, image: "data:image/png;base64,AA" }) as HleRow).image).toBe("data:image/png;base64,AA");
    expect(hleRow({ ...raw, _truncated: ["image"] })).toBe("cut");
    expect(hleRow({ ...raw, answer: "" })).toBeNull();
  });
  test("the judge prompt is HLE's own, with $ and braces in answers kept as written", () => {
    const p = judgePrompt({ ...(hleRow(raw) as HleRow), answer: "$& {response}" }, "Answer: 41");
    expect(p).toContain("[correct_answer]: $& {response}");
    expect(p).toContain("[response]: Answer: 41");
    expect(p).toStartWith("Judge whether the following [response]");
  });
  test("runs only with a judge", async () => {
    const text = JSON.stringify(raw) + "\n";
    expect(parseQualityArgs(["--suite", "hle"]).ok).toBe(false);
    expect(parseQualityArgs(["--suite", "hle", "--judge", "Claude"]).ok).toBe(true);
    expect(parseQualityArgs(["--suite", "gsm8k", "--judge", "Claude"]).ok).toBe(false);
    expect(parseQualityArgs(["--suite", "gsm8k", "--text-only"]).ok).toBe(false);
    const dir = await mkdtemp(join(tmpdir(), "slb-hle-"));
    try {
      await writeFile(join(dir, "data.jsonl"), text);
      const r = await loadSuite("hle", { limit: null, sizes: [], charsPerToken: 4, dir, anyCount: true });
      expect(r.ok).toBe(false);
      expect(!r.ok && r.error).toContain("--judge");
      expect(FETCH_ALL_IDS).not.toContain("hle");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("the machine gets HLE's system prompt; the judge grades; a judge that fails leaves it NOT GRADED", async () => {
    const seen: { url: string; body: { messages: { role: string; content: unknown }[] } }[] = [];
    let judgeReplies = ["extracted_final_answer: 42\ncorrect: yes", "no verdict here", "still none"];
    const f = (async (url: string, init: { body: string }) => {
      const body = JSON.parse(init.body);
      seen.push({ url, body });
      if (url.startsWith("http://judge")) return reply(judgeReplies.shift() ?? "correct: no");
      return reply("Explanation: x\nAnswer: 42\nConfidence: 80%");
    }) as unknown as typeof fetch;
    const rows = [hleRow(raw) as HleRow, hleRow({ ...raw, id: "def" }) as HleRow];
    const questions = hleQuestions(rows, { limit: null, textOnly: false, judge: { ...judge }, fetchImpl: f });
    expect(questions[0]!.system).toBe(HLE_SYSTEM_PROMPT);
    const [m] = await runQuality({ lanes: [{ laneId: "lane-0", lane }], questions, maxTokens: 50, streams: 1, timeoutMs: 1000, fetchImpl: f });
    expect(seen[0]!.body.messages[0]).toEqual({ role: "system", content: HLE_SYSTEM_PROMPT });
    expect(m!.score.promptStrict).toBe(0.5);
    expect(m!.ungraded).toBe(1);
    expect(m!.outcomes[0]!.detail).toContain("42");
    const file = buildQualityFile({ suite: SUITES.hle, config: { lanes: [lane] } as unknown as RaceConfig, setups: {}, results: [m!], questions: 2, maxTokens: 50, thinking: "off", judge });
    expect(file.judge).toEqual({ label: "J", model: "jm" });
    expect(formatTable(file)).toContain("NOT GRADED");
    expect(formatTable(file)).toContain("RIGHT (JUDGED)");
  });
  test("--text-only leaves out the questions with a picture", () => {
    const rows = [hleRow(raw) as HleRow, hleRow({ ...raw, id: "p", image: "data:image/png;base64,AA" }) as HleRow];
    expect(hleQuestions(rows, { limit: null, textOnly: true, judge }).length).toBe(1);
    expect(hleQuestions(rows, { limit: null, textOnly: false, judge })[1]!.images).toEqual(["data:image/png;base64,AA"]);
  });
});

describe("SciCode", () => {
  const row: SciCodeRow = sciCodeRow({
    problem_id: "5", problem_name: "p", required_dependencies: "import numpy as np",
    sub_steps: [
      { step_number: "5.1", step_description_prompt: "Do A.", step_background: "BG A", function_header: "def a(x):", return_line: "    return r", test_cases: ["assert a(1) == target"], ground_truth_code: null },
      { step_number: "5.2", step_description_prompt: "Do B.", step_background: "BG B", function_header: "def b(x):", return_line: "    return r", test_cases: ["assert b(1) == target", "assert b(2) == target"], ground_truth_code: null },
    ],
  })!;
  const files: SciCodeFiles = { template: "P:{problem_steps_str}|N:{next_step_str}|D:{dependencies}", backgroundTemplate: "BG|{problem_steps_str}|{next_step_str}|{dependencies}", given: { "13": "def given(): pass" } };

  test("code is read from the reply the way SciCode's harness reads it", () => {
    expect(extractPython("Here:\n```python\nimport numpy as np\nfrom scipy import linalg\ndef f():\n    return 1\n```\nDone")).toBe("\n\ndef f():\n    return 1\n");
    expect(extractPython("```\ndef g(): pass\n```")).toBe("\ndef g(): pass\n");
    expect(extractPython("def h(): pass")).toBe("def h(): pass");
  });
  test("each step's prompt carries the earlier steps and the model's own code for them", () => {
    expect(stepPrompt(row, 0, [], files, false)).toBe("P:|N:Do A.\n\ndef a(x):\n\n    return r|D:import numpy as np");
    expect(stepPrompt(row, 1, ["def a(x): return 2"], files, false)).toBe("P:Do A.\n\ndef a(x): return 2|N:Do B.\n\ndef b(x):\n\n    return r|D:import numpy as np");
    expect(stepPrompt(row, 1, ["CODE"], files, true)).toStartWith("BG|Do A.\nBG A\n\nCODE|Do B.\nBG B");
  });
  test("the test script is dependencies, earlier code, this code, then the test cases against the data file", () => {
    const s = testScript(row, 1, ["def a(x): return 2"], "def b(x): return 3", "/data/test_data.h5");
    expect(s).toStartWith("import numpy as np\ndef a(x): return 2\n");
    expect(s).toContain("def b(x): return 3");
    expect(s).toContain('targets = process_hdf5_to_tuple("5.2", 2, "/data/test_data.h5")');
    expect(s.indexOf("target = targets[0]")).toBeLessThan(s.indexOf("assert b(1) == target"));
    expect(s.indexOf("target = targets[1]")).toBeLessThan(s.indexOf("assert b(2) == target"));
  });
  test("the container has no network, capped memory and a read-only disk", () => {
    const args = dockerArgs({ name: "n", workDir: "/tmp/w", h5File: "/q/test_data.h5", image: "img" });
    expect(args.join(" ")).toContain("--network none");
    expect(args.join(" ")).toContain("--memory 4g");
    expect(args).toContain("--read-only");
    expect(args.join(" ")).toContain("/tmp/w:/work:ro");
    expect(args.join(" ")).toContain("/q/test_data.h5:/data/test_data.h5:ro");
    expect(args.slice(-3)).toEqual(["img", "python", "/work/step.py"]);
  });
  test("a problem is right only when every step passes; steps are counted one by one", async () => {
    const scripts: string[] = [];
    const sandbox: Sandbox = {
      h5Path: "/data/test_data.h5",
      async run(script) {
        scripts.push(script);
        return { passed: !script.includes("WRONG"), timedOut: false, output: "AssertionError" };
      },
    };
    const answers = ["```python\ndef a(x):\n    return 1\n```", "```python\ndef b(x):\n    return WRONG\n```"];
    const f = (async () => reply(answers.shift()!)) as unknown as typeof fetch;
    const questions = sciCodeQuestions([row], { limit: null, files, sandbox, withBackground: false, timeoutMs: 1000 });
    const [m] = await runQuality({ lanes: [{ laneId: "lane-0", lane }], questions, maxTokens: 50, streams: 1, timeoutMs: 1000, fetchImpl: f });
    expect(m!.score.promptStrict).toBe(0);
    expect(m!.score.ruleStrict).toBe(0.5);
    expect(m!.outcomes[0]!.detail).toBe("1/2 steps passed: 5.1 pass; 5.2 fail (AssertionError)");
    expect(scripts[1]).toContain("def a(x):\n    return 1");
  });
  test("a step with no reply fails without running, and the later steps are still asked", async () => {
    const sandbox: Sandbox = { h5Path: "/d", run: async () => ({ passed: true, timedOut: false, output: "" }) };
    let n = 0;
    const f = (async () => (n++ === 0 ? new Response("down", { status: 500 }) : reply("```python\ndef b(x): return 1\n```"))) as unknown as typeof fetch;
    const questions = sciCodeQuestions([row], { limit: null, files, sandbox, withBackground: false, timeoutMs: 1000 });
    const [m] = await runQuality({ lanes: [{ laneId: "lane-0", lane }], questions, maxTokens: 50, streams: 1, timeoutMs: 1000, fetchImpl: f });
    expect(m!.errors).toBe(1);
    expect(m!.score.ruleStrict).toBe(0.5);
    expect(m!.outcomes[0]!.detail).toContain("5.1 no reply; 5.2 pass");
  });
  test("a given step is not asked and not counted, and its code is passed on", async () => {
    const r13 = { ...row, problem_id: "13", sub_steps: row.sub_steps.map((s) => ({ ...s })) };
    const prompts: string[] = [];
    const sandbox: Sandbox = { h5Path: "/d", run: async () => ({ passed: true, timedOut: false, output: "" }) };
    // Problem 13's given step is its 6th; with two steps it is never reached, so use a stand-in index.
    const given = { ...files, given: { "13": "def given(): pass" } };
    const f = (async (_u: string, init: { body: string }) => {
      prompts.push(JSON.parse(init.body).messages[0].content);
      return reply("```python\ndef x(): pass\n```");
    }) as unknown as typeof fetch;
    const six = { ...r13, sub_steps: Array.from({ length: 6 }, (_, i) => ({ ...row.sub_steps[0]!, step_number: `13.${i + 1}` })) };
    const [m] = await runQuality({ lanes: [{ laneId: "lane-0", lane }], questions: sciCodeQuestions([six], { limit: null, files: given, sandbox, withBackground: false, timeoutMs: 1000 }), maxTokens: 50, streams: 1, timeoutMs: 1000, fetchImpl: f });
    expect(prompts.length).toBe(5);
    expect(m!.outcomes[0]!.rules.length).toBe(5);
    expect(m!.score.promptStrict).toBe(1);
  });
  test("checking a download needs no sandbox; running it does", () => {
    const text = JSON.stringify({ ...row, sub_steps: row.sub_steps }) + "\n";
    expect(questionsFromText("scicode", text, { limit: null, anyCount: true }).ok).toBe(true);
    expect(sciCodeRow({ problem_id: "1", required_dependencies: "", sub_steps: [{ step_number: "1.1" }] })).toBeNull();
    // A supplied step, as published: no return line, no test cases.
    const given = sciCodeRow({ problem_id: "13", required_dependencies: "", sub_steps: [{ step_number: "13.6", step_description_prompt: "d", step_background: "", function_header: "class Maxwell:", return_line: null, test_cases: [] }] });
    expect(given!.sub_steps[0]!.return_line).toBe("");
  });
});

describe("Terminal-Bench through Harbor", () => {
  const trialJson = (task: string, reward: number | null, error = false) => ({
    task_name: task, trial_name: `${task}__abc`,
    verifier_result: reward === null ? null : { rewards: { reward } },
    exception_info: error ? { exception_type: "AgentTimeoutError", exception_message: "too slow" } : null,
    agent_result: { n_input_tokens: 100, n_output_tokens: 50 },
    agent_execution: { started_at: "2026-12-13T10:00:00Z", finished_at: "2026-12-13T10:02:00Z" },
  });
  test("arguments and the Harbor command", () => {
    const p = parseTbenchArgs(["--machines", "A", "--n-tasks", "5", "--attempts", "3", "--timeout-multiplier", "4"]);
    expect(p.ok).toBe(true);
    const args = (p as { ok: true; args: import("../../src/quality/tbench.ts").TbenchArgs }).args;
    const cmd = harborCommand({ baseUrl: "http://10.0.0.5:8000/", model: "qwen" }, args, { jobsDir: "/r/tbench", jobName: "j1" });
    expect(cmd.join(" ")).toBe(
      "harbor run --dataset terminal-bench@2.0 --agent mini-swe-agent --model openai/qwen --base-url http://10.0.0.5:8000/v1 --n-concurrent 1 --n-samples 3 --agent-timeout-multiplier 4 --jobs-dir /r/tbench --job-name j1 --n-tasks 5",
    );
    expect(parseTbenchArgs(["import"]).ok).toBe(false);
    expect(parseTbenchArgs(["import", "--job", "A=jobs/x"]).ok).toBe(true);
    expect(parseTbenchArgs(["--dataset", "bad name"]).ok).toBe(false);
    expect(parseQualityArgs(["--suite", "terminal-bench"]).ok).toBe(false);
    expect(QUALITY_SUITE_IDS).not.toContain("terminal-bench");
  });
  test("trials: full reward passes, an error with no reward is a failed NO REPLY", () => {
    expect(readTrial({ id: "job-level" })).toBeNull();
    expect(readTrial(trialJson("t1", 1))).toMatchObject({ task: "t1", reward: 1, error: null, agentSec: 120, outputTokens: 50 });
    const m = trialsToQuality("lane-0", [readTrial(trialJson("t1", 1))!, readTrial(trialJson("t2", 0))!, readTrial(trialJson("t3", null, true))!]);
    expect(m.score.promptStrict).toBeCloseTo(1 / 3);
    expect(m.errors).toBe(1);
    expect(m.outcomes[2]!.error).toContain("AgentTimeoutError");
  });
  test("a job folder is read trial by trial, and saved as an ordinary results file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "slb-tb-"));
    try {
      await writeFile(join(dir, "result.json"), JSON.stringify({ id: "job" }));
      for (const [t, r] of [["b", 1], ["a", 0]] as const) {
        await mkdir(join(dir, `${t}__abc`));
        await writeFile(join(dir, `${t}__abc`, "result.json"), JSON.stringify(trialJson(t, r)));
      }
      await mkdir(join(dir, "unfinished__x"));
      const trials = await readJob(dir);
      expect(trials.map((t) => t.task)).toEqual(["a", "b"]);
      const args = (parseTbenchArgs([]) as { ok: true; args: import("../../src/quality/tbench.ts").TbenchArgs }).args;
      const file = tbenchFile({ config: { lanes: [lane] } as unknown as RaceConfig, laneIds: ["lane-0"], trials: [trials], args, jobs: ["results/tbench/j"], now: new Date(0) });
      expect(file.benchmark.id).toBe("terminal-bench");
      expect(file.benchmark.questions).toBe(2);
      expect(file.machines[0]!.result.score.promptStrict).toBe(0.5);
      expect(file.options).toMatchObject({ harness: "Harbor", dataset: "terminal-bench@2.0", agent: "mini-swe-agent", "medianAgentSec:lane-0": 120 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
