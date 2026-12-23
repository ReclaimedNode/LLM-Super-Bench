/** A server on DGX Sparks: a GPU without memory of its own, and one model across two computers. */

import { describe, expect, test } from "bun:test";
import { memoryText } from "../public/charts.js";
import { validateConfig } from "../src/config.ts";
import { readDetails } from "../src/details.ts";
import { mergeLanes, parseEditedLanes } from "../src/editor.ts";
import { sshHelp } from "../src/jobs.ts";
import { MemoryWatch, heatOf, memoryScript, mergePeaks, otherTargetsFor, parseMemoryBlock, peakOf, peakText } from "../src/memory.ts";
import type { MemoryHandlers, MemoryReading } from "../src/memory.ts";

const spark = (usedKb: number, gpu: string) => ["MemTotal: 127600000 kB", `MemAvailable: ${127600000 - usedKb} kB`, "SwapTotal: 0 kB", "SwapFree: 0 kB", gpu];
const GPU = "GPU: [N/A], [N/A], 61.25, 57, 2200, 0x0000000000000000";
const reading = (usedKb: number, gpu = GPU): MemoryReading => parseMemoryBlock("Linux", spark(usedKb, gpu))!;

describe("a GPU that shares the computer's memory", () => {
  test("keeps its power and heat, and its memory is blank and not zero", () => {
    const r = reading(118_000_000);
    expect(r.gpus).toEqual([{ usedBytes: null, totalBytes: null, watts: 61.25, tempC: 57, clockMhz: 2200, hot: false }]);
    expect(heatOf(r)).toEqual({ watts: 61.25, tempC: 57, clockMhz: 2200, hot: false });
    expect(peakOf([r])).toMatchObject({ gpuPeakGb: null, gpuTotalGb: null, gpuWattsAvg: 61, gpuTempPeakC: 57, slowedSamples: 0 });
  });
  test("a line with nothing in it is not a reading", () => {
    expect(reading(1, "GPU: [N/A], [N/A], [N/A], [N/A], [N/A]").gpus).toEqual([]);
  });
  test.skipIf(process.platform === "win32")("the loop's own filter lets its line through, and still drops an error message", () => {
    const filter = /grep -E '([^']+)' \| sed/.exec(memoryScript(1, 5))![1]!;
    const lines = "[N/A], [N/A], 9.34, 50, 210, 0x0\n 7421, 8192, 100\nNVIDIA-SMI has failed\nField \"x\" is not a valid field to query.\n";
    const out = Bun.spawnSync(["grep", "-E", filter], { stdin: Buffer.from(lines) }).stdout.toString();
    expect(out).toBe("[N/A], [N/A], 9.34, 50, 210, 0x0\n 7421, 8192, 100\n");
  });
});

describe("one server across two computers", () => {
  const begin = "LSB-MEM-BEGIN";
  const end = "LSB-MEM-END";
  const setup = (failSecond = false) => {
    let now = 0;
    const h: MemoryHandlers[] = [];
    let stopped = 0;
    const watch = new MemoryWatch([{ laneId: "lane-0", label: "Sparks", computers: 2 }], (_l, handlers, computer) => {
      h[computer] = handlers;
      if (failSecond && computer === 1) handlers.onEnd("no key");
      return () => { stopped++; };
    }, () => now);
    const say = (computer: number, usedKb: number, gpu = GPU) => [`${begin} Linux`, ...spark(usedKb, gpu), end].forEach((l) => h[computer]!.onLine(l));
    return { watch, say, at: (t: number) => { now = t; }, stopped: () => stopped };
  };
  test("adds up memory and power, keeps each one's peak, and says so", () => {
    const { watch, say, at, stopped } = setup();
    say(0, 100_000_000);
    expect(watch.peaksSince(0)["lane-0"]).toBeNull();
    at(100); say(1, 90_000_000, "GPU: [N/A], [N/A], 40, 61, 2100, 0x20");
    at(1000); say(0, 110_000_000);
    const p = watch.peaksSince(0)["lane-0"]!;
    expect(p).toMatchObject({ samples: 1, gpuWattsAvg: 101, gpuTempPeakC: 61, slowedSamples: 1 });
    expect(p.hostPeaksGb).toEqual([104.9, 85.83]);
    expect(p.hostPeakGb).toBeCloseTo(190.73, 1);
    expect(peakText(p)).toContain("over 2 computers (104.9 + 85.8)");
    expect(memoryText({ ...p })).toContain("over 2 computers (104.9 + 85.8)");
    expect(mergePeaks([p, { ...p, hostPeaksGb: [100, 99] }])!.hostPeaksGb).toEqual([104.9, 99]);
    watch.stop();
    expect(stopped()).toBe(2);
  });
  test("is blank when the other one stopped answering, never half a total", () => {
    const { watch, say, at } = setup();
    say(1, 90_000_000);
    at(9000); say(0, 100_000_000);
    expect(watch.peaksSince(0)["lane-0"]).toBeNull();
  });
  test("names which computer could not be read, without an address", () => {
    const { watch, say } = setup(true);
    say(0, 100_000_000);
    const [s] = watch.status();
    expect(s!.ok).toBe(false);
    expect(s!.message).toContain("computer 2 of 2: no key");
  });
  test("comes from the config, and the page keeps it", () => {
    const base = (lane: object) => ({ port: 1, maxTokens: 512, temperature: 0, charsPerToken: 4, promptFile: "x", requestTimeoutMs: 1000, lanes: [{ label: "A", baseUrl: "http://a:1", model: "m", ...lane }] }) as never;
    const lane = validateConfig(base({ ssh: { user: "me", sshPort: 22 }, alsoWatch: [{ host: "b" }, { host: "c", user: "you" }], quant: " EXL3 2.92 bpw " })).lanes[0]!;
    expect(lane.quant).toBe("EXL3 2.92 bpw");
    expect(otherTargetsFor(lane)).toEqual([{ kind: "ssh", target: { host: "b", user: "me", sshPort: 22, binDir: "~", port: 0 } }, { kind: "ssh", target: { host: "c", user: "you", sshPort: 22, binDir: "~", port: 0 } }]);
    expect(sshHelp(lane, { platform: "darwin", home: "/none" }).lines.filter((l) => l.startsWith("ssh-copy-id")).map((l) => l.split(" ").at(-1))).toEqual(["me@a", "me@b", "you@c"]);
    expect(() => validateConfig(base({ alsoWatch: [{}] }))).toThrow("alsoWatch");
    const [kept] = mergeLanes([lane], [{ label: "A", baseUrl: "http://a:1" }], ["m"]);
    expect(kept).toMatchObject({ alsoWatch: lane.alsoWatch, quant: "EXL3 2.92 bpw" });
    expect(mergeLanes([lane], [{ label: "A", baseUrl: "http://a:1" }], ["other"])[0]!.quant).toBeUndefined();
    const typed = parseEditedLanes({ lanes: [{ label: "A", baseUrl: "http://a:1", quant: "" }] });
    expect(typed.ok && mergeLanes([lane], typed.lanes, ["m"])[0]!.quant).toBeFalsy();
  });
});

describe("what TensorFold says about itself", () => {
  const models = { data: [{ id: "DeepSeek", owned_by: "tensorfold" }] };
  const none = { props: null, slots: null, models };
  test("its build is its own version, though it answers Ollama's address", () => {
    const d = readDetails({ label: "S", quant: "EXL3 2.92 bpw" }, "a", { ...none, extra: { ollamaVersion: { version: "1.4.2" }, health: { version: "1.4.2", max_batch_size: 4 } } });
    expect(d).toMatchObject({ engine: "TensorFold", build: "TensorFold 1.4.2", quant: "EXL3 2.92 bpw" });
  });
  test("a typed engine is not given Ollama's build, and Ollama keeps its own", () => {
    const other = { props: null, slots: null, models: { data: [{ id: "m" }] }, extra: { ollamaVersion: { version: "0.9" } } };
    expect(readDetails({ label: "S", engine: "Infernix" }, "a", other)).toMatchObject({ engine: "Infernix", build: null });
    expect(readDetails({ label: "S" }, "a", other)).toMatchObject({ engine: "Ollama", build: "Ollama 0.9" });
  });
});
