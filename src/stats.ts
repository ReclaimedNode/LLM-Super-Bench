/** Typed door to public/stats.js, which the results page loads as it is. One copy of the maths for both. */

// @ts-ignore plain browser module
import * as s from "../public/stats.js";

export interface ScoreRange {
  score: number;
  /** Distinct questions: repeated trials of one question count once. */
  questions: number;
  low: number;
  high: number;
}

export interface Comparison {
  questions: number;
  /** Questions both were asked where one or both gave no reply. */
  leftOut: number;
  aOnly: number;
  bOnly: number;
  /** A's score minus B's on the shared questions, with its 95% range. */
  difference: number;
  low: number;
  high: number;
  p: number;
  /** True when a split this uneven would come up by luck less than 5% of the time. */
  clear: boolean;
}

type Outcome = { key: number | string; strict: boolean; error?: string | boolean | null };

export const wilson = s.wilson as (right: number, n: number) => { low: number; high: number } | null;
export const scoreRange = s.scoreRange as (benchmark: string, outcomes: Outcome[]) => ScoreRange | null;
export const compareAnswers = s.compareAnswers as (benchmark: string, a: Outcome[], b: Outcome[]) => Comparison | null;
export const compareSentence = s.compareSentence as (nameA: string, nameB: string, c: Comparison | null) => string;
export const signTest = s.signTest as (a: number, b: number) => number;
export const percentile = s.percentile as (values: (number | null | undefined)[], q: number) => number | null;
