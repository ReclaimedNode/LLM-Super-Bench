/**
 * A second model that grades answers, for the tests whose answers code cannot check (HLE).
 *
 * Off unless asked for: `bun run quality` never contacts a judge on its own, and a judged test refuses
 * to start without one. Results graded by a judge say so in the results file (`judge`), on screen, and
 * keep the judge's own reading of each answer so a disputed grade can be looked at.
 */

import { ask } from "./runner.ts";
import type { LaneConfig } from "../types.ts";

export interface JudgeConfig {
  /** What the results file and the screen call it. */
  label: string;
  /** An OpenAI-compatible server, without /v1. */
  baseUrl: string;
  model: string;
  apiKey?: string;
  maxTokens: number;
  timeoutMs: number;
}

export interface Verdict {
  correct: boolean;
  /** What the judge read as the final answer. */
  extracted: string | null;
  /** Set when the judge gave no usable verdict: the question is then counted NOT GRADED, not wrong. */
  error: string | null;
}

/** The verdict from a judge's reply: the last "correct: yes|no" in it, markdown and quotes allowed. */
export function readVerdict(reply: string): Omit<Verdict, "error"> | null {
  const verdicts = [...reply.matchAll(/\bcorrect\**\s*["']?\s*[:=]\s*\**\s*["']?\s*(yes|no)\b/gi)];
  if (verdicts.length === 0) return null;
  const correct = verdicts[verdicts.length - 1]![1]!.toLowerCase() === "yes";
  // A quoted value (a JSON reply) ends at its closing quote; a plain one at the end of its line.
  const ex = [...reply.matchAll(/extracted_final_answer\**\s*["']?\s*[:=]\s*\**\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|(.+))/gi)];
  const m = ex.length > 0 ? ex[ex.length - 1]! : null;
  const extracted = m ? (m[1] ?? m[2] ?? m[3] ?? "").replace(/^[*\s]+|[*,\s]+$/g, "").slice(0, 300) : null;
  return { correct, extracted };
}

export async function askJudge(judge: JudgeConfig, prompt: string, fetchImpl?: typeof fetch): Promise<Verdict> {
  const lane: LaneConfig = { label: judge.label, baseUrl: judge.baseUrl, model: judge.model, ...(judge.apiKey ? { apiKey: judge.apiKey } : {}) } as LaneConfig;
  // One retry: a judge behind a router occasionally drops a request, and a lost grade is worse than a slow one.
  let last = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    // No temperature: HLE's own judge sends none, and some hosted models accept only their default (Claude: 1).
    const reply = await ask(lane, prompt, { maxTokens: judge.maxTokens, timeoutMs: judge.timeoutMs, fetchImpl, temperature: null });
    if (reply.error) {
      last = reply.error;
      continue;
    }
    const v = readVerdict(reply.text);
    if (v) return { ...v, error: null };
    last = reply.thinkingOnly ? "the judge replied with only its thinking (raise the judge's reply limit)" : "the judge's reply had no 'correct: yes' or 'correct: no'";
  }
  return { correct: false, extracted: null, error: last };
}

/**
 * Where the judge is: `--judge <machine name>` (a machine in race.config.json, such as a LiteLLM router
 * entry pointing at a hosted model), or `--judge-url <url> --judge-model <id>` with the key, if any,
 * in the JUDGE_API_KEY environment variable.
 */
export function resolveJudge(
  o: { judge?: string; judgeUrl?: string; judgeModel?: string; judgeMaxTokens?: number },
  lanes: LaneConfig[],
  env: Record<string, string | undefined> = process.env,
): { ok: true; judge: JudgeConfig } | { ok: false; error: string } {
  const maxTokens = o.judgeMaxTokens ?? 4096;
  const timeoutMs = 300_000;
  if (o.judgeUrl) {
    if (!o.judgeModel) return { ok: false, error: "--judge-url needs --judge-model, the model id the judge's server knows." };
    const baseUrl = o.judgeUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
    if (!/^https?:\/\//.test(baseUrl)) return { ok: false, error: "--judge-url must start with http:// or https://." };
    const key = env.JUDGE_API_KEY?.trim();
    return { ok: true, judge: { label: o.judgeModel, baseUrl, model: o.judgeModel, ...(key ? { apiKey: key } : {}), maxTokens, timeoutMs } };
  }
  if (o.judge) {
    const lane = lanes.find((l) => l.label.toLowerCase() === o.judge!.toLowerCase());
    if (!lane) return { ok: false, error: `No machine named "${o.judge}" for --judge. Machines: ${lanes.map((l) => l.label).join(", ")}.` };
    return { ok: true, judge: { label: lane.label, baseUrl: lane.baseUrl, model: lane.model, ...(lane.apiKey ? { apiKey: lane.apiKey } : {}), maxTokens, timeoutMs } };
  }
  return { ok: false, error: "No judge given." };
}
