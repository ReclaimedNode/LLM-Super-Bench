/**
 * Humanity's Last Exam (Center for AI Safety and Scale AI, MIT): expert-written questions with one
 * short exact answer or one multiple-choice letter, about 2,500 of them, some with a picture.
 *
 * The answers are written freely ("about 3.2 eV", "the 1874 edition"), so they are graded the way the
 * test's own scorer grades them: a second model (the judge) reads the answer and the correct answer
 * with HLE's own judge prompt and says yes or no. That is why this test runs only with --judge.
 *
 * Asked with HLE's own system prompt. Artificial Analysis uses a 1,000-question subset it calls
 * HLE-Diamond, which is not published, so this runs the published set; use --limit for a shorter run.
 * The published set changes over time (see the test's own list of rolling changes), so the count is
 * not fixed and the results file records how many questions were asked.
 */

import { askJudge } from "./judge.ts";
import type { JudgeConfig } from "./judge.ts";
import type { PromptResult } from "./ifeval.ts";
import { oneRule, spread } from "./suite.ts";
import type { Question } from "./suite.ts";

/** From hle_eval/run_model_predictions.py in centerforaisafety/hle (MIT), unchanged. */
export const HLE_SYSTEM_PROMPT =
  "Your response should be in the following format:\nExplanation: {your explanation for your answer choice}\nAnswer: {your chosen answer}\nConfidence: {your confidence score between 0% and 100% for your answer}";

/** From hle_eval/run_judge_results.py in centerforaisafety/hle (MIT), unchanged apart from the last line, which asks for plain lines instead of a JSON schema. */
export const HLE_JUDGE_PROMPT = `Judge whether the following [response] to [question] is correct or not based on the precise and unambiguous [correct_answer] below.

[question]: {question}

[response]: {response}

Your judgement must be in the format and criteria specified below:

extracted_final_answer: The final exact answer extracted from the [response]. Put the extracted answer as 'None' if there is no exact, final answer to extract from the response.

[correct_answer]: {correct_answer}

reasoning: Explain why the extracted_final_answer is correct or incorrect based on [correct_answer], focusing only on if there are meaningful differences between [correct_answer] and the extracted_final_answer. Do not comment on any background to the problem, do not attempt to solve the problem, do not argue for any answer different than [correct_answer], focus only on whether the answers match.

correct: Answer 'yes' if extracted_final_answer matches the [correct_answer] given above, or is within a small margin of error for numerical problems. Answer 'no' otherwise, i.e. if there if there is any inconsistency, ambiguity, non-equivalency, or if the extracted answer is incorrect.


confidence: The extracted confidence score between 0|\\%| and 100|\\%| from [response]. Put 100 if there is no confidence score available.

Write each of the four fields on its own line, as "extracted_final_answer: ...", "reasoning: ...", "correct: yes" or "correct: no", and "confidence: ...".`;

export interface HleRow {
  id: string;
  question: string;
  answer: string;
  answerType: string;
  category: string;
  /** A data: URL, or null for a text-only question. */
  image: string | null;
}

/** Rows whose text or picture the download service cut short are left out: they are not the question as written. */
export function hleRow(raw: unknown): HleRow | null | "cut" {
  const r = raw as Record<string, unknown>;
  if (typeof r?.id !== "string" || typeof r.question !== "string" || typeof r.answer !== "string" || r.question === "" || r.answer === "") return null;
  if (Array.isArray(r._truncated) && r._truncated.length > 0) return "cut";
  const image = typeof r.image === "string" && r.image.startsWith("data:") ? r.image : null;
  if (typeof r.image === "string" && r.image !== "" && image === null) return null;
  return { id: r.id, question: r.question, answer: r.answer, answerType: String(r.answer_type ?? ""), category: String(r.category ?? "unknown"), image };
}

export function judgePrompt(row: HleRow, response: string): string {
  // Replaced one at a time with functions, so a "$&" or "{response}" inside an answer is kept as written.
  return HLE_JUDGE_PROMPT.replace("{question}", () => row.question).replace("{response}", () => response).replace("{correct_answer}", () => row.answer);
}

export function hleQuestions(rows: HleRow[], o: { limit: number | null; textOnly: boolean; judge: JudgeConfig; fetchImpl?: typeof fetch }): Question[] {
  const pool = o.textOnly ? rows.filter((r) => r.image === null) : rows;
  return spread(pool, o.limit).map((row) => ({
    key: row.id,
    system: HLE_SYSTEM_PROMPT,
    prompt: row.question,
    ...(row.image ? { images: [row.image] } : {}),
    check: (response: string) => oneRule(row.id, row.category, false, false, response.trim() === ""),
    grade: async (response: string): Promise<PromptResult> => {
      const v = await askJudge(o.judge, judgePrompt(row, response), o.fetchImpl);
      const result = oneRule(row.id, row.category, v.correct, v.correct, false);
      return v.error
        ? { ...result, ungraded: true, detail: `judge: ${v.error}` }
        : { ...result, detail: `judge read the answer as: ${v.extracted ?? "(nothing)"}` };
    },
  }));
}
