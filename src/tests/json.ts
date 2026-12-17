/**
 * `bun run jsontest` -- can the machine hand a program JSON it can use, and what does insisting on it cost?
 *
 * Each task is a short note about an order and a JSON schema to fill in. Every task is asked twice: once with the
 * schema written in the prompt and nothing else, and once with the server told to enforce it (`response_format` with a
 * strict `json_schema`). Code checks three things: is the reply JSON, does it fit the schema, and are the values right.
 * A server can force the first two. Only the model can get the third.
 *
 *   bun run jsontest
 *   bun run jsontest --tasks 50 --thinking off
 */

import { wilson } from "../stats.ts";
import { finishTest } from "../testfile.ts";
import type { TestResult } from "../testfile.ts";
import { seeded } from "../texts.ts";
import { makeRunId } from "../prompt.ts";
import { median } from "../timing.ts";
import { firstError, getReady, readOptions, sec, send, share, stopOnSignal, thinkingOption, whole } from "./common.ts";
import type { Ready, TestLane } from "./common.ts";

/** The part of JSON Schema the tasks use. */
export interface Schema {
  type?: string | string[];
  enum?: unknown[];
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: false;
  items?: Schema;
  minItems?: number;
  pattern?: string;
}

const typeOf = (v: unknown): string => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v === "number" ? (Number.isInteger(v) ? "integer" : "number") : typeof v);

/** The first way a value breaks the schema, as "items[0].quantity: expected integer, got string", or null when it fits. */
export function schemaProblem(v: unknown, s: Schema, path = "reply"): string | null {
  const t = typeOf(v);
  if (s.type !== undefined) {
    const allowed = Array.isArray(s.type) ? s.type : [s.type];
    if (!allowed.includes(t) && !(t === "integer" && allowed.includes("number"))) return `${path}: expected ${allowed.join(" or ")}, got ${t}`;
  }
  if (s.enum && !s.enum.includes(v)) return `${path}: ${JSON.stringify(v)} is not one of the allowed values`;
  if (s.pattern && typeof v === "string" && !new RegExp(s.pattern).test(v)) return `${path}: ${JSON.stringify(v)} is not in the form asked for`;
  if (t === "array") {
    const list = v as unknown[];
    if (s.minItems !== undefined && list.length < s.minItems) return `${path}: needs at least ${s.minItems} item(s)`;
    if (s.items) for (const [i, x] of list.entries()) { const p = schemaProblem(x, s.items, `${path}[${i}]`); if (p) return p; }
  }
  if (t === "object") {
    const o = v as Record<string, unknown>;
    for (const k of s.required ?? []) if (!Object.hasOwn(o, k)) return `${path}.${k}: missing`;
    for (const [k, x] of Object.entries(o)) {
      const sub = s.properties && Object.hasOwn(s.properties, k) ? s.properties[k] : undefined;
      if (!sub) { if (s.additionalProperties === false) return `${path}.${k}: not in the schema`; continue; }
      const p = schemaProblem(x, sub, `${path}.${k}`);
      if (p) return p;
    }
  }
  return null;
}

const ITEM: Schema = { type: "object", properties: { name: { type: "string" }, quantity: { type: "integer" } }, required: ["name", "quantity"], additionalProperties: false };
export const ORDER_SCHEMA: Schema = {
  type: "object",
  properties: {
    order_id: { type: "integer" },
    customer: { type: "string" },
    priority: { type: "string", enum: ["low", "normal", "urgent"] },
    items: { type: "array", items: ITEM, minItems: 1 },
    total_usd: { type: "number" },
    delivery_date: { type: "string", pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" },
    gate_code: { type: ["string", "null"] },
  },
  required: ["order_id", "customer", "priority", "items", "total_usd", "delivery_date", "gate_code"],
  additionalProperties: false,
};

export interface Order {
  order_id: number;
  customer: string;
  priority: "low" | "normal" | "urgent";
  items: { name: string; quantity: number }[];
  total_usd: number;
  delivery_date: string;
  gate_code: string | null;
}

const WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const PEOPLE = ["Ana Ruiz", "Ben O'Connor", "Chloe Park", "Dev Shah", "Elena Novák", "Femi Adé", "Grace Liu", "Hugo Berg", "Iris Cole", "Jonas Weber"];
const THINGS = ["desk lamp", "24\" monitor", "power cable", "steel shelf", "label roll", "3/8\" bolt pack", "fan filter", "network switch", "drive caddy", "keyboard"];

/** A note in plain words, and what a program should get out of it. Quotes, number words, written-out dates and missing values are there on purpose. */
export function orderTask(n: number): { note: string; answer: Order } {
  const rand = seeded(5000 + n);
  const pick = <T>(list: T[]) => list[Math.floor(rand() * list.length)]!;
  const things = [...THINGS].sort(() => rand() - 0.5).slice(0, 1 + Math.floor(rand() * 3));
  const month = Math.floor(rand() * 12);
  const day = 1 + Math.floor(rand() * 28);
  const answer: Order = {
    order_id: 20000 + Math.floor(rand() * 70000),
    customer: pick(PEOPLE),
    priority: pick(["low", "normal", "urgent"] as const as unknown as Order["priority"][]),
    items: things.map((name) => ({ name, quantity: 2 + Math.floor(rand() * 11) })),
    total_usd: Math.round((20 + rand() * 2500) * 100) / 100,
    delivery_date: `2027-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
    gate_code: rand() < 0.5 ? null : String(Math.floor(rand() * 10000)).padStart(4, "0"),
  };
  const how = { low: "There is no hurry at all, so mark it low priority.", normal: "Normal priority is fine.", urgent: "This one is urgent." }[answer.priority];
  // One quantity in digits, the rest in words, so copying digits out is not enough.
  const items = answer.items.map((it, i) => `${i === 0 ? it.quantity : WORDS[it.quantity]} of the ${it.name}`).join(", ");
  const total = answer.total_usd.toLocaleString("en-US", { minimumFractionDigits: 2 });
  const gate = answer.gate_code === null ? "They did not give a gate code." : `The gate code is ${answer.gate_code}.`;
  return { answer, note: `${answer.customer} called about order number ${answer.order_id}. They want ${items}. The total comes to $${total}. Deliver it on ${MONTHS[month]} ${day}, 2027. ${how} ${gate}` };
}

export function taskPrompt(n: number, id: string): string {
  return `[json-run ${id}]\n\nRead the note and fill in the order.\n\nNote:\n${orderTask(n).note}\n\nRules: dates are YYYY-MM-DD, quantities are whole numbers, item names are in the singular exactly as written in the note, and gate_code is a string, or null when none was given.\n\nReply with one JSON object that fits this JSON schema, and nothing else:\n${JSON.stringify(ORDER_SCHEMA)}`;
}

export type Mode = "asked" | "enforced";
export const MODES: Mode[] = ["asked", "enforced"];

export interface JsonCheck {
  /** The whole reply is one JSON value, with nothing around it. */
  json: boolean;
  /** It is JSON once a ``` fence around it is taken off: near enough for a person, not for a program. */
  fenced: boolean;
  fits: boolean;
  right: boolean;
  problem: string | null;
}

/** Checks a reply against the schema and the right answer. A fenced reply is checked no further: a program would have failed on it. */
export function checkReply(text: string, answer: Order): JsonCheck {
  const none = { json: false, fenced: false, fits: false, right: false };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    const inner = /^\s*```(?:json)?\s*\n([\s\S]*?)\n?\s*```\s*$/i.exec(text)?.[1];
    if (inner !== undefined) {
      try {
        JSON.parse(inner);
        return { ...none, fenced: true, problem: "wrapped in a code fence" };
      } catch {
        /* not JSON inside either */
      }
    }
    return { ...none, problem: text.trim() === "" ? "empty reply" : "not JSON" };
  }
  const problem = schemaProblem(value, ORDER_SCHEMA);
  if (problem) return { ...none, json: true, problem };
  const got = value as Order;
  const items = (o: Order) => JSON.stringify([...o.items].map((i) => [i.name.trim().toLowerCase(), i.quantity]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
  const wrong = (["order_id", "customer", "priority", "total_usd", "delivery_date", "gate_code"] as const).find((k) => got[k] !== answer[k]) ?? (items(got) !== items(answer) ? "items" : null);
  return { json: true, fenced: false, fits: true, right: wrong === null, problem: wrong ? `wrong ${wrong}` : null };
}

export interface JsonSample extends JsonCheck {
  laneId: string;
  mode: Mode;
  task: number;
  firstWordSec: number | null;
  speed: number | null;
  unit: string;
  error: string | null;
  reply: string;
}

/** "yes": a request for plain words still came back as JSON that fits. "no": it did not. "refused": the server will not take a schema. */
export type Enforced = "yes" | "no" | "refused" | "unknown";

const enforcing = { response_format: { type: "json_schema", json_schema: { name: "order", strict: true, schema: ORDER_SCHEMA } } };

export async function runJsonLane(o: { lane: TestLane; ready: Pick<Ready, "config">; tasks: number; maxTokens: number; signal?: AbortSignal; fetchImpl?: typeof fetch; onTask?: (done: number) => void }): Promise<{ samples: JsonSample[]; enforced: Enforced }> {
  const common = { lane: o.lane, config: o.ready.config, maxTokens: o.maxTokens, signal: o.signal, fetchImpl: o.fetchImpl };
  // Some servers take response_format and quietly ignore it. Asking for plain words under a schema tells them apart.
  const probe = await send({ ...common, prompt: `[json-probe ${makeRunId()}]\n\nIn one plain English sentence, say what a warehouse is. Do not use JSON or any braces.`, extraBody: enforcing });
  let enforced: Enforced = "unknown";
  if (probe.result.error) enforced = /HTTP 4\d\d/.test(probe.result.error) ? "refused" : "unknown";
  else {
    try {
      enforced = schemaProblem(JSON.parse(probe.text), ORDER_SCHEMA) === null ? "yes" : "no";
    } catch {
      // Cut off at the reply limit it is still JSON under way, which only a schema would have started.
      enforced = probe.text.trim().startsWith("{") ? "yes" : "no";
    }
  }
  const samples: JsonSample[] = [];
  for (let task = 0; task < o.tasks && !o.signal?.aborted; task++) {
    const modes = (task % 2 === 0 ? MODES : [...MODES].reverse()).filter((m) => m === "asked" || enforced !== "refused");
    for (const mode of modes) {
      const { result, text, speed } = await send({ ...common, prompt: taskPrompt(task, makeRunId()), ...(mode === "enforced" ? { extraBody: enforcing } : {}) });
      if (o.signal?.aborted) break;
      const check = result.error ? { json: false, fenced: false, fits: false, right: false, problem: "no reply" } : checkReply(text, orderTask(task).answer);
      samples.push({ laneId: o.lane.laneId, mode, task, ...check, firstWordSec: result.error ? null : result.firstWordSec, speed, unit: result.tokens === null ? "chunks/sec" : "tokens/sec", error: result.error, reply: text.slice(0, 1000) });
    }
    o.onTask?.(task + 1);
  }
  return { samples, enforced };
}

const MODE_TEXT: Record<Mode, string> = { asked: "asked in the prompt", enforced: "enforced by the server" };

export function jsonResult(lanes: { laneId: string; label: string; enforced: Enforced }[], samples: JsonSample[], complete: boolean): TestResult {
  const of = (laneId: string, mode: Mode) => samples.filter((s) => s.laneId === laneId && s.mode === mode);
  const mid = (xs: (number | null)[]) => median(xs.filter((x): x is number => x !== null));
  const pairs = lanes.flatMap((l) => MODES.map((mode) => ({ l, mode, mine: of(l.laneId, mode) }))).filter((x) => x.mine.length > 0);
  const bars = (title: string, note: string, hit: (s: JsonSample) => boolean) => ({
    type: "bar" as const, title, note, unit: "% of replies", digits: 0, spanNote: "line shows the 95% range",
    series: pairs.map(({ l, mode, mine }) => {
      const k = mine.filter(hit).length;
      const r = wilson(k, mine.length)!;
      return { label: `${l.label}, ${MODE_TEXT[mode]}`, points: [{ value: (k / mine.length) * 100, min: r.low * 100, max: r.high * 100 }] };
    }),
  });
  const summary = lanes.flatMap((l) => {
    const asked = of(l.laneId, "asked");
    const forced = of(l.laneId, "enforced");
    const out: string[] = [];
    const count = (list: JsonSample[], hit: (s: JsonSample) => boolean) => `${list.filter(hit).length} of ${list.length}`;
    if (asked.length > 0) out.push(`${l.label}, asked in the prompt: ${count(asked, (s) => s.fits)} replies fit the schema and ${count(asked, (s) => s.right)} had every value right.`);
    if (l.enforced === "refused") out.push(`${l.label}'s server refused a JSON schema, so it can only be asked, not made to.`);
    else if (forced.length > 0) out.push(`${l.label}, enforced: ${count(forced, (s) => s.fits)} fit and ${count(forced, (s) => s.right)} had every value right.`);
    if (l.enforced === "no") out.push(`${l.label}'s server took the schema and did not enforce it: asked for plain words under it, it wrote plain words.`);
    // Paired by task, so a task with a long answer weighs the same on both sides.
    const ratios = forced.flatMap((f) => { const a = asked.find((x) => x.task === f.task); return a?.speed && f.speed && a.unit === f.unit ? [f.speed / a.speed] : []; });
    const ratio = median(ratios);
    if (ratio !== null && l.enforced !== "no") {
      const change = Math.round((ratio - 1) * 100);
      out.push(Math.abs(change) < 3 ? `Enforcing the schema did not change ${l.label}'s writing speed (within 3%).` : `Enforcing the schema made ${l.label} write ${Math.abs(change)}% ${change < 0 ? "slower" : "faster"}.`);
    }
    return out;
  });
  return {
    summary, complete, data: { enforced: Object.fromEntries(lanes.map((l) => [l.laneId, l.enforced])), samples },
    charts: pairs.length === 0 ? [] : [
      bars("Replies a program can read", "Valid JSON that fits the schema, with nothing around it. Higher is better.", (s) => s.fits),
      bars("Replies with every value right", "Fits the schema, and every value matches the note. Higher is better.", (s) => s.right),
      { type: "bar", title: "Writing speed with and without the schema", note: "The middle reply's speed. Higher is better.", unit: pairs.every((p) => p.mine.every((s) => s.error !== null || s.unit === "tokens/sec")) ? "tokens/sec" : "tokens or chunks/sec", digits: 1,
        series: pairs.map(({ l, mode, mine }) => { const v = mid(mine.map((s) => s.speed)); return { label: `${l.label}, ${MODE_TEXT[mode]}`, points: [v === null ? null : { value: v }] }; }) },
    ],
    tables: [{
      title: "JSON replies",
      head: ["MACHINE", "SCHEMA", "TASKS", "IS JSON", "FITS", "ALL RIGHT", "IN A CODE FENCE", "NO REPLY", "FIRST WORD (s)", "SPEED", "MOST COMMON PROBLEM"],
      rows: pairs.map(({ l, mode, mine }) => {
        const tally = new Map<string, number>();
        for (const s of mine) if (s.problem) tally.set(s.problem, (tally.get(s.problem) ?? 0) + 1);
        const worst = [...tally].sort((a, b) => b[1] - a[1])[0];
        return [l.label, MODE_TEXT[mode], mine.length, share(mine.filter((s) => s.json).length, mine.length), share(mine.filter((s) => s.fits).length, mine.length), share(mine.filter((s) => s.right).length, mine.length), mine.filter((s) => s.fenced).length, mine.filter((s) => s.error).length, sec(mid(mine.map((s) => s.firstWordSec))), sec(mid(mine.map((s) => s.speed)), 1), worst ? `${worst[0]} (${worst[1]})` : ""];
      }),
      note: "A reply in a code fence counts as not JSON, because a program that expects JSON would fail on it.",
    }],
  };
}

export function parseJsonArgs(argv: string[]): { ok: true; tasks: number; maxTokens: number; machines: string[] | null; thinking?: "auto" | "low" | "high" | "off" } | { ok: false; error: string } {
  const o = readOptions(argv, { tasks: "number", "max-tokens": "number", machines: "list", thinking: "text" });
  if (!o.ok) return o;
  const tasks = whole(o.values, "tasks", 30, 1, 500);
  const maxTokens = whole(o.values, "max-tokens", 1024, 128, 32768);
  const thinking = thinkingOption(o.values);
  const error = firstError(tasks, maxTokens, thinking);
  if (error) return { ok: false, error };
  return { ok: true, tasks: tasks as number, maxTokens: maxTokens as number, machines: (o.values.machines as string[] | undefined) ?? null, ...(thinking !== undefined ? { thinking: thinking as "auto" } : {}) };
}

async function main(): Promise<number> {
  const parsed = parseJsonArgs(process.argv.slice(2));
  if (!parsed.ok) { console.error(parsed.error); return 2; }
  const got = await getReady({ machines: parsed.machines, thinking: parsed.thinking });
  if (!got.ok) { console.error(got.error); return got.status; }
  const { ready } = got;
  console.log(`${parsed.tasks} tasks on each machine, each asked with the schema in the prompt and again with it enforced.`);
  const signal = stopOnSignal();
  const all = await Promise.all(ready.lanes.map(async (lane) => ({ lane, ...(await runJsonLane({ lane, ready, tasks: parsed.tasks, maxTokens: parsed.maxTokens, signal, onTask: (n) => { if (n % 10 === 0 || n === parsed.tasks) console.log(`  ${lane.lane.label}: ${n}/${parsed.tasks}`); } })) })));
  return finishTest({
    kind: "json", title: "JSON output", config: ready.config, laneIds: ready.laneIds, setups: ready.setups,
    settings: { tasks: parsed.tasks, "reply limit": parsed.maxTokens, thinking: ready.thinking, temperature: ready.config.temperature },
    result: jsonResult(all.map((a) => ({ laneId: a.lane.laneId, label: a.lane.lane.label, enforced: a.enforced })), all.flatMap((a) => a.samples), !signal.aborted),
  });
}

if (import.meta.main) process.exit(await main());
