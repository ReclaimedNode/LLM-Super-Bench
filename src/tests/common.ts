/** What the single-purpose tests share: reading options, getting the machines ready, sending one request, stopping cleanly. */

import { setupFor } from "../asked.ts";
import { loadConfig, loadPromptSource } from "../config.ts";
import type { MachineSetup } from "../details.ts";
import { newLaneState, runLane } from "../lane.ts";
import { readLanesState, withServedModels } from "../lanes.ts";
import { preflightLane } from "../preflight.ts";
import { extraBodyFor } from "../settings.ts";
import type { Thinking } from "../settings.ts";
import { laneIdsFor } from "../sweepcli.ts";
import { laneSpeed } from "../timing.ts";
import type { LaneConfig, LaneResult, RaceConfig } from "../types.ts";

type Kind = "number" | "numbers" | "text" | "list" | "flag";
export type Values = Record<string, number | number[] | string | string[] | boolean | undefined>;

/** Reads `--name value` options against a list of the ones a test takes. Anything else is refused by name. */
export function readOptions(argv: string[], spec: Record<string, Kind>): { ok: true; values: Values } | { ok: false; error: string } {
  const values: Values = {};
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i]!.replace(/^--/, "");
    const kind = argv[i]!.startsWith("--") ? spec[name] : undefined;
    if (!kind) return { ok: false, error: `Unknown option ${argv[i]}. Options: ${Object.keys(spec).map((k) => `--${k}`).join(", ")}.` };
    if (kind === "flag") {
      values[name] = true;
      continue;
    }
    const raw = argv[++i];
    if (raw === undefined || raw.startsWith("--")) return { ok: false, error: `--${name} needs a value.` };
    const parts = raw.split(",").map((s) => s.trim()).filter((s) => s !== "");
    if (kind === "text") values[name] = raw;
    else if (kind === "list") values[name] = parts;
    else {
      const nums = (kind === "numbers" ? parts : [raw]).map(Number);
      if (nums.length === 0 || nums.some((n) => !Number.isFinite(n))) return { ok: false, error: `--${name} takes ${kind === "numbers" ? "numbers with commas between them" : "a number"}.` };
      values[name] = kind === "numbers" ? nums : nums[0]!;
    }
  }
  return { ok: true, values };
}

/** A whole number in range, its default when not given, or the sentence that says what was wrong. */
export function whole(values: Values, name: string, fallback: number, min: number, max: number): number | { error: string } {
  const v = values[name];
  if (v === undefined) return fallback;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) return { error: `--${name} must be a whole number from ${min} to ${max}.` };
  return v;
}

export function thinkingOption(values: Values): Thinking | undefined | { error: string } {
  const v = values.thinking;
  if (v === undefined) return undefined;
  return v === "auto" || v === "low" || v === "high" || v === "off" ? v : { error: "--thinking takes auto, low, high or off." };
}

/** The first problem among several options, or null. */
export function firstError(...items: unknown[]): string | null {
  for (const x of items) if (typeof x === "object" && x !== null && "error" in x) return String((x as { error: unknown }).error);
  return null;
}

export interface TestLane {
  laneId: string;
  lane: LaneConfig;
  engine: string | null;
  extraBody?: Record<string, unknown>;
}

export interface Ready {
  config: RaceConfig;
  lanes: TestLane[];
  laneIds: string[];
  setups: Record<string, MachineSetup>;
  slots: Record<string, number | null>;
  thinking: Thinking;
}

/** Loads the machines, picks the named ones, asks how each is set up, and leaves out any that will not answer. */
export async function getReady(o: { machines: string[] | null; maxTokens?: number; thinking?: Thinking; /** Another model name to ask a machine for, by the machine's name. */ models?: Record<string, string> }): Promise<{ ok: true; ready: Ready } | { ok: false; error: string; status: number }> {
  const loaded = await loadConfig();
  if (loaded.usedExample) console.error("No race.config.json yet, so this uses the example mock machines. Add your machines first (bun run init, or the page).");
  const config: RaceConfig = { ...withServedModels(loaded.config, await readLanesState()), ...(o.maxTokens !== undefined ? { maxTokens: o.maxTokens } : {}), ...(o.thinking !== undefined ? { thinking: o.thinking } : {}) };
  for (const [label, model] of Object.entries(o.models ?? {})) {
    config.lanes = config.lanes.map((l) => (l.label.toLowerCase() === label.toLowerCase() ? { ...l, model, displayModel: model } : l));
  }
  const picked = laneIdsFor(config, o.machines);
  if (!picked.ok) return { ok: false, error: picked.error, status: 2 };
  const checks = await Promise.all(picked.ids.map((id) => preflightLane({ lane: config.lanes[Number(id.slice(5))]!, timeoutMs: config.preflightTimeoutMs })));
  for (const c of checks) (c.ok ? console.log : console.error)(c.message);
  const laneIds = picked.ids.filter((_, i) => checks[i]!.ok);
  if (laneIds.length === 0) return { ok: false, error: "No machine is ready.", status: 1 };
  const asked = await setupFor(config, laneIds);
  const thinking = config.thinking ?? "auto";
  const lanes = laneIds.map((laneId): TestLane => {
    const lane = config.lanes[Number(laneId.slice(5))]!;
    const engine = asked.setups[laneId]?.engine ?? lane.engine ?? null;
    const extraBody = extraBodyFor(lane, thinking, engine);
    return { laneId, lane, engine, ...(extraBody ? { extraBody } : {}) };
  });
  return { ok: true, ready: { config, lanes, laneIds, setups: asked.setups, slots: asked.slots, thinking } };
}

export const sourceTextFor = (config: RaceConfig) => loadPromptSource(config);

export interface SendOptions {
  lane: TestLane;
  config: Pick<RaceConfig, "temperature" | "topP" | "topK" | "requestTimeoutMs">;
  maxTokens: number;
  prompt?: string;
  messages?: { role: "system" | "user" | "assistant"; content: string }[];
  extraBody?: Record<string, unknown>;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  /** Called for each streamed piece, thinking included. */
  onPiece?: () => void;
}

/** One streamed request, timed by the same code as a race. `text` is the reply without any thinking. */
export async function send(o: SendOptions): Promise<{ result: LaneResult; text: string; speed: number | null }> {
  let text = "";
  const result = await runLane(
    {
      laneId: o.lane.laneId,
      lane: o.lane.lane,
      prompt: o.prompt ?? "",
      ...(o.messages ? { messages: o.messages } : {}),
      maxTokens: o.maxTokens,
      temperature: o.config.temperature,
      topP: o.config.topP,
      topK: o.config.topK,
      timeoutMs: o.config.requestTimeoutMs,
      extraBody: { ...o.lane.extraBody, ...o.extraBody },
      signal: o.signal,
      fetchImpl: o.fetchImpl,
      emit: (event) => {
        if (event.type !== "delta") return;
        o.onPiece?.();
        if (event.field === "content") text += event.text;
      },
    },
    newLaneState(o.lane.laneId, o.lane.lane.label),
  );
  return { result, text, speed: result.error ? null : laneSpeed(result, result.tokens === null ? "chunks/sec" : "tokens/sec") };
}

/** "tokens/sec" only when every reply was counted in tokens by its server. */
export const unitOf = (results: LaneResult[]) => (results.length > 0 && results.every((r) => r.error !== null || r.tokens !== null) ? "tokens/sec" : "chunks/sec");

/** The first Ctrl-C stops the test and keeps what it measured; a second ends the program. */
export function stopOnSignal(): AbortSignal {
  const c = new AbortController();
  const on = () => {
    if (c.signal.aborted) process.exit(130);
    console.error("\nStopping. What was measured so far is kept. Press Ctrl-C again to quit at once.");
    c.abort();
  };
  process.on("SIGINT", on);
  process.on("SIGTERM", on);
  return c.signal;
}

/** Waits, or returns early when the test is stopped. */
export function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((done) => {
    if (signal?.aborted) return done();
    const timer = setTimeout(finish, Math.max(0, ms));
    function finish() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      done();
    }
    signal?.addEventListener("abort", finish, { once: true });
  });
}

export const sec = (v: number | null, digits = 2) => (v === null ? "-" : v.toFixed(digits));
export const share = (k: number, n: number) => (n === 0 ? "-" : `${Math.round((k / n) * 100)}%`);
