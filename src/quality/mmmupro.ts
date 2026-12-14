/**
 * MMMU-Pro (Yue et al., Apache-2.0), the "standard (10 options)" set: 1,730 college-level questions
 * that come with one or more pictures (charts, diagrams, paintings, tables), 10 lettered options each.
 *
 * It needs a machine whose model takes pictures. A text-only model gets an error back from its server,
 * which is counted as NO REPLY, not as a wrong answer.
 *
 * `bun run quality:fetch mmmu-pro` downloads every row and every picture. The rows are kept as the
 * dataset viewer returns them, except that each picture's temporary signed link is replaced with the
 * file it was saved to (quality/mmmu-pro/images/), because those links stop working within hours.
 * Asked zero-shot with the same instruction and the same letter reading as MMLU-Pro.
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { LETTERS, mcPrompt, pickLetter } from "./mc.ts";
import type { McRow } from "./mc.ts";
import { parsePyStringList } from "./pylist.ts";
import { oneRule, spread } from "./suite.ts";
import type { Question } from "./suite.ts";

export const MMMU_PRO_IMAGE_FIELDS = ["image_1", "image_2", "image_3", "image_4", "image_5", "image_6", "image_7"] as const;

export interface MmmuProRow extends McRow {
  /** Picture files relative to quality/mmmu-pro/, in the order the question refers to them. */
  images: string[];
}

/** A picture field once downloaded: the file it was saved to. */
interface SavedImage {
  file: string;
}

/**
 * The pictures in the order the text names them (<image 2> before <image 1> if the text says so),
 * then any the text never names, so every picture is sent exactly once.
 */
export function imageOrder(text: string, present: number[]): number[] {
  const named: number[] = [];
  for (const m of text.matchAll(/<image (\d+)>/g)) {
    const n = Number(m[1]);
    if (present.includes(n) && !named.includes(n)) named.push(n);
  }
  return [...named, ...present.filter((n) => !named.includes(n))];
}

/** One downloaded row (pictures already saved), or null when it is not a question this test reads. */
export function mmmuProRow(raw: unknown, position: number): MmmuProRow | null {
  const r = raw as Record<string, unknown>;
  if (typeof r?.question !== "string" || typeof r.answer !== "string") return null;
  const options = Array.isArray(r.options) ? (r.options as unknown[]) : typeof r.options === "string" ? parsePyStringList(r.options) : null;
  // "standard (10 options)" holds a few questions with more (test_Computer_Science_61 has 12), so allow up to 16.
  if (!options || options.length < 2 || options.length > LETTERS.length || !options.every((o) => typeof o === "string")) return null;
  const answer = LETTERS.indexOf(r.answer.trim().toUpperCase());
  if (answer < 0 || answer >= options.length) return null;
  const files = new Map<number, string>();
  for (let k = 1; k <= MMMU_PRO_IMAGE_FIELDS.length; k++) {
    const v = r[`image_${k}`] as SavedImage | null | undefined;
    if (v === null || v === undefined) continue;
    if (typeof v !== "object" || typeof v.file !== "string" || v.file === "" || v.file.includes("..")) return null;
    files.set(k, v.file);
  }
  if (files.size === 0) return null;
  const order = imageOrder(`${r.question}\n${(options as string[]).join("\n")}`, [...files.keys()].sort((a, b) => a - b));
  return {
    id: typeof r.id === "string" && r.id !== "" ? r.id : position,
    category: String(r.subject ?? "unknown"),
    question: r.question,
    options: options as string[],
    answer,
    images: order.map((k) => files.get(k)!),
  };
}

export function mmmuProQuestions(rows: MmmuProRow[], limit: number | null, dir: string): Question[] {
  return spread(rows, limit).map((row) => ({
    key: row.id,
    prompt: `${mcPrompt(row)}\n\nThe question refers to the picture${row.images.length === 1 ? "" : "s"} attached, in the order <image 1>, <image 2> and so on where the text names them.`,
    images: row.images.map((f) => resolve(dir, f)),
    check: (response: string) => {
      const got = pickLetter(response, row.options.length);
      const right = LETTERS[row.answer]!;
      return oneRule(row.id, row.category, got.strict === right, got.loose === right, response.trim() === "");
    },
  }));
}

/** Pictures the rows name that are not on disk, so a half-finished download is refused instead of asked. */
export function missingImages(rows: MmmuProRow[], dir: string): number {
  return rows.reduce((n, row) => n + row.images.filter((f) => !existsSync(resolve(dir, f))).length, 0);
}
