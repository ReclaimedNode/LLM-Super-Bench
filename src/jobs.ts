/**
 * Long jobs the page starts: the methodology (check, run, resume, compare), downloading questions, and updating the
 * tool. Each is the same command the README gives, run by this server as a child process, so the page and the
 * terminal can never do different things. One job at a time, and never beside a race or a sweep: two tests on one
 * machine at once measure neither.
 *
 * The output is kept here, not in the page, so a job carries on when the tab is closed and shows its progress again
 * when the page is opened.
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { PROJECT_ROOT, validateConfig } from "./config.ts";
import type { RaceConfig } from "./types.ts";

export type JobKind = "check" | "run" | "resume" | "compare" | "fetch" | "update";

export interface JobStatus {
  id: number;
  kind: JobKind;
  title: string;
  startedAt: string;
  running: boolean;
  /** null while running, or when it was stopped before it could say. */
  exit: number | null;
  stopped: boolean;
  lines: string[];
  /** Lines dropped from the start because the log grew too long. */
  dropped: number;
}

const MAX_LINES = 4000;

export type Spawn = (argv: string[], env: Record<string, string>) => { stdout: ReadableStream<Uint8Array>; stderr: ReadableStream<Uint8Array>; exited: Promise<number>; kill: () => void };

/** Holds the one job and its output. `spawn` is a seam, for tests. */
export class Jobs {
  #job: (JobStatus & { kill: () => void }) | null = null;
  #next = 1;
  readonly #spawn: Spawn;

  constructor(spawn?: Spawn) {
    this.#spawn = spawn ?? ((argv, env) => {
      const p = Bun.spawn(argv, { cwd: PROJECT_ROOT, env: { ...process.env, ...env, FORCE_COLOR: "0", NO_COLOR: "1" }, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
      // SIGTERM: the methodology passes it to the step, which saves what it has. Windows has no signals: it ends.
      return { stdout: p.stdout, stderr: p.stderr, exited: p.exited, kill: () => p.kill("SIGTERM") };
    });
  }

  running(): boolean {
    return this.#job?.running === true;
  }

  status(): JobStatus | null {
    if (!this.#job) return null;
    const { kill: _k, ...s } = this.#job;
    return { ...s, lines: [...s.lines] };
  }

  /** Starts `bun run <args>`. Refused while another job runs. */
  start(kind: JobKind, title: string, args: string[], env: Record<string, string> = {}): { ok: true; id: number } | { ok: false; error: string } {
    if (this.running()) return { ok: false, error: `${this.#job!.title} is still running. Stop it first, or wait for it.` };
    const child = this.#spawn([process.execPath, "run", ...args], env);
    const job = { id: this.#next++, kind, title, startedAt: new Date().toISOString(), running: true, exit: null as number | null, stopped: false, lines: [] as string[], dropped: 0, kill: child.kill };
    this.#job = job;
    const add = (line: string) => {
      job.lines.push(line);
      if (job.lines.length > MAX_LINES) {
        job.lines.splice(0, job.lines.length - MAX_LINES);
        job.dropped++;
      }
    };
    const pump = async (stream: ReadableStream<Uint8Array>) => {
      const decoder = new TextDecoder();
      let buffer = "";
      for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        // A carriage return redraws a line in a terminal; here the last state of it is what matters.
        const parts = buffer.split("\n");
        buffer = parts.pop()!;
        for (const p of parts) add(p.split("\r").filter((x) => x !== "").pop() ?? "");
      }
      if (buffer !== "") add(buffer);
    };
    void (async () => {
      await Promise.all([pump(child.stdout).catch(() => {}), pump(child.stderr).catch(() => {})]);
      job.exit = await child.exited;
      job.running = false;
    })();
    return { ok: true, id: job.id };
  }

  stop(): boolean {
    if (!this.#job?.running) return false;
    this.#job.stopped = true;
    this.#job.kill();
    return true;
  }
}

// ------------------------------------------------------------------ machine sets

/** race.config.json, and race.config.<name>.json beside it. Examples and a methodology run's own copy are not sets. */
const SET_NAME = /^race\.config(?:\.([A-Za-z0-9_-]+))?\.json$/;

export interface MachineSet {
  /** The file name, which is all the page is told about where it is. */
  file: string;
  name: string;
  machines: string[];
}

export function listSets(dir: string = PROJECT_ROOT): MachineSet[] {
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: MachineSet[] = [];
  for (const file of names.sort()) {
    const m = SET_NAME.exec(file);
    if (!m || m[1] === "example" || /^methodology-\d+$/.test(m[1] ?? "")) continue;
    const config = readSet(resolve(dir, file));
    if (!config) continue;
    out.push({ file, name: m[1] ?? "main", machines: config.lanes.map((l) => l.label) });
  }
  return out;
}

export function readSet(path: string): RaceConfig | null {
  try {
    const text = readFileSync(path, "utf8");
    return validateConfig(JSON.parse(text));
  } catch {
    return null;
  }
}

/** The path of a set by its file name, or null for any name that is not one. */
export function setPath(file: unknown, dir: string = PROJECT_ROOT): string | null {
  if (typeof file !== "string") return null;
  const m = SET_NAME.exec(file);
  if (!m || m[1] === "example" || /^methodology-\d+$/.test(m[1] ?? "")) return null;
  const path = resolve(dir, file);
  return existsSync(path) ? path : null;
}

// ------------------------------------------------------------------ ssh, for memory, power and heat

export interface SshHelp {
  /** Where it would connect, as user@host or host. */
  target: string;
  /** Lines to paste, once, into a terminal on this computer. Empty when nothing is needed. */
  lines: string[];
  shell: "Terminal" | "PowerShell";
}

/** The one-time setup that lets this computer read a machine's memory and power without a password. */
export function sshHelp(lane: { baseUrl: string; ssh?: { host?: string; user?: string; sshPort?: number }; alsoWatch?: { host: string; user?: string; sshPort?: number }[] }, o: { platform?: string; home?: string } = {}): SshHelp {
  const platform = o.platform ?? process.platform;
  const home = o.home ?? homedir();
  const host = lane.ssh?.host ?? new URL(lane.baseUrl).hostname;
  const target = lane.ssh?.user ? `${lane.ssh.user}@${host}` : host;
  const others = (lane.alsoWatch ?? []).map((c) => ({ host: c.host, user: c.user ?? lane.ssh?.user, sshPort: c.sshPort ?? lane.ssh?.sshPort }));
  const key = ["id_ed25519.pub", "id_ecdsa.pub", "id_rsa.pub"].find((k) => existsSync(join(home, ".ssh", k)));
  const windows = platform === "win32";
  const lines: string[] = [];
  if (!key) lines.push(windows ? `ssh-keygen -t ed25519 -f "$env:USERPROFILE\\.ssh\\id_ed25519" -N '""'` : `ssh-keygen -t ed25519 -f ~/.ssh/id_ed25519 -N ""`);
  const pub = key ?? "id_ed25519.pub";
  // Windows has no ssh-copy-id: the key is sent with ssh itself.
  for (const c of [{ host, user: lane.ssh?.user, sshPort: lane.ssh?.sshPort }, ...others]) {
    const to = c.user ? `${c.user}@${c.host}` : c.host;
    const port = c.sshPort ? ` -p ${c.sshPort}` : "";
    lines.push(windows
      ? `type "$env:USERPROFILE\\.ssh\\${pub}" | ssh${port} ${to} "mkdir -p ~/.ssh && chmod 700 ~/.ssh && cat >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys"`
      : `ssh-copy-id${port} -i ~/.ssh/${pub} ${to}`);
  }
  return { target, lines, shell: windows ? "PowerShell" : "Terminal" };
}

// ------------------------------------------------------------------ what a job needs

export const QUESTION_SETS = ["gsm8k", "mmlu-pro", "mmmu-pro", "scicode"] as const;

export function questionsHere(dir: string = PROJECT_ROOT): Record<string, boolean> {
  return Object.fromEntries(QUESTION_SETS.map((s) => [s, existsSync(resolve(dir, "quality", s, "data.jsonl"))]));
}

/** The command that opens a web address in the default browser here. */
export function openCommand(platform: string, address: string): string[] {
  if (platform === "darwin") return ["open", address];
  // The empty "" is start's window title; without it the address would be taken for one.
  if (platform === "win32") return ["cmd", "/c", "start", "", address];
  return ["xdg-open", address];
}
