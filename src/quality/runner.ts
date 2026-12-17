/**
 * Asks every machine the same questions and scores the answers.
 *
 * Unlike a race this does not time anything: it asks for the whole answer in one reply, the way a
 * person using the model would, and checks it. Every machine gets the same text, the same reply
 * length, temperature 0 and the same thinking switch as a race would send.
 */

import { scoreResults, byRule, APPROXIMATE_INSTRUCTIONS } from "./ifeval.ts";
import type { PromptResult, Score } from "./ifeval.ts";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import type { AskExtras, Question } from "./suite.ts";
import { median } from "../timing.ts";
import type { LaneConfig } from "../types.ts";

export interface Answer {
  text: string;
  /** The reply was only the model's thinking, so there was no answer to check. */
  thinkingOnly: boolean;
  /** The model hit the reply limit before it finished. */
  truncated: boolean;
  error: string | null;
  /** The server's own counts of what it wrote (thinking included) and read. Absent when it did not say. */
  completionTokens?: number;
  promptTokens?: number;
}

export interface AskOptions {
  maxTokens: number;
  extraBody?: Record<string, unknown>;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  /** Sent as the request's temperature; 0 unless set. null sends none, so the server's own default applies. */
  temperature?: number | null;
}

function readReply(body: unknown): Answer {
  const choice = (body as { choices?: { message?: Record<string, unknown>; finish_reason?: unknown }[] })?.choices?.[0];
  const message = choice?.message ?? {};
  const content = typeof message.content === "string" ? message.content : "";
  const thinking = [message.reasoning_content, message.reasoning].find((t) => typeof t === "string" && t !== "") as string | undefined;
  return {
    text: content,
    thinkingOnly: content.trim() === "" && thinking !== undefined,
    truncated: choice?.finish_reason === "length",
    error: null,
    ...tokenCounts(body),
  };
}

function tokenCounts(body: unknown): { completionTokens?: number; promptTokens?: number } {
  const usage = (body as { usage?: Record<string, unknown> | null })?.usage;
  const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
  const out = count(usage?.completion_tokens);
  const read = count(usage?.prompt_tokens);
  return { ...(out !== null ? { completionTokens: out } : {}), ...(read !== null ? { promptTokens: read } : {}) };
}

const IMAGE_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp" };

/** A picture as the URL a chat request carries: data: and https: URLs as they are, a file read and inlined. */
export async function imageUrl(image: string): Promise<string> {
  if (/^(data:|https?:)/i.test(image)) return image;
  const type = IMAGE_TYPES[extname(image).toLowerCase()] ?? "image/png";
  return `data:${type};base64,${Buffer.from(await readFile(image)).toString("base64")}`;
}

/** The chat messages for one question: an optional system message, then the question with any pictures. */
export async function buildMessages(prompt: string, extras: AskExtras = {}): Promise<unknown[]> {
  const messages: unknown[] = [];
  if (extras.system) messages.push({ role: "system", content: extras.system });
  if (!extras.images || extras.images.length === 0) {
    messages.push({ role: "user", content: prompt });
  } else {
    const parts: unknown[] = [{ type: "text", text: prompt }];
    for (const image of extras.images) parts.push({ type: "image_url", image_url: { url: await imageUrl(image) } });
    messages.push({ role: "user", content: parts });
  }
  return messages;
}

export async function ask(lane: LaneConfig, prompt: string, o: AskOptions, extras: AskExtras = {}): Promise<Answer> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (lane.apiKey) headers.Authorization = `Bearer ${lane.apiKey}`;
  const timeout = AbortSignal.timeout(o.timeoutMs);
  const signal = o.signal ? AbortSignal.any([timeout, o.signal]) : timeout;
  let messages: unknown[];
  try {
    messages = await buildMessages(prompt, extras);
  } catch (err) {
    return { text: "", thinkingOnly: false, truncated: false, error: `Could not read a picture for this question: ${err instanceof Error ? err.message : String(err)}` };
  }
  try {
    const response = await (o.fetchImpl ?? fetch)(`${lane.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers,
      signal,
      body: JSON.stringify({
        model: lane.model,
        messages,
        stream: false,
        max_tokens: o.maxTokens,
        ...(o.temperature === null ? {} : { temperature: o.temperature ?? 0 }),
        ...o.extraBody,
      }),
    });
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 200).replace(/\s+/g, " ").trim();
      return { text: "", thinkingOnly: false, truncated: false, error: `HTTP ${response.status}${detail ? ` - ${detail}` : ""}` };
    }
    return readReply(await response.json());
  } catch (err) {
    const timedOut = err instanceof DOMException && (err.name === "TimeoutError" || err.name === "AbortError");
    return { text: "", thinkingOnly: false, truncated: false, error: timedOut ? `Timed out after ${Math.round(o.timeoutMs / 1000)}s` : err instanceof Error ? err.message : String(err) };
  }
}

export interface QuestionOutcome extends PromptResult {
  truncated: boolean;
  thinkingOnly: boolean;
  error: string | null;
  /** The start of what the model wrote, so a failed answer can be looked at. */
  response: string;
  /** Tokens written for this question, thinking included. null when the server did not count every reply; absent in older files. */
  tokens?: number | null;
  /** Seconds from asking to the whole answer, every step added. With several questions at once it includes sharing the machine. */
  sec?: number;
}

/** What the answers cost. Kept apart from the score: a better score can be a dearer one. */
export interface QualityCost {
  /** Seconds this machine had at least one question in hand. Grading and waiting between questions are not in it. */
  busySec: number;
  /** Questions asked at once, which the seconds depend on. */
  streams: number;
  /** Every token written, thinking included. null unless every answer was counted: part of a sum is not the cost. */
  tokens: number | null;
  /** The middle answer's length. */
  medianTokens: number | null;
  /** Tokens and seconds for the whole run, divided by the answers that were right. Wrong answers cost too. null when none was right. */
  tokensPerRight: number | null;
  secPerRight: number | null;
}

export interface MachineQuality {
  laneId: string;
  asked: number;
  /** Answers that came back, errors excluded. */
  answered: number;
  errors: number;
  truncated: number;
  thinkingOnly: number;
  /** Questions the grader could not grade (a judge that did not answer). Counted as not right. Absent when nothing was judged. */
  ungraded?: number;
  score: Score;
  /** Rules whose check rests on a rough language guess, counted so the page can say so. */
  approximateRules: number;
  byRule: Record<string, { total: number; strict: number }>;
  outcomes: QuestionOutcome[];
  /** Absent in files from before it was measured, and for tests run by another harness. */
  cost?: QualityCost;
}

export interface RunQualityOptions {
  lanes: { laneId: string; lane: LaneConfig; extraBody?: Record<string, unknown> }[];
  questions: Question[];
  maxTokens: number;
  /** Questions in flight at once on each machine. */
  streams: number;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  onProgress?: (laneId: string, done: number, total: number) => void;
  /** Answers from an earlier, unfinished run of the same questions, by machine and question number. They are not asked again. */
  done?: Map<string, Map<number, QuestionOutcome>>;
  /** Seconds each machine had already spent in that run. */
  earlierBusySec?: Record<string, number>;
  /** Called as each new answer is scored, with the machine's busy seconds so far in this run. */
  onOutcome?: (laneId: string, index: number, outcome: QuestionOutcome, busySec: number) => void;
  now?: () => number;
}

const KEEP_CHARS = 3000;

export async function runQuality(o: RunQualityOptions): Promise<MachineQuality[]> {
  return Promise.all(
    o.lanes.map(async ({ laneId, lane, extraBody }) => {
      const outcomes: (QuestionOutcome | undefined)[] = new Array(o.questions.length);
      for (const [i, outcome] of o.done?.get(laneId) ?? []) if (i < outcomes.length) outcomes[i] = outcome;
      let next = 0;
      let done = outcomes.filter((x) => x !== undefined).length;
      // Busy time is the time with a request in flight, so several at once are not counted twice and a
      // judge or a sandbox working on an answer is not charged to the machine.
      const now = o.now ?? (() => performance.now());
      let inFlight = 0;
      let busySince = 0;
      let busyMs = 0;
      const busySec = () => (busyMs + (inFlight > 0 ? now() - busySince : 0)) / 1000;
      const timedAsk = async (prompt: string, opts: AskOptions, extras: AskExtras | undefined, cost: { sec: number; tokens: number | null }) => {
        if (inFlight++ === 0) busySince = now();
        const from = now();
        try {
          const a = await ask(lane, prompt, opts, extras);
          cost.tokens = cost.tokens === null || (a.error === null && a.completionTokens === undefined) ? null : cost.tokens + (a.completionTokens ?? 0);
          return a;
        } finally {
          cost.sec += (now() - from) / 1000;
          if (--inFlight === 0) busyMs += now() - busySince;
        }
      };
      const worker = async () => {
        while (next < o.questions.length && !o.signal?.aborted) {
          const i = next++;
          if (outcomes[i] !== undefined) continue;
          const q = o.questions[i]!;
          const cost: { sec: number; tokens: number | null } = { sec: 0, tokens: 0 };
          const opts: AskOptions = { maxTokens: o.maxTokens, extraBody, timeoutMs: o.timeoutMs, fetchImpl: o.fetchImpl, signal: o.signal };
          let answer: Answer;
          let checked: PromptResult;
          if (q.solve) {
            ({ result: checked, answer } = await q.solve((prompt, extras) => timedAsk(prompt, opts, extras, cost)));
          } else {
            answer = await timedAsk(q.prompt, opts, { system: q.system, images: q.images }, cost);
            // An answer that never came is not graded: no code is run and no judge is asked about nothing.
            checked = q.grade && answer.error === null && answer.text.trim() !== "" ? await q.grade(answer.text) : q.check(answer.text);
          }
          // Stopped while this one was being answered: it was cut off, not wrong, so it is left for the resume.
          if (o.signal?.aborted) return;
          const outcome: QuestionOutcome = {
            ...checked,
            truncated: answer.truncated,
            thinkingOnly: answer.thinkingOnly,
            error: answer.error,
            response: answer.text.slice(0, KEEP_CHARS),
            tokens: cost.tokens,
            sec: Math.round(cost.sec * 1000) / 1000,
          };
          outcomes[i] = outcome;
          o.onOutcome?.(laneId, i, outcome, busySec());
          o.onProgress?.(laneId, ++done, o.questions.length);
        }
      };
      await Promise.all(Array.from({ length: Math.max(1, o.streams) }, worker));
      const finished = outcomes.filter((x): x is QuestionOutcome => x !== undefined);
      const cost = costOf(finished, busySec() + (o.earlierBusySec?.[laneId] ?? 0), Math.max(1, o.streams));
      return { ...summarize(laneId, o.questions.length, finished), ...(cost ? { cost } : {}) };
    }),
  );
}

/** What a machine's answers cost. Null when there are none. */
export function costOf(outcomes: QuestionOutcome[], busySec: number, streams: number): QualityCost | null {
  if (outcomes.length === 0) return null;
  const right = outcomes.filter((x) => x.strict).length;
  const answered = outcomes.filter((x) => x.error === null);
  const counted = answered.length > 0 && answered.every((x) => typeof x.tokens === "number");
  const tokens = counted ? outcomes.reduce((sum, x) => sum + (x.tokens ?? 0), 0) : null;
  return {
    busySec: Math.round(busySec * 1000) / 1000,
    streams,
    tokens,
    medianTokens: counted ? median(answered.map((x) => x.tokens as number)) : null,
    tokensPerRight: tokens !== null && right > 0 ? tokens / right : null,
    secPerRight: right > 0 ? busySec / right : null,
  };
}

export function summarize(laneId: string, asked: number, outcomes: QuestionOutcome[]): MachineQuality {
  // A question that got no answer at all (error) counts as failed, never as skipped.
  return {
    laneId,
    asked,
    answered: outcomes.filter((x) => x.error === null).length,
    errors: outcomes.filter((x) => x.error !== null).length,
    truncated: outcomes.filter((x) => x.truncated).length,
    thinkingOnly: outcomes.filter((x) => x.thinkingOnly).length,
    ...(outcomes.some((x) => x.ungraded) ? { ungraded: outcomes.filter((x) => x.ungraded).length } : {}),
    score: scoreResults(outcomes),
    approximateRules: outcomes.flatMap((x) => x.rules).filter((r) => APPROXIMATE_INSTRUCTIONS.has(r.id)).length,
    byRule: byRule(outcomes),
    outcomes,
  };
}
