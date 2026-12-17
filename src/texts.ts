/**
 * What kind of text a race asks for: prose, code, JSON or a rewrite.
 *
 * It matters because of speculative decoding (MTP, draft models, n-gram lookup). The server guesses several tokens
 * ahead and keeps the ones the model agrees with, so predictable text (a copy, JSON keys) comes out much faster than
 * prose. A speed measured on one kind says little about another, and neither does a draft length tuned on one.
 *
 * Prose is the race as it always was. The code and the records are made here from a fixed seed, so they are the same
 * on every machine and in every version, and are never repeated to fill a long prompt. They are made up.
 */

import type { PresetId } from "./types.ts";

export type TextKind = "prose" | "code" | "json" | "rewrite";
export const TEXT_KINDS: TextKind[] = ["prose", "code", "json", "rewrite"];

export function isTextKind(v: unknown): v is TextKind {
  return typeof v === "string" && (TEXT_KINDS as string[]).includes(v);
}

/** With the Short size these two still need something to work on: about 500 tokens of it. */
const SHORT_SOURCE_CHARS = 2000;

const INSTRUCTIONS: Record<Exclude<TextKind, "prose">, { short: string; long: string }> = {
  code: {
    short: "Write a TypeScript class for a least-recently-used cache with get, set, delete, clear and a size limit. Then write unit tests for every method. Reply with code only.",
    long: "Read the TypeScript code below. Write unit tests for it, starting with the first function and covering each one in order. Reply with code only.",
  },
  json: {
    short: "Convert every order below, starting with the first, to a JSON array of objects with the keys id, customer, city, items (an array of objects with name and quantity), total and paid. Reply with JSON only.",
    long: "Convert every order below, starting with the first, to a JSON array of objects with the keys id, customer, city, items (an array of objects with name and quantity), total and paid. Reply with JSON only.",
  },
  rewrite: {
    short: 'Copy the text below word for word, starting with its first line. Change only one thing: write the word "the" as "THE". Reply with the text only.',
    long: 'Copy the text below word for word, starting with its first line. Change only one thing: write the word "the" as "THE". Reply with the text only.',
  },
};

/** A small seeded generator (mulberry32): the same numbers every time. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const NAMES = ["Ana Ruiz", "Ben Carter", "Chloe Park", "Dev Shah", "Elena Novak", "Femi Ade", "Grace Liu", "Hugo Berg", "Iris Cole", "Jonas Weber", "Kira Sato", "Liam Doyle", "Maya Singh", "Noah Reid", "Olga Petrov", "Paul Mensah"];
const CITIES = ["Austin", "Boise", "Chicago", "Denver", "El Paso", "Fresno", "Kansas City", "Memphis", "Omaha", "Portland", "Raleigh", "Tulsa"];
const GOODS = ["desk lamp", "power cable", "steel shelf", "label roll", "fan filter", "network switch", "drive caddy", "cable tie pack", "wall mount", "keyboard", "heat sink", "tool kit"];
const NOUNS = ["Order", "Invoice", "Sensor", "Shipment", "Ticket", "Account", "Reading", "Booking", "Parcel", "Device", "Session", "Report"];
const FIELDS = ["total", "weight", "count", "delay", "score", "price", "volume", "age", "level", "rate"];
const VERBS = ["sum", "rank", "filter", "group", "merge", "average", "split", "limit"];

/** Order records as plain lines, at least `chars` long. */
export function orderLines(chars: number, rand = seeded(11)): string {
  const pick = <T>(list: T[]) => list[Math.floor(rand() * list.length)]!;
  const out: string[] = [];
  for (let size = 0, n = 1; size < chars; n++) {
    const items = Array.from({ length: 1 + Math.floor(rand() * 3) }, () => `${1 + Math.floor(rand() * 9)} x ${pick(GOODS)}`).join(", ");
    const line = `Order ${10000 + n * 7}: ${pick(NAMES)} in ${pick(CITIES)} ordered ${items}. Total $${(5 + rand() * 900).toFixed(2)}, ${rand() < 0.7 ? "paid" : "not paid yet"}.`;
    out.push(line);
    size += line.length + 1;
  }
  return out.join("\n");
}

/** TypeScript functions, no two alike, at least `chars` long. */
export function codeText(chars: number, rand = seeded(23)): string {
  const pick = <T>(list: T[]) => list[Math.floor(rand() * list.length)]!;
  const out: string[] = [];
  for (let size = 0, n = 1; size < chars; n++) {
    const noun = pick(NOUNS);
    const a = pick(FIELDS);
    const b = pick(FIELDS.filter((f) => f !== a));
    const verb = pick(VERBS);
    const limit = 2 + Math.floor(rand() * 97);
    const bodies = [
      `  let result = 0;\n  for (const row of rows) {\n    if (row.${b} > ${limit}) result += row.${a};\n  }\n  return result;`,
      `  const kept = rows.filter((row) => row.${a} >= ${limit});\n  kept.sort((x, y) => y.${b} - x.${b});\n  return kept.slice(0, ${1 + (limit % 9)}).reduce((n, row) => n + row.${a}, 0);`,
      `  const byKey = new Map<number, number>();\n  for (const row of rows) byKey.set(row.${b} % ${limit}, (byKey.get(row.${b} % ${limit}) ?? 0) + row.${a});\n  return Math.max(0, ...byKey.values());`,
      `  if (rows.length === 0) return 0;\n  const mean = rows.reduce((n, row) => n + row.${a}, 0) / rows.length;\n  return rows.filter((row) => Math.abs(row.${b} - mean) < ${limit}).length;`,
    ];
    const name = `${verb}${noun}${a[0]!.toUpperCase()}${a.slice(1)}${n}`;
    const block = `export interface ${noun}${n} {\n  ${a}: number;\n  ${b}: number;\n}\n\n/** ${verb[0]!.toUpperCase()}${verb.slice(1)}s ${noun.toLowerCase()} rows by ${a}, using ${b} and a limit of ${limit}. */\nexport function ${name}(rows: ${noun}${n}[]): number {\n${pick(bodies)}\n}\n`;
    out.push(block);
    size += block.length + 1;
  }
  return out.join("\n");
}

/** The instruction, and the text it works on, for a kind other than prose. `targetChars` is 0 for the Short size. */
export function textTask(kind: Exclude<TextKind, "prose">, preset: PresetId, targetChars: number, sourceText: string): { instruction: string; source: string; chars: number } {
  const short = preset === "short";
  const chars = short ? (kind === "code" ? 0 : SHORT_SOURCE_CHARS) : targetChars;
  const source = chars === 0 ? "" : kind === "code" ? codeText(chars) : kind === "json" ? orderLines(chars) : sourceText;
  return { instruction: INSTRUCTIONS[kind][short ? "short" : "long"], source, chars };
}

/** "4k" for prose, "4k code" otherwise: how a size and kind are named in a sentence. */
export function sizeAndKind(preset: string, text?: TextKind): string {
  return text && text !== "prose" ? `${preset} ${text}` : preset;
}
