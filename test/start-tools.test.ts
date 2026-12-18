import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PROJECT_ROOT } from "../src/config.ts";
import { readDetails } from "../src/details.ts";
import { Jobs, listSets, openCommand, setPath, sshHelp } from "../src/jobs.ts";
import type { Spawn } from "../src/jobs.ts";
import { keepAwakeCommand } from "../src/methodology.ts";

const dir = mkdtempSync(join(tmpdir(), "slb-start-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const lanes = [{ label: "Mac Studio", baseUrl: "http://192.168.10.220:8001", model: "m" }];

/** A child that prints the given chunks, then ends with the code, or waits to be stopped. */
function fake(chunks: string[], code: number | null): { spawn: Spawn; argv: string[][]; killed: () => boolean } {
  const argv: string[][] = [];
  let killed = false;
  const spawn: Spawn = (a) => {
    argv.push(a);
    let end: (c: number) => void = () => {};
    const exited = new Promise<number>((r) => { end = r; if (code !== null) setTimeout(() => r(code), 5); });
    const enc = new TextEncoder();
    const out = new ReadableStream<Uint8Array>({ start(c) { for (const x of chunks) c.enqueue(enc.encode(x)); exited.then(() => c.close()); } });
    const err = new ReadableStream<Uint8Array>({ start(c) { exited.then(() => c.close()); } });
    return { stdout: out, stderr: err, exited, kill: () => { killed = true; end(143); } };
  };
  return { spawn, argv, killed: () => killed };
}

describe("jobs the page starts", () => {
  test("output is kept line by line, the last state of a redrawn line wins, and the exit is recorded", async () => {
    const f = fake(["one\ntw", "o\nprogress 10%\rprogress 90%\n", "last"], 0);
    const jobs = new Jobs(f.spawn);
    expect(jobs.start("check", "Checking", ["methodology", "check"])).toMatchObject({ ok: true });
    expect(f.argv[0]!.slice(1)).toEqual(["run", "methodology", "check"]);
    await Bun.sleep(30);
    expect(jobs.status()).toMatchObject({ running: false, exit: 0, lines: ["one", "two", "progress 90%", "last"] });
  });
  test("one at a time, and stop asks the job to end", async () => {
    const f = fake(["working\n"], null);
    const jobs = new Jobs(f.spawn);
    jobs.start("run", "Running M01", ["methodology", "run"]);
    expect(jobs.start("fetch", "Downloading", ["quality:fetch"])).toMatchObject({ ok: false, error: expect.stringContaining("Running M01") });
    expect(jobs.stop()).toBe(true);
    await Bun.sleep(20);
    expect(f.killed()).toBe(true);
    expect(jobs.status()).toMatchObject({ running: false, stopped: true, exit: 143 });
    expect(jobs.stop()).toBe(false);
  });
});

describe("machine sets", () => {
  test("race.config.json and race.config.<name>.json, never an example or a run's private copy", () => {
    const d = join(dir, "sets");
    mkdirSync(d);
    const config = JSON.stringify({ lanes });
    for (const f of ["race.config.json", "race.config.dsv41.json", "race.config.example.json", "race.config.methodology-42.json"]) writeFileSync(join(d, f), config);
    writeFileSync(join(d, "race.config.broken.json"), "{");
    expect(listSets(d)).toEqual([{ file: "race.config.dsv41.json", name: "dsv41", machines: ["Mac Studio"] }, { file: "race.config.json", name: "main", machines: ["Mac Studio"] }]);
    expect(setPath("race.config.dsv41.json", d)).toBe(resolve(d, "race.config.dsv41.json"));
    for (const bad of ["../race.config.json", "race.config.example.json", "race.config.missing.json", "package.json", 5]) expect(setPath(bad, d)).toBeNull();
  });
});

describe("ssh, once per machine", () => {
  const home = join(dir, "home");
  test("macOS and Linux get ssh-copy-id; Windows sends the key with ssh, which it has", () => {
    mkdirSync(join(home, ".ssh"), { recursive: true });
    writeFileSync(join(home, ".ssh", "id_ed25519.pub"), "key");
    expect(sshHelp(lanes[0]!, { platform: "darwin", home })).toEqual({ target: "192.168.10.220", lines: ["ssh-copy-id -i ~/.ssh/id_ed25519.pub 192.168.10.220"], shell: "Terminal" });
    const win = sshHelp({ ...lanes[0]!, ssh: { user: "ikyo", sshPort: 2222 } }, { platform: "win32", home });
    expect(win.shell).toBe("PowerShell");
    expect(win.lines).toEqual([expect.stringMatching(/^type "\$env:USERPROFILE\\\.ssh\\id_ed25519\.pub" \| ssh -p 2222 ikyo@192\.168\.10\.220 "mkdir -p ~\/\.ssh/)]);
  });
  test("with no key yet, making one comes first", () => {
    const none = join(dir, "nokey");
    expect(sshHelp(lanes[0]!, { platform: "linux", home: none }).lines).toEqual(['ssh-keygen -t ed25519 -f ~/.ssh/id_ed25519 -N ""', "ssh-copy-id -i ~/.ssh/id_ed25519.pub 192.168.10.220"]);
    expect(sshHelp(lanes[0]!, { platform: "win32", home: none }).lines[0]).toStartWith("ssh-keygen");
  });
});

test("opening the browser and staying awake, on each system", () => {
  expect(openCommand("darwin", "http://localhost:9500")).toEqual(["open", "http://localhost:9500"]);
  expect(openCommand("win32", "http://localhost:9500")).toEqual(["cmd", "/c", "start", "", "http://localhost:9500"]);
  expect(openCommand("linux", "http://localhost:9500")).toEqual(["xdg-open", "http://localhost:9500"]);
  expect(keepAwakeCommand("darwin", 7)).toEqual(["caffeinate", "-i", "-w", "7"]);
  expect(keepAwakeCommand("win32", 7)!.at(-1)).toContain("Wait-Process -Id 7");
  expect(keepAwakeCommand("freebsd", 7)).toBeNull();
});

test("a server that only looks like vLLM is not called vLLM in its build when the config names its engine", () => {
  // An mlx-serve from before it named itself: max_model_len like vLLM, no owned_by, no /version.
  const listing = { data: [{ id: "DeepSeek-V4.1-Flash-1214", max_model_len: 262144 }] };
  const answers = { props: null, slots: null, models: listing };
  expect(readDetails({ label: "Mac", engine: "mlx-serve" }, "lane-0", answers)).toMatchObject({ engine: "mlx-serve", build: null });
  expect(readDetails({ label: "Mac", engine: "mlx-serve" }, "lane-0", { ...answers, version: { version: "0.4.1" } })).toMatchObject({ engine: "mlx-serve", build: "0.4.1" });
  // With nothing typed it is still read as vLLM, and a typed "vllm" in any case keeps the label.
  expect(readDetails({ label: "Box" }, "lane-0", answers)).toMatchObject({ engine: "vLLM", build: "vLLM" });
  expect(readDetails({ label: "Box", engine: "vllm" }, "lane-0", { ...answers, version: { version: "0.11.0" } })).toMatchObject({ engine: "vllm", build: "vLLM 0.11.0" });
});

test("mlx-serve is named, and what it says about its drafter goes into the setup", () => {
  const listing = { data: [{ id: "DeepSeek-V4.1-Flash-1214-MLX-256GB", owned_by: "mlx-serve", max_model_len: 262144, input_modalities: ["text", "image"], meta: { drafter_loaded: false, mtp_loaded: false, kv_quant: "off" } }] };
  const d = readDetails({ label: "Mac", baseUrl: "http://x", model: "m" }, "lane-0", { props: null, slots: null, models: listing });
  expect(d).toMatchObject({ engine: "mlx-serve", modelFile: "DeepSeek-V4.1-Flash-1214-MLX-256GB", build: "mlx-serve; drafter off, MTP off, KV cache off", contextPerSlot: 262144, vision: true });
});

describe("bun start", () => {
  const serve = async (env: Record<string, string>) => {
    const port = 20000 + Math.floor(Math.random() * 20000);
    const config = join(dir, `race.config.t${port}.json`);
    writeFileSync(config, JSON.stringify({ port, lanes }));
    const { RACE_PASSWORD: _p, LSB_LOCAL: _l, ...rest } = process.env;
    const p = Bun.spawn([process.execPath, "run", env.ENTRY ?? "src/start.ts", "--no-open"], { cwd: PROJECT_ROOT, env: { ...rest, ...env, RACE_CONFIG: config, LLM_SUPER_BENCH_NO_UPDATE_CHECK: "1" } as Record<string, string>, stdout: "pipe", stderr: "pipe" });
    for (let i = 0; i < 100; i++) {
      if (await fetch(`http://127.0.0.1:${port}/api/config`).then(() => true, () => false)) break;
      await Bun.sleep(100);
    }
    return { port, stop: () => p.kill() };
  };
  test("with no password it answers this computer only, by its own name, and the page may change things", async () => {
    const s = await serve({});
    try {
      const get = (host: string) => fetch(`http://127.0.0.1:${s.port}/api/config`, { headers: { host } });
      expect((await (await get(`localhost:${s.port}`)).json()).editable).toBe(true);
      expect((await get(`127.0.0.1:${s.port}`)).status).toBe(200);
      // A page elsewhere whose name was pointed at this computer is not let in.
      expect((await get(`evil.example:${s.port}`)).status).toBe(403);
      const tools = await (await get(`localhost:${s.port}`)).json() as never;
      void tools;
      const t = await (await fetch(`http://127.0.0.1:${s.port}/api/tools`, { headers: { host: `localhost:${s.port}` } })).json();
      expect(t).toMatchObject({ canChange: true, machines: ["Mac Studio"], job: null });
      expect(t.steps.map((x: { id: string }) => x.id)).toContain("M18");
      const start = await fetch(`http://127.0.0.1:${s.port}/api/tools/start`, { method: "POST", headers: { host: `localhost:${s.port}`, "content-type": "application/json" }, body: JSON.stringify({ action: "check", machine: "Nobody", steps: ["M01"] }) });
      expect(start.status).toBe(400);
      // Sharing: a name that is not a run in results/ makes no file, and only a submission can be downloaded.
      const post = (body: unknown) => fetch(`http://127.0.0.1:${s.port}/api/tools/submit`, { method: "POST", headers: { host: `localhost:${s.port}`, "content-type": "application/json" }, body: JSON.stringify(body) });
      expect(await (await post({ record: "../race.config.json", hardware: "Some machine" })).json()).toMatchObject({ ok: false, name: null, url: null });
      expect((await post({ record: "methodology-x.json", hardware: "a" })).status).toBe(400);
      for (const name of ["..%2Frace.config.json", "methodology-x.json", "submission-none.json"]) expect((await fetch(`http://127.0.0.1:${s.port}/api/tools/submission/${name}`, { headers: { host: `localhost:${s.port}` } })).status).toBe(404);
    } finally {
      s.stop();
    }
  }, 20_000);
  test("bun run race with no password still cannot change anything or start a job", async () => {
    const s = await serve({ ENTRY: "src/server.ts" });
    try {
      expect((await (await fetch(`http://127.0.0.1:${s.port}/api/config`)).json()).editable).toBe(false);
      const r = await fetch(`http://127.0.0.1:${s.port}/api/tools/start`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "update" }) });
      expect(r.status).toBe(403);
      const share = await fetch(`http://127.0.0.1:${s.port}/api/tools/submit`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ record: "methodology-x.json", hardware: "Some machine" }) });
      expect(share.status).toBe(403);
    } finally {
      s.stop();
    }
  }, 20_000);
});
