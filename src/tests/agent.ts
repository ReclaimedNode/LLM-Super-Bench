/**
 * `bun run agent` -- a growing agent conversation, with the server's prompt cache allowed to help.
 *
 * Every race opens its prompt with a new id so that no cache can help. That is right for comparing machines and
 * wrong for judging an agent: a coding agent or a home assistant sends the whole conversation again on every turn,
 * and almost all of it is text the server has just read. This test sends one conversation turn by turn, the way an
 * agent does, and times the wait for the first word. Then it sends the same turns again with a different first
 * line, so nothing is cached, to show what the cache was worth.
 *
 *   bun run agent
 *   bun run agent --turns 10 --start-tokens 8000 --step-tokens 1500 --repeats 3
 *   bun run agent --agents 3                 three conversations at once on each machine, competing for the cache
 */

import { codeText, seeded } from "../texts.ts";
import { makeRunId } from "../prompt.ts";
import { finishTest } from "../testfile.ts";
import type { TestChart, TestResult } from "../testfile.ts";
import { median } from "../timing.ts";
import { firstError, getReady, readOptions, sec, send, stopOnSignal, thinkingOption, whole } from "./common.ts";
import type { Ready, TestLane } from "./common.ts";

export interface AgentArgs {
  turns: number;
  startTokens: number;
  stepTokens: number;
  repeats: number;
  agents: number;
  cold: boolean;
  maxTokens: number;
}

export interface TurnSample {
  laneId: string;
  /** "cached": sent as the next turn of its conversation. "cold": the same turn with nothing cached. */
  pass: "cached" | "cold";
  repeat: number;
  agent: number;
  turn: number;
  firstWordSec: number | null;
  promptTokens: number | null;
  cachedTokens: number | null;
  speed: number | null;
  error: string | null;
}

type Message = { role: "system" | "user" | "assistant"; content: string };

const ROLE =
  "You are a coding agent working through a repository. Each message gives you the output of the last tool you called. " +
  "Reply with two or three sentences: what the output shows, and what you would do next. The project's files so far are below.";

/** The opening of a conversation. The id is the first line, so two conversations share nothing a cache could reuse. */
export function openingMessage(id: string, tokens: number, charsPerToken: number): Message {
  return { role: "system", content: `[agent-run ${id}]\n\n${ROLE}\n\n${codeText(tokens * charsPerToken, seeded(101))}` };
}

/** Turn `n`'s new text: the same for every machine and repeat, different for every turn. */
export function turnMessage(n: number, tokens: number, charsPerToken: number): Message {
  return { role: "user", content: `Tool result ${n}:\n\n${codeText(tokens * charsPerToken, seeded(1000 + n))}\n\nWhat does this show, and what would you do next?` };
}

/** Every conversation on one machine. Never throws: a failed turn is a sample with an error. */
export async function runAgentLane(o: { lane: TestLane; ready: Pick<Ready, "config">; args: AgentArgs; signal?: AbortSignal; fetchImpl?: typeof fetch; onTurn?: (s: TurnSample) => void }): Promise<TurnSample[]> {
  const { args, lane } = o;
  const cpt = o.ready.config.charsPerToken;
  const samples: TurnSample[] = [];
  const one = async (pass: TurnSample["pass"], repeat: number, agent: number, turn: number, messages: Message[]) => {
    const { result, text, speed } = await send({ lane, config: o.ready.config, maxTokens: args.maxTokens, messages, signal: o.signal, fetchImpl: o.fetchImpl });
    if (o.signal?.aborted) return null;
    const s: TurnSample = { laneId: lane.laneId, pass, repeat, agent, turn, firstWordSec: result.error ? null : result.firstWordSec, promptTokens: result.promptTokens, cachedTokens: result.cachedTokens, speed, error: result.error };
    samples.push(s);
    o.onTurn?.(s);
    return text;
  };
  for (let repeat = 1; repeat <= args.repeats && !o.signal?.aborted; repeat++) {
    // Both passes run the same number of conversations at once, so the cold pass waits on the same company.
    const talks = await Promise.all(
      Array.from({ length: args.agents }, async (_, agent) => {
        const messages: Message[] = [openingMessage(makeRunId(), args.startTokens, cpt)];
        const sent: Message[][] = [];
        for (let turn = 1; turn <= args.turns && !o.signal?.aborted; turn++) {
          messages.push(turnMessage(turn, args.stepTokens, cpt));
          sent.push([...messages]);
          const reply = await one("cached", repeat, agent, turn, messages);
          // Only the reply goes back, as agents do: thinking is dropped from the history.
          messages.push({ role: "assistant", content: reply && reply.trim() !== "" ? reply : "Understood. I will look at the next file." });
        }
        return sent;
      }),
    );
    if (!args.cold) continue;
    // After the whole conversation, not between its turns: a cold prompt would push the warm one out of a small cache.
    await Promise.all(
      talks.map(async (sent, agent) => {
        for (let i = 0; i < sent.length && !o.signal?.aborted; i++) {
          const [, ...rest] = sent[i]!;
          await one("cold", repeat, agent, i + 1, [openingMessage(makeRunId(), args.startTokens, cpt), ...rest]);
        }
      }),
    );
  }
  return samples;
}

const at = (samples: TurnSample[], laneId: string, pass: TurnSample["pass"], turn: number) => samples.filter((s) => s.laneId === laneId && s.pass === pass && s.turn === turn && s.firstWordSec !== null);
const mid = (xs: (number | null)[]) => median(xs.filter((x): x is number => x !== null));

/** The samples as sentences, charts and a table. Pure, so it can be tested. */
export function agentResult(lanes: { laneId: string; label: string }[], samples: TurnSample[], args: AgentArgs, complete: boolean): TestResult {
  const turns = Array.from({ length: args.turns }, (_, i) => i + 1);
  const wait = (laneId: string, pass: TurnSample["pass"], turn: number) => {
    const v = at(samples, laneId, pass, turn).map((s) => s.firstWordSec as number);
    const m = median(v);
    return m === null ? null : { value: m, min: Math.min(...v), max: Math.max(...v) };
  };
  const passes: TurnSample["pass"][] = args.cold ? ["cached", "cold"] : ["cached"];
  const charts: TestChart[] = [{
    type: "line", title: "Wait for the first word, turn by turn", note: "Cached: sent as the conversation's next turn. Cold: the same turn with nothing cached. Lower is better.",
    unit: "seconds", digits: 2, xTitle: "turn", xLabels: turns.map(String),
    series: lanes.flatMap((l) => passes.map((p) => ({ label: `${l.label}, ${p}`, points: turns.map((t) => wait(l.laneId, p, t)) }))),
  }];
  // Turn 1 is cold either way, so the sums that show what the cache is worth start at turn 2.
  const later = (laneId: string, pass: TurnSample["pass"]) => {
    const all = turns.slice(1).map((t) => wait(laneId, pass, t)?.value ?? null);
    return all.length > 0 && all.every((v): v is number => v !== null) ? all.reduce((a, b) => a + b, 0) : null;
  };
  if (args.turns > 1) {
    charts.push({
      type: "bar", title: `Waiting over turns 2 to ${args.turns}`, note: "Seconds an agent spends waiting for first words in one conversation, all those turns added up. Lower is better.", unit: "seconds", digits: 1,
      series: lanes.flatMap((l) => passes.map((p) => { const v = later(l.laneId, p); return { label: `${l.label}, ${p}`, points: [v === null ? null : { value: v }] }; })),
    });
  }
  const summary: string[] = [];
  for (const l of lanes) {
    const mine = samples.filter((s) => s.laneId === l.laneId);
    const failed = mine.filter((s) => s.error !== null);
    if (failed.length > 0) summary.push(`${l.label}: ${failed.length} of ${mine.length} requests failed (${failed[0]!.error}). They are left out of the medians.`);
    const warm = later(l.laneId, "cached");
    const cold = later(l.laneId, "cold");
    if (warm === null) continue;
    if (cold === null) {
      summary.push(`${l.label} kept an agent waiting ${sec(warm, 1)}s in all for the first words of turns 2 to ${args.turns}.`);
      continue;
    }
    const saved = 1 - warm / cold;
    summary.push(
      saved >= 0.2
        ? `${l.label}: over turns 2 to ${args.turns} an agent waits ${sec(warm, 1)}s in total for first words with the cache, and ${sec(cold, 1)}s in total without it. The cache saves ${Math.round(saved * 100)}%.`
        : `${l.label}: the prompt cache made little difference (${sec(warm, 1)}s in total over turns 2 to ${args.turns}, ${sec(cold, 1)}s without it). Check that prefix caching is on and large enough for ${args.agents} conversation${args.agents === 1 ? "" : "s"} of this length.`,
    );
  }
  const rows = lanes.flatMap((l) => turns.map((t) => {
    const warm = at(samples, l.laneId, "cached", t);
    const tokens = mid(warm.map((s) => s.promptTokens));
    const cached = mid(warm.map((s) => s.cachedTokens));
    return [l.label, t, tokens === null ? null : Math.round(tokens), cached === null || tokens === null || tokens === 0 ? null : `${Math.round((cached / tokens) * 100)}%`, sec(wait(l.laneId, "cached", t)?.value ?? null), ...(args.cold ? [sec(wait(l.laneId, "cold", t)?.value ?? null)] : []), sec(mid(warm.map((s) => s.speed)), 1)];
  }));
  return {
    summary, charts, complete, data: { samples },
    tables: [{
      title: "Turn by turn (medians)",
      head: ["MACHINE", "TURN", "PROMPT TOKENS", "FROM CACHE", "FIRST WORD (s)", ...(args.cold ? ["COLD FIRST WORD (s)"] : []), "SPEED"],
      rows,
      note: "FROM CACHE is what the server says it reused; a dash means it does not say, not that nothing was. SPEED is one stream's, over a short reply.",
    }],
  };
}

export function parseAgentArgs(argv: string[]): { ok: true; args: AgentArgs; machines: string[] | null; thinking?: "auto" | "low" | "high" | "off" } | { ok: false; error: string } {
  const o = readOptions(argv, { turns: "number", "start-tokens": "number", "step-tokens": "number", repeats: "number", agents: "number", "no-cold": "flag", "max-tokens": "number", machines: "list", thinking: "text" });
  if (!o.ok) return o;
  const v = o.values;
  const turns = whole(v, "turns", 10, 2, 40);
  const startTokens = whole(v, "start-tokens", 8000, 100, 200_000);
  const stepTokens = whole(v, "step-tokens", 1500, 20, 50_000);
  const repeats = whole(v, "repeats", 3, 1, 10);
  const agents = whole(v, "agents", 1, 1, 16);
  const maxTokens = whole(v, "max-tokens", 128, 16, 4096);
  const thinking = thinkingOption(v);
  const error = firstError(turns, startTokens, stepTokens, repeats, agents, maxTokens, thinking);
  if (error) return { ok: false, error };
  return {
    ok: true,
    args: { turns: turns as number, startTokens: startTokens as number, stepTokens: stepTokens as number, repeats: repeats as number, agents: agents as number, cold: v["no-cold"] !== true, maxTokens: maxTokens as number },
    machines: (v.machines as string[] | undefined) ?? null,
    ...(thinking !== undefined ? { thinking: thinking as "auto" } : {}),
  };
}

async function main(): Promise<number> {
  const parsed = parseAgentArgs(process.argv.slice(2));
  if (!parsed.ok) { console.error(parsed.error); return 2; }
  const { args } = parsed;
  const got = await getReady({ machines: parsed.machines, thinking: parsed.thinking });
  if (!got.ok) { console.error(got.error); return got.status; }
  const { ready } = got;
  const longest = args.startTokens + args.turns * (args.stepTokens + args.maxTokens);
  console.log(`${args.agents} conversation(s) at once, ${args.turns} turns, from about ${args.startTokens.toLocaleString("en-US")} to ${longest.toLocaleString("en-US")} tokens, ${args.repeats} time(s)${args.cold ? ", then the same turns cold" : ""}.`);
  for (const l of ready.lanes) {
    const context = ready.setups[l.laneId]?.contextPerSlot;
    if (context && context < longest * 1.1) console.error(`${l.lane.label} reports a context of ${context.toLocaleString("en-US")} tokens, so the last turns may not fit. Use fewer --turns or a smaller --start-tokens.`);
  }
  const signal = stopOnSignal();
  const samples = (await Promise.all(ready.lanes.map((lane) => runAgentLane({ lane, ready, args, signal, onTurn: (s) => { if (s.turn === args.turns || s.error) console.log(`  ${lane.lane.label}: run ${s.repeat}, ${s.pass}, turn ${s.turn}${s.error ? ` failed: ${s.error}` : ` first word ${sec(s.firstWordSec)}s`}`); } })))).flat();
  return finishTest({
    kind: "agent", title: "Agent conversation", config: ready.config, laneIds: ready.laneIds, setups: ready.setups,
    settings: { turns: args.turns, "start tokens": args.startTokens, "tokens added per turn": args.stepTokens, "conversations at once": args.agents, repeats: args.repeats, "reply limit": args.maxTokens, thinking: ready.thinking, temperature: ready.config.temperature },
    result: agentResult(ready.lanes.map((l) => ({ laneId: l.laneId, label: l.lane.label })), samples, args, !signal.aborted),
  });
}

if (import.meta.main) process.exit(await main());
