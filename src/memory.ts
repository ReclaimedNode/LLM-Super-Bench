/**
 * Memory, sampled on each machine while a sweep runs.
 *
 * A sweep can say that eight streams were slower than four, or that two of
 * sixteen failed. It cannot say why. This file adds the reading that usually
 * answers it: how much host memory and GPU memory the machine was using while
 * each race ran, against how much it has.
 *
 * One small shell loop runs on each machine for as long as the sweep does, over
 * ssh (or directly, for a machine that is this one). Once a second it prints
 * what the operating system itself reports: /proc/meminfo and nvidia-smi on
 * Linux, vm_stat and sysctl on macOS. Nothing is installed and nothing is
 * guessed from a model's size. The parsing happens here, not there, so the
 * remote side is a handful of commands with no quoting to get wrong.
 *
 * Like the live strip on the tests page, this is a second stream beside the
 * race. It never delays a request, and a machine whose sampler will not start
 * (asleep, no key, not Linux or macOS) costs the sweep nothing: its memory
 * columns are blank and a line says why.
 *
 * What the numbers are:
 *   host used   Linux: MemTotal - MemAvailable. macOS: (active + wired +
 *               compressor pages) x page size, the usual reading of "memory used".
 *   GPU used    the sum of nvidia-smi's memory.used over every card. Blank on a
 *               machine without nvidia-smi; on Apple silicon GPU memory is host memory.
 *   swap used   SwapTotal - SwapFree, or vm.swapusage's "used".
 * Each is the PEAK over the samples taken while one race ran.
 *
 * The same samples carry what the GPU drew and how hot it was, where the machine says: nvidia-smi on Linux, and
 * macmon on a Mac that has it (macOS's own powermetrics needs a password; macmon does not). Neither is installed
 * for you, and a card or a Mac that does not say is left blank.
 */

import { sshArgs } from "./bench/ssh.ts";
import type { SshTarget } from "./bench/types.ts";
import type { LaneConfig } from "./types.ts";

/** Seconds between samples. */
export const MEMORY_INTERVAL_SEC = 1;
/** The remote loop ends itself after this long even if nobody stops it. */
export const MEMORY_MAX_SEC = 12 * 60 * 60;
/** A machine that is asleep should say so in seconds. */
export const MEMORY_CONNECT_TIMEOUT_SEC = 10;

const BEGIN = "LSB-MEM-BEGIN";
const END = "LSB-MEM-END";
const BYTES_PER_GB = 1024 ** 3;

/**
 * The loop each machine runs, fed to `sh -s` on its standard input so nothing
 * in it passes through a remote shell's quoting. It only reads: no file is
 * written and nothing is installed. When the connection closes, the next echo
 * fails and the loop ends.
 */
export function memoryScript(intervalSec: number = MEMORY_INTERVAL_SEC, maxSec: number = MEMORY_MAX_SEC): string {
  const every = Math.max(1, Math.trunc(intervalSec));
  const limit = Math.max(1, Math.trunc(maxSec));
  return [
    "os=$(uname -s)",
    `end=$(( $(date +%s) + ${limit} ))`,
    'while [ "$(date +%s)" -lt "$end" ]; do',
    `  echo "${BEGIN} $os" || exit 0`,
    '  if [ "$os" = Linux ]; then',
    "    grep -E '^(MemTotal|MemAvailable|SwapTotal|SwapFree):' /proc/meminfo",
    "    if command -v nvidia-smi >/dev/null 2>&1; then",
    "      ask() { nvidia-smi --query-gpu=$1 --format=csv,noheader,nounits 2>/dev/null; }",
    "      base=memory.used,memory.total,power.draw,temperature.gpu,clocks.sm",
    // The last field was renamed in newer drivers. nvidia-smi refuses the whole question over one unknown field, so try both, then do without.
    // A GPU that shares the computer's memory (GB10 in a DGX Spark) answers [N/A] for its own, so a line may start with that and still carry power and heat.
    "      { ask $base,clocks_throttle_reasons.active || ask $base,clocks_event_reasons.active || ask $base || ask memory.used,memory.total; } | grep -E '^ *([0-9]|\\[N/A\\]|\\[Not Supported\\])' | sed 's/^/GPU: /'",
    "    fi",
    '  elif [ "$os" = Darwin ]; then',
    '    echo "MemSize: $(sysctl -n hw.memsize)"',
    "    vm_stat",
    '    echo "Swap: $(sysctl -n vm.swapusage)"',
    // Looked for by full path: a command run over ssh has too short a PATH to find it.
    '    for m in "$HOME/.local/bin/macmon" /opt/homebrew/bin/macmon /usr/local/bin/macmon; do',
    '      if [ -x "$m" ]; then echo "MACMON: $("$m" pipe -s 1 -i 200 2>/dev/null | head -n 1)"; break; fi',
    "    done",
    "  fi",
    `  echo "${END}" || exit 0`,
    `  sleep ${every}`,
    "done",
    "",
  ].join("\n");
}

// ------------------------------------------------------------------ parsing

/** One sample: what a machine said about its memory at one moment, in bytes. */
export interface MemoryReading {
  os: "linux" | "darwin";
  hostTotalBytes: number;
  hostUsedBytes: number;
  /** Null when the machine did not say. */
  swapUsedBytes: number | null;
  /** One entry per card nvidia-smi listed, on every computer read together. Empty when there is no nvidia-smi. */
  gpus: GpuReading[];
  /** Each computer's own memory, when one server runs across several and they were read together. */
  hosts?: { usedBytes: number; totalBytes: number }[];
  /** What a Mac's GPU drew and how hot it was, from macmon. Absent without it. */
  macGpu?: { watts: number | null; tempC: number | null; clockMhz: number | null };
}

export interface GpuReading {
  /** Null where the card has no memory of its own to report: it uses the computer's (a DGX Spark's GB10). */
  usedBytes: number | null;
  totalBytes: number | null;
  /** Absent where the card does not say. */
  watts?: number;
  tempC?: number;
  clockMhz?: number;
  /** The driver says it is holding the clock down because of heat. */
  hot?: boolean;
}

/** nvidia-smi's reasons for a low clock: hardware slowdown, software thermal, hardware thermal. A power cap (0x4) is ordinary under load and is not one. */
const HEAT_REASONS = 0x8 | 0x20 | 0x40;

function parseGpuLine(line: string): GpuReading | null {
  const m = /^GPU:\s*(.+)$/.exec(line);
  if (!m) return null;
  const f = m[1]!.split(",").map((x) => x.trim());
  const num = (x: string | undefined) => (x !== undefined && /^\d+(\.\d+)?$/.test(x) ? Number(x) : undefined);
  const watts = num(f[2]);
  const tempC = num(f[3]);
  const clockMhz = num(f[4]);
  const reasons = /^0x[0-9a-f]+$/i.test(f[5] ?? "") ? BigInt(f[5]!) : null;
  const hasMemory = /^\d+$/.test(f[0] ?? "") && /^\d+$/.test(f[1] ?? "");
  // A line that says nothing this reads is not a card's reading.
  if (!hasMemory && watts === undefined && tempC === undefined && clockMhz === undefined) return null;
  return {
    usedBytes: hasMemory ? Number(f[0]) * MIB : null,
    totalBytes: hasMemory ? Number(f[1]) * MIB : null,
    ...(watts !== undefined ? { watts } : {}),
    ...(tempC !== undefined ? { tempC } : {}),
    ...(clockMhz !== undefined ? { clockMhz } : {}),
    ...(reasons !== null ? { hot: (reasons & BigInt(HEAT_REASONS)) !== 0n } : {}),
  };
}

function parseMacmon(line: string): MemoryReading["macGpu"] | null {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(line.replace(/^MACMON:\s*/, "")) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
  const temp = (raw.temp ?? {}) as Record<string, unknown>;
  const usage = Array.isArray(raw.gpu_usage) ? raw.gpu_usage : [];
  const out = { watts: num(raw.gpu_power), tempC: num(temp.gpu_temp_avg), clockMhz: num(usage[0]) };
  return out.watts === null && out.tempC === null ? null : out;
}

/** One sample's power and heat: every card's watts together, the hottest card, the slowest clock. Null fields where nothing said. */
export interface Heat {
  watts: number | null;
  tempC: number | null;
  clockMhz: number | null;
  hot: boolean;
}

export function heatOf(r: MemoryReading): Heat | null {
  if (r.macGpu) return { ...r.macGpu, hot: false };
  if (r.gpus.length === 0) return null;
  const all = (pick: (g: GpuReading) => number | undefined) => r.gpus.map(pick).filter((v): v is number => v !== undefined);
  const watts = all((g) => g.watts);
  const temps = all((g) => g.tempC);
  const clocks = all((g) => g.clockMhz);
  if (watts.length + temps.length + clocks.length === 0) return null;
  return {
    // A total over some of the cards is not the total.
    watts: watts.length === r.gpus.length ? watts.reduce((a, b) => a + b, 0) : null,
    tempC: temps.length > 0 ? Math.max(...temps) : null,
    clockMhz: clocks.length > 0 ? Math.min(...clocks) : null,
    hot: r.gpus.some((g) => g.hot),
  };
}

const KB = 1024;
const MIB = 1024 * 1024;

function wholeNumber(text: string | undefined): number | null {
  if (text === undefined) return null;
  const n = Number(text.replace(/[.,]$/, ""));
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function parseLinux(lines: string[]): MemoryReading | null {
  const kb: Record<string, number> = {};
  const gpus: MemoryReading["gpus"] = [];
  for (const line of lines) {
    const mem = /^(MemTotal|MemAvailable|SwapTotal|SwapFree):\s+(\d+)\s*kB/.exec(line);
    if (mem) {
      kb[mem[1]!] = Number(mem[2]);
      continue;
    }
    const gpu = parseGpuLine(line);
    if (gpu) gpus.push(gpu);
  }
  const total = kb.MemTotal;
  const available = kb.MemAvailable;
  if (total === undefined || available === undefined || total <= 0 || available > total) return null;
  const swap =
    kb.SwapTotal !== undefined && kb.SwapFree !== undefined && kb.SwapFree <= kb.SwapTotal
      ? (kb.SwapTotal - kb.SwapFree) * KB
      : null;
  return { os: "linux", hostTotalBytes: total * KB, hostUsedBytes: (total - available) * KB, swapUsedBytes: swap, gpus };
}

/** "1024.00M", "2.50G", "0.00K" as bytes. */
function sizeWithSuffix(text: string): number | null {
  const m = /^([\d.]+)([KMGT])$/.exec(text);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  return n * 1024 ** (["K", "M", "G", "T"].indexOf(m[2]!) + 1);
}

function parseDarwin(lines: string[]): MemoryReading | null {
  let total: number | null = null;
  let page: number | null = null;
  let active: number | null = null;
  let wired: number | null = null;
  let compressor: number | null = null;
  let swap: number | null = null;
  let macGpu: MemoryReading["macGpu"] | null = null;
  for (const line of lines) {
    let m: RegExpExecArray | null;
    if ((m = /^MemSize:\s*(\d+)/.exec(line))) total = Number(m[1]);
    else if ((m = /page size of (\d+) bytes/.exec(line))) page = Number(m[1]);
    else if ((m = /^Pages active:\s+(\d+)\.?/.exec(line))) active = wholeNumber(m[1]);
    else if ((m = /^Pages wired down:\s+(\d+)\.?/.exec(line))) wired = wholeNumber(m[1]);
    else if ((m = /^Pages occupied by compressor:\s+(\d+)\.?/.exec(line))) compressor = wholeNumber(m[1]);
    else if ((m = /^Swap:.*\bused = (\S+)/.exec(line))) swap = sizeWithSuffix(m[1]!);
    else if (line.startsWith("MACMON:")) macGpu = parseMacmon(line);
  }
  if (total === null || total <= 0 || page === null || active === null || wired === null || compressor === null) return null;
  const used = (active + wired + compressor) * page;
  if (used > total * 1.05) return null;
  return { os: "darwin", hostTotalBytes: total, hostUsedBytes: Math.min(used, total), swapUsedBytes: swap, gpus: [], ...(macGpu ? { macGpu } : {}) };
}

/**
 * One block of the loop's output (the lines between its BEGIN and END markers)
 * as a reading, or null when it is not one: a half-written block, an operating
 * system this does not read, a format that changed. The caller skips it and
 * waits for the next.
 */
export function parseMemoryBlock(os: string, lines: string[]): MemoryReading | null {
  if (os === "Linux") return parseLinux(lines);
  if (os === "Darwin") return parseDarwin(lines);
  return null;
}

/** Feeds on the loop's output a line at a time and calls back once per complete block. */
export function memoryLineReader(onReading: (reading: MemoryReading) => void, onUnreadable: (os: string) => void = () => {}) {
  let os: string | null = null;
  let block: string[] = [];
  return (line: string): void => {
    if (line.startsWith(BEGIN)) {
      os = line.slice(BEGIN.length).trim();
      block = [];
      return;
    }
    if (os === null) return;
    if (line === END) {
      const reading = parseMemoryBlock(os, block);
      if (reading) onReading(reading);
      else onUnreadable(os);
      os = null;
      block = [];
      return;
    }
    // A block is a few dozen lines. Anything longer is not one.
    if (block.length < 400) block.push(line);
  };
}

/**
 * Readings of several computers that serve one model together, taken at about the same moment, as one: memory added
 * up, and every card in one list, so power is their total and heat is the hottest. A Mac's GPU becomes a card without
 * memory of its own; one that does not say what it draws stays in the list, so the total is blank and not too low.
 */
export function combineReadings(parts: MemoryReading[]): MemoryReading {
  if (parts.length === 1) return parts[0]!;
  const sum = (pick: (r: MemoryReading) => number) => parts.reduce((n, r) => n + pick(r), 0);
  const cardsOf = (r: MemoryReading): GpuReading[] => {
    if (r.os !== "darwin") return r.gpus;
    const g = r.macGpu;
    return [{
      usedBytes: null, totalBytes: null,
      ...(g?.watts != null ? { watts: g.watts } : {}), ...(g?.tempC != null ? { tempC: g.tempC } : {}), ...(g?.clockMhz != null ? { clockMhz: g.clockMhz } : {}),
    }];
  };
  return {
    os: parts[0]!.os,
    hostTotalBytes: sum((r) => r.hostTotalBytes),
    hostUsedBytes: sum((r) => r.hostUsedBytes),
    swapUsedBytes: parts.some((r) => r.swapUsedBytes === null) ? null : sum((r) => r.swapUsedBytes!),
    gpus: parts.flatMap(cardsOf),
    hosts: parts.map((r) => ({ usedBytes: r.hostUsedBytes, totalBytes: r.hostTotalBytes })),
  };
}

// ------------------------------------------------------------------ peaks

/** The most a machine used while one race (or one sweep cell) ran, in GB of 1024 x 1024 x 1024 bytes. */
export interface MemoryPeak {
  /** How many samples this is the peak of. One or two means a short race, not a thorough reading. */
  samples: number;
  hostPeakGb: number;
  hostTotalGb: number;
  /** Each computer's own peak, when one server runs across several. The two figures above are then all of them together. */
  hostPeaksGb?: number[];
  /** Every card together. Null on a machine with no nvidia-smi, or whose GPU uses the computer's own memory. */
  gpuPeakGb: number | null;
  gpuTotalGb: number | null;
  /** How many cards that is. */
  gpus: number;
  swapPeakGb: number | null;
  /** What the GPUs drew, every card together, averaged and at most. Absent where the machine does not say. Not the whole machine's draw. */
  gpuWattsAvg?: number;
  gpuWattsPeak?: number;
  /** The hottest any card got. */
  gpuTempPeakC?: number;
  /** Samples in which the driver said heat was holding a card's clock down. Absent where the driver does not say. */
  slowedSamples?: number;
  /** How many samples the power average is over. */
  wattsSamples?: number;
}

const gb = (bytes: number): number => Math.round((bytes / BYTES_PER_GB) * 100) / 100;

export function peakOf(readings: MemoryReading[]): MemoryPeak | null {
  if (readings.length === 0) return null;
  const withGpu = readings.filter((r) => r.gpus.length > 0 && r.gpus.every((g) => g.usedBytes !== null && g.totalBytes !== null));
  const computers = Math.max(...readings.map((r) => r.hosts?.length ?? 1));
  const swaps = readings.map((r) => r.swapUsedBytes).filter((v): v is number => v !== null);
  const gpuUsed = (r: MemoryReading) => r.gpus.reduce((sum, g) => sum + (g.usedBytes ?? 0), 0);
  const gpuTotal = (r: MemoryReading) => r.gpus.reduce((sum, g) => sum + (g.totalBytes ?? 0), 0);
  const heat = readings.map(heatOf).filter((h): h is Heat => h !== null);
  const watts = heat.map((h) => h.watts).filter((v): v is number => v !== null);
  const temps = heat.map((h) => h.tempC).filter((v): v is number => v !== null);
  const saysWhy = readings.some((r) => r.gpus.some((g) => g.hot !== undefined));
  return {
    samples: readings.length,
    hostPeakGb: gb(Math.max(...readings.map((r) => r.hostUsedBytes))),
    hostTotalGb: gb(Math.max(...readings.map((r) => r.hostTotalBytes))),
    ...(computers > 1 ? { hostPeaksGb: Array.from({ length: computers }, (_, i) => gb(Math.max(...readings.map((r) => r.hosts?.[i]?.usedBytes ?? 0)))) } : {}),
    gpuPeakGb: withGpu.length > 0 ? gb(Math.max(...withGpu.map(gpuUsed))) : null,
    gpuTotalGb: withGpu.length > 0 ? gb(Math.max(...withGpu.map(gpuTotal))) : null,
    gpus: withGpu.length > 0 ? Math.max(...withGpu.map((r) => r.gpus.length)) : 0,
    swapPeakGb: swaps.length > 0 ? gb(Math.max(...swaps)) : null,
    ...(watts.length > 0 ? { gpuWattsAvg: Math.round(watts.reduce((a, b) => a + b, 0) / watts.length), gpuWattsPeak: Math.round(Math.max(...watts)), wattsSamples: watts.length } : {}),
    ...(temps.length > 0 ? { gpuTempPeakC: Math.round(Math.max(...temps)) } : {}),
    ...(saysWhy ? { slowedSamples: heat.filter((h) => h.hot).length } : {}),
  };
}

/** Several races' peaks as one: the highest of each, over all their samples. */
export function mergePeaks(peaks: (MemoryPeak | null | undefined)[]): MemoryPeak | null {
  const real = peaks.filter((p): p is MemoryPeak => !!p);
  if (real.length === 0) return null;
  const powered = real.filter((p) => p.gpuWattsAvg !== undefined && p.wattsSamples);
  const wattsSamples = powered.reduce((sum, p) => sum + p.wattsSamples!, 0);
  const temps = real.map((p) => p.gpuTempPeakC).filter((v): v is number => v !== undefined);
  const slowed = real.map((p) => p.slowedSamples).filter((v): v is number => v !== undefined);
  const each = real.map((p) => p.hostPeaksGb).filter((v): v is number[] => v !== undefined);
  const maxOf = (pick: (p: MemoryPeak) => number | null): number | null => {
    const values = real.map(pick).filter((v): v is number => v !== null);
    return values.length > 0 ? Math.max(...values) : null;
  };
  return {
    samples: real.reduce((sum, p) => sum + p.samples, 0),
    hostPeakGb: maxOf((p) => p.hostPeakGb) as number,
    hostTotalGb: maxOf((p) => p.hostTotalGb) as number,
    ...(each.length > 0 ? { hostPeaksGb: each[0]!.map((_, i) => Math.max(...each.map((v) => v[i] ?? 0))) } : {}),
    gpuPeakGb: maxOf((p) => p.gpuPeakGb),
    gpuTotalGb: maxOf((p) => p.gpuTotalGb),
    gpus: Math.max(...real.map((p) => p.gpus)),
    swapPeakGb: maxOf((p) => p.swapPeakGb),
    ...(wattsSamples > 0
      ? { gpuWattsAvg: Math.round(powered.reduce((sum, p) => sum + p.gpuWattsAvg! * p.wattsSamples!, 0) / wattsSamples), gpuWattsPeak: Math.max(...powered.map((p) => p.gpuWattsPeak!)), wattsSamples }
      : {}),
    ...(temps.length > 0 ? { gpuTempPeakC: Math.max(...temps) } : {}),
    ...(slowed.length > 0 ? { slowedSamples: slowed.reduce((a, b) => a + b, 0) } : {}),
  };
}

/** "41.2 of 128.0 GB (32%)". */
function usedOf(used: number, total: number): string {
  const pct = total > 0 ? ` (${Math.round((used / total) * 100)}%)` : "";
  return `${used.toFixed(1)} of ${total.toFixed(1)} GB${pct}`;
}

/** One peak in words, for the log, the table and the sustained-streams sentence. */
export function peakText(p: MemoryPeak): string {
  const over = p.hostPeaksGb ? ` over ${p.hostPeaksGb.length} computers (${p.hostPeaksGb.map((v) => v.toFixed(1)).join(" + ")})` : "";
  const parts = [`host ${usedOf(p.hostPeakGb, p.hostTotalGb)}${over}`];
  if (p.gpuPeakGb !== null && p.gpuTotalGb !== null) {
    parts.push(`GPU ${usedOf(p.gpuPeakGb, p.gpuTotalGb)}${p.gpus > 1 ? ` over ${p.gpus} cards` : ""}`);
  }
  if (p.swapPeakGb !== null && p.swapPeakGb >= 0.1) parts.push(`swap ${p.swapPeakGb.toFixed(1)} GB`);
  if (p.gpuWattsAvg !== undefined) parts.push(`GPU power ${p.gpuWattsAvg} W on average, ${p.gpuWattsPeak} W at most`);
  if (p.gpuTempPeakC !== undefined) parts.push(`${p.gpuTempPeakC} C at the hottest`);
  if (p.slowedSamples) parts.push(`slowed by heat in ${p.slowedSamples} of ${p.samples} samples`);
  return parts.join(", ");
}

// ------------------------------------------------------------------ the watch

export interface MemoryLaneRef {
  laneId: string;
  label: string;
  /** How many computers serve this machine's model together. Absent means one. */
  computers?: number;
}

export interface MemoryHandlers {
  /** One line off that machine, exactly as it printed it. */
  onLine: (line: string) => void;
  /** The stream is over, and why. Never called for a stop we asked for. */
  onEnd: (reason: string) => void;
}

/** Starts the loop on one of a machine's computers (0 is the one in its address) and hands back the way to stop it. A seam, for tests. */
export type StartMemory = (lane: MemoryLaneRef, handlers: MemoryHandlers, computer: number) => () => void;

/** How far apart two computers' samples may arrive and still count as one moment. Further, and there is no reading: part of a total is not the total. */
const SAME_MOMENT_MS = 5000;

export interface MemoryStatus {
  laneId: string;
  label: string;
  /** True once the machine has sent a reading. */
  ok: boolean;
  /** Plain words. Never an address or a host name: this goes to the page. */
  message: string;
}

/**
 * Every picked machine's loop, and the samples they have sent.
 *
 * The sweep takes a mark before a race and asks for the peaks since that mark
 * after it. Samples are stamped as they ARRIVE, on this machine's clock, so two
 * machines whose own clocks disagree are still read over the same window.
 *
 * One server can run across several computers. Each has its own loop, and a
 * sample is kept once every one of them has been heard from.
 */
export class MemoryWatch {
  readonly #lanes: MemoryLaneRef[];
  readonly #now: () => number;
  readonly #stops = new Map<string, () => void>();
  readonly #samples = new Map<string, { at: number; reading: MemoryReading }[]>();
  readonly #ended = new Map<string, string>();
  readonly #unreadable = new Map<string, string>();
  #waiters: (() => void)[] = [];

  constructor(lanes: MemoryLaneRef[], start: StartMemory, now: () => number = () => performance.now()) {
    this.#lanes = lanes;
    this.#now = now;
    for (const lane of lanes) {
      this.#samples.set(lane.laneId, []);
      const computers = Math.max(1, lane.computers ?? 1);
      const latest: ({ at: number; reading: MemoryReading } | null)[] = Array.from({ length: computers }, () => null);
      const which = (computer: number, why: string) => (computers > 1 ? `computer ${computer + 1} of ${computers}: ${why}` : why);
      for (let computer = 0; computer < computers; computer++) {
        const id = `${lane.laneId}/${computer}`;
        let over = false;
        const ended = (reason: string) => {
          over = true;
          if (!this.#ended.has(lane.laneId)) this.#ended.set(lane.laneId, which(computer, reason));
        };
        const read = memoryLineReader(
          (reading) => {
            const at = this.#now();
            latest[computer] = { at, reading };
            // The first computer sets the pace, so the samples stay as far apart as they are for one.
            if (computer === 0 && latest.every((l) => l !== null && at - l.at <= SAME_MOMENT_MS)) {
              this.#samples.get(lane.laneId)!.push({ at, reading: combineReadings(latest.map((l) => l!.reading)) });
            }
            this.#wake();
          },
          (os) => {
            this.#unreadable.set(lane.laneId, os);
            this.#wake();
          },
        );
        let stop: () => void = () => {};
        try {
          stop = start(lane, {
            onLine: read,
            onEnd: (reason) => {
              ended(reason);
              this.#stops.delete(id);
              this.#wake();
            },
          }, computer);
        } catch (err) {
          ended(err instanceof Error ? err.message : String(err));
          continue;
        }
        if (!over) this.#stops.set(id, stop);
        else stop();
      }
    }
  }

  #wake(): void {
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const w of waiters) w();
  }

  #settled(laneId: string): boolean {
    return this.#samples.get(laneId)!.length > 0 || this.#ended.has(laneId) || this.#unreadable.has(laneId);
  }

  /** Waits until every machine has either sent a reading or given up, or until the time is up. */
  async ready(timeoutMs = 8000): Promise<MemoryStatus[]> {
    const deadline = Date.now() + timeoutMs;
    while (!this.#lanes.every((l) => this.#settled(l.laneId))) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.#waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return this.status();
  }

  status(): MemoryStatus[] {
    return this.#lanes.map(({ laneId, label }) => {
      const count = this.#samples.get(laneId)!.length;
      if (count > 0) {
        const p = peakOf([this.#samples.get(laneId)!.at(-1)!.reading])!;
        return { laneId, label, ok: true, message: `Memory sampling is on for ${label}: ${peakText(p)} in use now.` };
      }
      const ended = this.#ended.get(laneId);
      const os = this.#unreadable.get(laneId);
      const why = ended !== undefined
        ? ended
        : os !== undefined
          ? os === "Linux" || os === "Darwin"
            ? "its memory report was not in a form this tool reads"
            : `it runs ${os || "an operating system"} this tool does not read memory from (Linux and macOS only)`
          : "it has not answered yet";
      return { laneId, label, ok: false, message: `No memory reading from ${label}: ${why}. Its memory columns will be blank; the sweep is not affected.` };
    });
  }

  /** A mark to hand back to `peaksSince` once the race is over. */
  mark(): number {
    return this.#now();
  }

  /** Each machine's peak over the samples that arrived since the mark. Null where there were none. */
  peaksSince(mark: number): Record<string, MemoryPeak | null> {
    const out: Record<string, MemoryPeak | null> = {};
    for (const { laneId } of this.#lanes) {
      const window = this.#samples.get(laneId)!.filter((s) => s.at >= mark).map((s) => s.reading);
      out[laneId] = peakOf(window);
    }
    return out;
  }

  /** One machine's samples since the mark, with when each arrived (seconds after the mark). */
  readingsSince(laneId: string, mark: number): { atSec: number; reading: MemoryReading }[] {
    return (this.#samples.get(laneId) ?? []).filter((s) => s.at >= mark).map((s) => ({ atSec: (s.at - mark) / 1000, reading: s.reading }));
  }

  /** Stops every loop. Safe to call twice. */
  stop(): void {
    const stops = [...this.#stops.values()];
    this.#stops.clear();
    for (const stop of stops) {
      try {
        stop();
      } catch {
        /* a child that is already gone is the outcome we wanted anyway */
      }
    }
  }
}

// ------------------------------------------------------------------ the ssh

/** Where one machine's loop runs: over ssh, or on this machine. */
export type MemoryTarget = { kind: "local" } | { kind: "ssh"; target: SshTarget };

function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
}

/**
 * Where a lane's machine is. The host comes from the lane's own address, as it
 * does for `bun run lanes`; a lane's `ssh` block can name a different host, a
 * user or a port.
 */
export function memoryTargetFor(lane: Pick<LaneConfig, "baseUrl" | "ssh">): MemoryTarget {
  const url = new URL(lane.baseUrl);
  const ssh = lane.ssh ?? {};
  if (ssh.host === undefined && isLoopback(url.hostname)) return { kind: "local" };
  const target: SshTarget = { host: ssh.host ?? url.hostname, binDir: "~", port: 0 };
  if (ssh.user !== undefined) target.user = ssh.user;
  if (ssh.sshPort !== undefined) target.sshPort = ssh.sshPort;
  return { kind: "ssh", target };
}

/**
 * Why an ssh ended, in words that carry no address. ssh's own message names the
 * host, and what this returns is shown on the page, which is never sent one.
 */
export function plainSshReason(code: number | null, stderr: string): string {
  const text = stderr.toLowerCase();
  if (/permission denied|no more authentication methods|too many authentication failures/.test(text)) {
    return "ssh could not sign in to it (this machine's key is not accepted there)";
  }
  if (/timed out|timeout/.test(text)) return "ssh timed out reaching it (it may be asleep or off the network)";
  if (/could not resolve|name or service not known|nodename nor servname/.test(text)) return "its host name did not resolve";
  if (/connection refused/.test(text)) return "it refused the ssh connection (Remote Login may be off)";
  if (/host key verification failed|remote host identification has changed/.test(text)) return "its ssh host key is not the one this machine remembers";
  if (/no route to host|network is unreachable/.test(text)) return "there is no network route to it";
  if (code === 127 || /command not found|not recognized/.test(text)) return "it has no `sh` to run the sampler with";
  return `the sampler stopped (exit ${code ?? "unknown"})`;
}

/** One machine's loop, line by line. The only part of this file that starts a process. */
export function startMemoryStream(
  where: MemoryTarget,
  handlers: MemoryHandlers,
  opts: { intervalSec?: number; maxSec?: number; connectTimeoutSec?: number } = {},
): () => void {
  // Windows has no sh: this computer's own memory is read only on Linux and macOS. Other machines still are, over ssh.
  if (where.kind === "local" && process.platform === "win32") throw new Error("this computer runs Windows, whose memory this tool does not read");
  const argv =
    where.kind === "local"
      ? ["sh", "-s"]
      : sshArgs(where.target, "sh -s", opts.connectTimeoutSec ?? MEMORY_CONNECT_TIMEOUT_SEC);
  const proc = Bun.spawn(argv, { stdin: "pipe", stdout: "pipe", stderr: "pipe" });

  let asked = false;
  let ended = false;
  const end = (reason: string) => {
    if (ended || asked) return;
    ended = true;
    handlers.onEnd(reason);
  };

  try {
    proc.stdin.write(memoryScript(opts.intervalSec, opts.maxSec));
    proc.stdin.end();
  } catch {
    /* the process is already gone; its exit below says why */
  }

  let why = "";
  void (async () => {
    try {
      for await (const chunk of proc.stderr as ReadableStream<Uint8Array>) {
        why = `${why}${new TextDecoder().decode(chunk)}`.slice(-600);
      }
    } catch {
      /* nothing more to read */
    }
  })();

  void (async () => {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        let cut: number;
        while ((cut = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, cut).trim();
          buffer = buffer.slice(cut + 1);
          if (line !== "") handlers.onLine(line);
        }
        if (buffer.length > 1_000_000) buffer = "";
      }
    } catch {
      /* the stream ended under us; the exit code below says what happened */
    }
    const code = await proc.exited;
    end(plainSshReason(code, why));
  })();

  return () => {
    asked = true;
    proc.kill();
  };
}

/** The other computers a machine's model runs on, as where to read each. One that names no user or port is reached as the first is. */
export function otherTargetsFor(lane: Pick<LaneConfig, "ssh" | "alsoWatch">): MemoryTarget[] {
  return (lane.alsoWatch ?? []).map((c) => {
    const target: SshTarget = { host: c.host, binDir: "~", port: 0 };
    const user = c.user ?? lane.ssh?.user;
    const sshPort = c.sshPort ?? lane.ssh?.sshPort;
    if (user !== undefined) target.user = user;
    if (sshPort !== undefined) target.sshPort = sshPort;
    return { kind: "ssh", target };
  });
}

/** A watch over the picked lanes of a race config, with real processes. */
export function watchMemory(lanes: Pick<LaneConfig, "label" | "baseUrl" | "ssh" | "alsoWatch">[], laneIds: string[]): MemoryWatch {
  const byId = new Map(lanes.map((lane, i) => [`lane-${i}`, lane]));
  const picked = laneIds.filter((id) => byId.has(id)).map((laneId) => ({ laneId, label: byId.get(laneId)!.label, computers: 1 + (byId.get(laneId)!.alsoWatch?.length ?? 0) }));
  return new MemoryWatch(picked, (ref, handlers, computer) => {
    let where: MemoryTarget;
    try {
      const lane = byId.get(ref.laneId)!;
      where = computer === 0 ? memoryTargetFor(lane) : otherTargetsFor(lane)[computer - 1]!;
    } catch {
      throw new Error("its address or ssh settings could not be read");
    }
    try {
      return startMemoryStream(where, handlers);
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("this computer runs Windows")) throw err;
      // sshArgs refuses a host or user with characters a remote shell could act on.
      throw new Error("its ssh settings contain characters that are not allowed (letters, digits and _ . / ~ - only)");
    }
  });
}
