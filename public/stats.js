// How sure a score is, and whether two machines' scores really differ. Pure functions with no DOM, shared by the
// command line (src/quality/cli.ts) and the results page, so both always say the same thing.

const Z95 = 1.959964;

/**
 * The 95% range for a share of `n` questions (Wilson's interval). `right` may be a fraction when one
 * question was tried several times. Null with no questions.
 */
export function wilson(right, n) {
  if (!(n > 0)) return null;
  const p = Math.min(1, Math.max(0, right / n));
  const z2 = Z95 * Z95;
  const mid = (p + z2 / (2 * n)) / (1 + z2 / n);
  const half = (Z95 * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / (1 + z2 / n);
  // At 0 and n right the formula lands on the score itself bar rounding, so say exactly that.
  return { low: p === 0 ? 0 : Math.max(0, mid - half), high: p === 1 ? 1 : Math.min(1, mid + half) };
}

/**
 * Which question an answer belongs to. tool-eval-bench trials ("TC-01#2") and Terminal-Bench attempts
 * ("task__x7Ab") are the same question asked again: counting them as new questions would make a score look
 * surer than it is.
 */
export function questionOf(benchmark, key) {
  const k = String(key);
  if (benchmark === "tool-eval") return k.replace(/#\d+$/, "");
  if (benchmark === "terminal-bench") return k.replace(/__[^_]*$/, "");
  return k;
}

/** Each question's share of right answers: 0 or 1, or between them when it was tried several times. */
function shares(benchmark, outcomes) {
  const by = new Map();
  for (const o of outcomes) {
    const q = questionOf(benchmark, o.key);
    const e = by.get(q) ?? { right: 0, tries: 0 };
    e.tries++;
    if (o.strict) e.right++;
    by.set(q, e);
  }
  return new Map([...by].map(([q, e]) => [q, e.right / e.tries]));
}

/** The strict score with its 95% range, counted over distinct questions. Null with no answers. */
export function scoreRange(benchmark, outcomes) {
  const s = shares(benchmark, outcomes);
  if (s.size === 0) return null;
  const right = [...s.values()].reduce((a, b) => a + b, 0);
  return { score: right / s.size, questions: s.size, ...wilson(right, s.size) };
}

/** Chance of a split at least this uneven if each of `a + b` coin tosses were fair (two-sided, exact). */
export function signTest(a, b) {
  const n = a + b;
  if (n === 0) return 1;
  const k = Math.min(a, b);
  let logTerm = -n * Math.LN2; // C(n, 0) / 2^n
  let sum = Math.exp(logTerm);
  for (let i = 1; i <= k; i++) {
    logTerm += Math.log((n - i + 1) / i);
    sum += Math.exp(logTerm);
  }
  return Math.min(1, 2 * sum);
}

/**
 * Two machines on the questions both were asked. Only the questions they disagree on can separate them, so
 * this sees a real difference with far fewer questions than comparing two percentages does (McNemar's exact
 * test). Null when they share no question.
 */
export function compareAnswers(benchmark, a, b) {
  // A question that got no reply says the machine was down or the prompt did not fit, not which model is better.
  // The agent tests are the exception: there, running out of time is a way to fail.
  const agent = benchmark === "tool-eval" || benchmark === "terminal-bench";
  const replied = (list) => (agent ? list : list.filter((o) => !o.error));
  const all = shares(benchmark, b);
  const asked = [...shares(benchmark, a).keys()].filter((q) => all.has(q)).length;
  const sa = shares(benchmark, replied(a));
  const sb = shares(benchmark, replied(b));
  const diffs = [...sa].filter(([q]) => sb.has(q)).map(([q, v]) => v - sb.get(q));
  const n = diffs.length;
  if (asked === 0) return null;
  const leftOut = asked - n;
  if (n === 0) return { questions: 0, leftOut, aOnly: 0, bOnly: 0, difference: 0, low: 0, high: 0, p: 1, clear: false };
  const aOnly = diffs.filter((d) => d > 0).length;
  const bOnly = diffs.filter((d) => d < 0).length;
  const mean = diffs.reduce((x, y) => x + y, 0) / n;
  const variance = diffs.reduce((x, d) => x + (d - mean) ** 2, 0) / n;
  const half = Z95 * Math.sqrt(variance / n);
  const p = signTest(aOnly, bOnly);
  return { questions: n, leftOut, aOnly, bOnly, difference: mean, low: Math.max(-1, mean - half), high: Math.min(1, mean + half), p, clear: p < 0.05 };
}

const points = (x) => `${Math.abs(x * 100).toFixed(1)} points`;

/** The comparison as plain sentences. */
export function compareSentence(nameA, nameB, c) {
  if (c === null) return `${nameA} and ${nameB} share no questions, so they cannot be compared.`;
  if (c.questions === 0) return `${nameA} and ${nameB} cannot be compared: there is no question both replied to.`;
  const out = c.leftOut > 0 ? ` ${c.leftOut} question${c.leftOut === 1 ? "" : "s"} without a reply from both ${c.leftOut === 1 ? "is" : "are"} left out.` : "";
  const split = `on the ${c.questions} questions both answered, ${nameA} did better on ${c.aOnly} and ${nameB} on ${c.bOnly}`;
  if (c.aOnly + c.bOnly === 0) return `${nameA} and ${nameB} did the same on all ${c.questions} questions.${out}`;
  const ahead = c.difference > 0 ? nameA : nameB;
  const p = c.p < 0.001 ? "under 0.1%" : `${(c.p * 100).toFixed(c.p < 0.1 ? 1 : 0)}%`;
  if (c.clear) return `${ahead} is ahead by ${points(c.difference)}, more than chance explains: ${split} (chance of a split this uneven by luck: ${p}).${out}`;
  return `No clear difference: ${split} (a split this uneven happens by luck ${p} of the time). Ask more questions to separate them.${out}`;
}

// ---------------------------------------------------------------- waits

/** The value that `q` of the numbers are at or under (nearest rank). Null with no numbers. */
export function percentile(values, q) {
  const nums = values.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((x, y) => x - y);
  if (nums.length === 0) return null;
  return nums[Math.min(nums.length - 1, Math.max(0, Math.ceil(q * nums.length) - 1))];
}
