// What a results file must be before it is accepted into the public results repository
// (github.com/ReclaimedNode/LLM-SUPERBENCH-RESULTS). Plain JavaScript with no imports: `bun run submit` uses it to say
// beforehand whether a file would be accepted, and the results repository keeps the SAME file as
// .github/scripts/submission-check.mjs to decide. Change one, copy it to the other.
//
// Nothing here runs or renders what is in a file. It only reads it.

export const SUBMISSION_FORMAT = "llm-super-bench-submission";
export const SUBMISSION_VERSION = 1;
export const MAX_BYTES = 20 * 1024 * 1024;

const RECORD_FORMAT = "llm-super-bench-methodology";
const FILE_FORMATS = ["llm-super-bench-run", "llm-super-bench-test", "llm-super-bench-quality"];
const FILE_NAME = /^(?:run-sweep|sweep|quality|test)-[A-Za-z0-9_.-]{1,100}\.json$/;
const STEP_ID = /^M\d{2,3}$/;
const STATUSES = ["done", "gaps", "failed", "stopped"];
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
// A name people will read in a table: letters, digits and plain punctuation. No markup, no @, no line breaks.
const PLAIN_NAME = /^[\p{L}\p{N} .,()+/_:#'-]{3,120}$/u;
const MAX_STRING = 20000;
const MAX_DEPTH = 40;

// ------------------------------------------------------------------ what must not leave a machine

/** Each is [what it is, the pattern]. A file with any of these in it is refused, and `bun run submit` masks them. */
export const PRIVATE_PATTERNS = [
  ["a network address", /\b(?:\d{1,3}\.){3}\d{1,3}\b/],
  ["a network address", /\b(?:[0-9a-f]{2}:){5}[0-9a-f]{2}\b/i],
  ["a local host name", /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:local|lan|home|internal|localdomain)\b/i],
  ["a home folder", /\/(?:Users|home)\/(?!<user>)[^/\s"'<]+/],
  ["a home folder", /[A-Za-z]:\\Users\\(?!<user>)[^\\\s"'<]+/],
  // user@host. The host starts with a letter and has three or more characters, so "Pass@3" and "Pass@k" are not one.
  ["a login at a host", /\b[A-Za-z0-9._%+-]+@[A-Za-z][A-Za-z0-9-]{2,}(?:\.[A-Za-z0-9-]+)*\b/],
  ["an API key", /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{12,}\b/],
  ["an API key", /\b(?:hf|ghp|gho|ghs|ghu|github_pat)_[A-Za-z0-9_]{16,}\b/],
  ["an API key", /\bBearer\s+(?!<)[A-Za-z0-9._~+/=-]{8,}/i],
  // --api-key VALUE, --hf-token=VALUE and the like: an option whose name says it is a secret.
  ["an API key", /--[A-Za-z0-9-]*(?:api[-_]?key|token|password|passwd|secret)[A-Za-z0-9-]*(?:=|\s+)["']?(?!<)[^\s"'<-][^\s"'<]{3,}/i],
  // API_KEY=VALUE, "password": "VALUE". Eight or more characters, so "first token: 0.25s" in a sentence is not one.
  ["an API key", /(?:api[-_]?key|token|password|passwd|secret)["']?\s*[=:]\s*["']?(?!<)[^\s"'<,;]{8,}/i],
];

/** The first private thing in a piece of text, by what it is, or null. Never the text itself: the answer is posted in public. */
export function privateIn(text) {
  return privateKinds(text)[0] ?? null;
}

/** Every kind of private thing in a piece of text, each once. */
export function privateKinds(text) {
  return [...new Set(PRIVATE_PATTERNS.filter(([, pattern]) => pattern.test(text)).map(([what]) => what))];
}

// ------------------------------------------------------------------ the check

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const text = (v, max) => typeof v === "string" && v.length > 0 && v.length <= max && !/[\u0000-\u001f\u007f]/.test(v);

/** Every string in a value, keys included, with where it is. Stops with a problem when the value is too deep. */
function* strings(value, path, depth) {
  if (depth > MAX_DEPTH) {
    yield { path, tooDeep: true };
    return;
  }
  if (typeof value === "string") yield { path, value };
  else if (Array.isArray(value)) for (let i = 0; i < value.length; i++) yield* strings(value[i], `${path}[${i}]`, depth + 1);
  else if (isObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      yield { path: `${path}.${k}`, value: k, key: true };
      yield* strings(v, `${path}.${k}`, depth + 1);
    }
  }
}

/**
 * Checks a submission. `errors` refuse it; `warnings` are for whoever reviews it; `summary` is what the results table shows.
 * Every sentence is safe to post in public: none repeats anything from the file except names already checked as plain.
 */
export function checkSubmission(bundle) {
  const errors = [];
  const warnings = [];
  const fail = (m) => { errors.push(m); return { errors, warnings, summary: null }; };

  if (!isObject(bundle)) return fail("This is not a results file from LLM-Super-Bench.");
  if (bundle.format !== SUBMISSION_FORMAT) return fail(`This is not a submission file. Make one with SHARE THESE RESULTS on the page, or bun run submit: it is named submission-<time>.json.`);
  if (bundle.version !== SUBMISSION_VERSION) return fail(`This file is version ${Number(bundle.version) || "?"} of the submission format, and this repository reads version ${SUBMISSION_VERSION}. Update the tool, or ask for the repository to be updated.`);
  if (typeof bundle.createdAt !== "string" || !ISO.test(bundle.createdAt)) errors.push("The file does not say when it was made.");
  if (typeof bundle.hardware !== "string" || !PLAIN_NAME.test(bundle.hardware.trim())) errors.push("The hardware name must be 3 to 120 letters, digits and plain punctuation, for example: Mac Studio M3 Ultra, 512 GB.");
  if (bundle.notes !== undefined && !(typeof bundle.notes === "string" && bundle.notes.length <= 500 && !/[\u0000-\u0008\u000b-\u001f\u007f]/.test(bundle.notes))) errors.push("The notes must be text of at most 500 characters.");

  const r = bundle.record;
  if (!isObject(r) || r.format !== RECORD_FORMAT || r.version !== 1) return fail("The file holds no record of a methodology run.");
  if (typeof r.createdAt !== "string" || !ISO.test(r.createdAt)) errors.push("The run does not say when it started.");
  if (!text(r.model, 200)) errors.push("The run does not name the model.");
  if (!text(r.client, 200)) errors.push("The run does not say what computer ran the test.");
  if (!isObject(r.tool) || !text(r.tool.version, 20) || !(r.tool.commit === null || (typeof r.tool.commit === "string" && /^[0-9a-f]{7,40}$/.test(r.tool.commit))) || typeof r.tool.changed !== "boolean") errors.push("The run does not say which version of the tool made it.");
  if (!(r.setup === null || isObject(r.setup))) errors.push("The run's record of the server setup is not readable.");
  if (!Array.isArray(r.plan) || r.plan.length === 0 || r.plan.length > 200 || !r.plan.every((id) => typeof id === "string" && STEP_ID.test(id)) || new Set(r.plan).size !== r.plan.length) return fail("The run's list of steps is not readable.");
  if (!Array.isArray(r.steps) || r.steps.length > r.plan.length) return fail("The run's step results are not readable.");

  const files = bundle.files;
  if (!isObject(files)) return fail("The file holds no results.");
  const wanted = new Set();
  const done = [];
  for (const s of r.steps) {
    if (!isObject(s) || !r.plan.includes(s.id) || !STATUSES.includes(s.status) || !Array.isArray(s.files) || !s.files.every((f) => typeof f === "string") || !(s.busyBefore === null || Number.isFinite(s.busyBefore)) || !Number.isFinite(s.seconds) || !isObject(s.data)) return fail("The run's step results are not readable.");
    if (s.status !== "done") continue;
    done.push(s.id);
    const json = s.files.filter((f) => f.endsWith(".json"));
    if (json.length === 0) errors.push(`${s.id} is marked done but names no result.`);
    for (const f of json) {
      if (!FILE_NAME.test(f)) errors.push(`${s.id} names a result file with an unexpected name.`);
      else if (!Object.hasOwn(files, f)) errors.push(`${s.id}'s result is missing from the file.`);
      else wanted.add(f);
    }
    if (s.busyBefore) warnings.push(`${s.id}: the server was already handling ${s.busyBefore} request(s) when the step started.`);
  }
  if (done.length === 0) errors.push("No step in this run finished, so there is nothing to compare.");
  for (const [name, content] of Object.entries(files)) {
    if (!wanted.has(name)) errors.push("The file holds a result that no finished step names.");
    else if (!isObject(content) || !FILE_FORMATS.includes(content.format)) errors.push(`A result (${name}) is not in a format this tool writes.`);
  }

  // Everything is read as text once: for size, and for anything that says where a machine is or how to get into it.
  const found = new Map();
  for (const s of strings(bundle, "file", 0)) {
    if (s.tooDeep) { errors.push("The file is nested too deeply to be a results file."); break; }
    if (s.value.length > MAX_STRING) { errors.push(`A piece of text in the file is too long (${s.path.slice(0, 80)}).`); continue; }
    for (const what of privateKinds(s.value)) found.set(what, [...(found.get(what) ?? []), s.path]);
  }
  for (const [what, paths] of found) errors.push(`The file holds what looks like ${what} (${paths.length} place${paths.length === 1 ? "" : "s"}, first at ${paths[0].slice(0, 120)}). Make the file with SHARE THESE RESULTS or bun run submit, which masks these, and do not edit it by hand.`);

  if (isObject(r.tool)) {
    if (r.tool.commit === null) warnings.push("The tool was a download, not a Git copy, so the exact version that ran is not known.");
    else if (r.tool.changed) warnings.push("The tool's files had uncommitted changes, so the commit does not fully say what ran.");
  }
  if (r.setup === null) warnings.push("The server did not report its setup.");
  else if (isObject(r.setup) && !r.setup.notes) warnings.push("No launch notes: the server's command line is not recorded, so the run cannot be set up again exactly.");
  const notDone = r.plan.filter((id) => !done.includes(id));
  if (notDone.length > 0) warnings.push(`Asked for but not finished: ${notDone.join(", ")}.`);

  if (errors.length > 0) return { errors, warnings, summary: null };
  const setup = isObject(r.setup) ? r.setup : {};
  const short = (v) => (typeof v === "string" && v !== "" ? v.slice(0, 120) : null);
  return {
    errors,
    warnings,
    summary: {
      hardware: bundle.hardware.trim(),
      model: r.model,
      engine: short(setup.engine),
      quant: short(setup.quant),
      build: short(setup.build),
      tool: r.tool.commit ? r.tool.commit.slice(0, 7) : r.tool.version,
      ranAt: r.createdAt,
      steps: done,
      headline: headlineOf(r, files),
    },
  };
}

/** One number people look for first: how fast it writes for a single user on a short question (step M01), when the run has it. */
export function headlineOf(record, files) {
  for (const s of record.steps) {
    if (s.status !== "done") continue;
    for (const name of s.files) {
      const f = files[name];
      if (!isObject(f) || f.format !== "llm-super-bench-run" || !Array.isArray(f.rows)) continue;
      const rows = f.rows.filter((row) => isObject(row) && row.preset === "short" && (row.text === undefined || row.text === "prose") && isObject(row.speed) && Number.isFinite(row.speed.median));
      const one = rows.find((row) => row.concurrency === 1);
      if (!one) continue;
      const most = rows.filter((row) => isObject(row.throughput) && Number.isFinite(row.throughput.median)).sort((a, b) => b.concurrency - a.concurrency)[0];
      const unit = one.speedUnit === "chunks/sec" ? "chunks/sec" : "tokens/sec";
      return { speed: one.speed.median, unit, ...(most && most.concurrency > 1 ? { streams: most.concurrency, throughput: most.throughput.median } : {}) };
    }
  }
  return null;
}

/** A name as part of a folder or file: lower case letters, digits and dashes only, so it can never leave its folder. */
export function slug(name) {
  const s = String(name).normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/, "");
  return s === "" ? "unnamed" : s;
}
