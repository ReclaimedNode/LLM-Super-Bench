// Answer-quality files and the single-purpose tests (agent conversation, realistic load, JSON output, router
// overhead, soak) for the results page. No DOM, so it can be tested as plain functions. A file from someone
// else is data: every field is checked and cut here, and escaped where it is drawn.

import { PALETTE, SHAPES, lineChartSvg, rowChartSvg } from "./charts.js";
import { compareAnswers, compareSentence, scoreRange } from "./stats.js";

export const QUALITY_FORMAT = "llm-super-bench-quality";
export const TEST_FORMAT = "llm-super-bench-test";
/** A quality file keeps the start of every answer, so it can be much larger than a run file. */
export const MAX_RESULT_BYTES = 200 * 1024 * 1024;

function text(v, max = 120) {
  return typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max) : "";
}
const finite = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const list = (v, max) => (Array.isArray(v) ? v.slice(0, max) : []);

/** True when the parsed file is one this module reads. */
export function isResultFile(raw) {
  return !!raw && typeof raw === "object" && (raw.format === QUALITY_FORMAT || raw.format === TEST_FORMAT);
}

/** The results inside a submission file as [name, contents], or null when the file is not one. The name says whose machine and which test. */
export function submissionParts(parsed) {
  if (!parsed || typeof parsed !== "object" || parsed.format !== "llm-super-bench-submission" || !parsed.files || typeof parsed.files !== "object") return null;
  const who = typeof parsed.hardware === "string" ? parsed.hardware.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 60) : "";
  return Object.entries(parsed.files).slice(0, 60).map(([name, content]) => [`${who || "Submission"} · ${String(name).replace(/-\d{4}-\d\d-\d\dT.*$/, "").replace(/\.json$/i, "").slice(0, 40)}`, content]);
}

/** Checks a parsed quality or test file and keeps only what the page draws. Never throws. */
export function readResultFile(raw) {
  if (!isResultFile(raw)) return { ok: false, error: "This is not an LLM-Super-Bench results file." };
  if (raw.version !== 1) return { ok: false, error: "This file is from a newer version than this page understands." };
  const file = raw.format === QUALITY_FORMAT ? readQuality(raw) : readTest(raw);
  return file ? { ok: true, file } : { ok: false, error: "No usable results were found in this file." };
}

function readTool(t) {
  return t && typeof t === "object" ? { version: text(t.version, 20), commit: /^[0-9a-f]{7,40}$/i.test(text(t.commit, 40)) ? text(t.commit, 40).toLowerCase() : null } : null;
}

function readCost(c) {
  if (!c || typeof c !== "object") return null;
  return { streams: finite(c.streams), medianTokens: finite(c.medianTokens), tokensPerRight: finite(c.tokensPerRight), secPerRight: finite(c.secPerRight), busySec: finite(c.busySec), tokens: finite(c.tokens) };
}

function readQuality(raw) {
  const b = raw.benchmark && typeof raw.benchmark === "object" ? raw.benchmark : {};
  const s = raw.settings && typeof raw.settings === "object" ? raw.settings : {};
  const options = raw.options && typeof raw.options === "object" ? raw.options : {};
  const machines = list(raw.machines, 24).flatMap((m) => {
    const r = m && typeof m.result === "object" && m.result ? m.result : null;
    const outcomes = list(r?.outcomes, 50000).flatMap((o) =>
      o && typeof o === "object" && (typeof o.key === "string" || typeof o.key === "number")
        ? [{ key: typeof o.key === "string" ? o.key.slice(0, 200) : o.key, strict: o.strict === true, loose: o.loose === true, error: !!o.error }]
        : []);
    const label = text(m?.label, 80);
    if (label === "" || outcomes.length === 0) return [];
    const id = text(m.id, 20);
    const option = (key) => { const v = options[`${key}:${id}`]; return typeof v === "number" ? v : typeof v === "string" ? text(v, 80) : null; };
    const kinds = Object.entries(r.byRule && typeof r.byRule === "object" ? r.byRule : {}).slice(0, 80).flatMap(([name, k]) => {
      const total = finite(k?.total), strict = finite(k?.strict);
      return total === null || strict === null || total <= 0 ? [] : [{ name: text(name, 80), total, strict }];
    });
    return [{
      id, label, model: text(m.model, 120),
      thinking: text(m.thinking, 10) || text(s.thinking, 10) || "auto",
      outcomes, kinds,
      errors: finite(r.errors) ?? 0, truncated: finite(r.truncated) ?? 0, thinkingOnly: finite(r.thinkingOnly) ?? 0,
      cost: readCost(r.cost),
      extra: [
        option("score") !== null ? `tool-eval-bench score ${option("score")}` : null,
        option("passAtK") !== null ? `passed at least once ${option("passAtK")}%` : null,
        option("passHatK") !== null ? `passed every time ${option("passHatK")}%` : null,
        option("medianTurnSec") !== null ? `median turn ${option("medianTurnSec")}s` : null,
        option("medianAgentSec") !== null ? `median task ${option("medianAgentSec")}s` : null,
        option("safetyWarnings") ? `${option("safetyWarnings")} safety warning(s)` : null,
      ].filter(Boolean).join(", "),
    }];
  });
  const id = text(b.id, 30);
  if (machines.length === 0 || id === "") return null;
  return {
    type: "quality",
    benchmark: { id, name: text(b.name, 60) || id, sizes: list(b.sizes, 10).map((x) => text(x, 8)).join(", ") },
    createdAt: text(raw.createdAt, 40),
    maxTokens: finite(s.maxTokens),
    judge: raw.judge && typeof raw.judge === "object" ? text(raw.judge.label, 60) : "",
    tool: readTool(raw.tool),
    machines,
  };
}

function readPoint(p) {
  const value = finite(p?.value);
  return value === null ? null : { value, min: finite(p.min) ?? value, max: finite(p.max) ?? value };
}

function readTest(raw) {
  const charts = list(raw.charts, 24).flatMap((c) => {
    if (!c || typeof c !== "object" || (c.type !== "line" && c.type !== "bar")) return [];
    const xLabels = list(c.xLabels, 400).map((x) => text(String(x), 24));
    const series = list(c.series, 24).flatMap((s) => {
      const label = text(s?.label, 80);
      return label === "" ? [] : [{ label, points: list(s.points, 400).map(readPoint) }];
    });
    if (series.length === 0 || (c.type === "line" && xLabels.length === 0)) return [];
    return [{ type: c.type, title: text(c.title, 100), note: text(c.note, 160), unit: text(c.unit, 40), digits: Math.min(3, Math.max(0, Math.trunc(finite(c.digits) ?? 1))), xTitle: text(c.xTitle, 60), xLabels, series, spanNote: text(c.spanNote, 100) }];
  });
  const tables = list(raw.tables, 12).flatMap((t) => {
    const head = list(t?.head, 20).map((h) => text(h, 60));
    if (head.length === 0) return [];
    const cell = (c) => (typeof c === "number" ? String(c) : text(c, 300));
    return [{ title: text(t.title, 120), note: text(t.note, 400), head, rows: list(t.rows, 500).map((r) => list(r, 20).map(cell)) }];
  });
  if (charts.length === 0 && tables.length === 0) return null;
  const settings = raw.settings && typeof raw.settings === "object" ? raw.settings : {};
  return {
    type: "test",
    kind: text(raw.kind, 20),
    title: text(raw.title, 80) || text(raw.kind, 20),
    createdAt: text(raw.createdAt, 40),
    complete: raw.complete !== false,
    tool: readTool(raw.tool),
    settings: Object.entries(settings).slice(0, 20).map(([k, v]) => `${text(k, 40)} ${text(String(v), 80)}`).join(", "),
    machines: list(raw.machines, 24).map((m) => `${text(m?.label, 60)} (${[text(m?.model, 120), text(m?.setup?.engine, 40), text(m?.setup?.quant, 30)].filter(Boolean).join(", ")})`),
    summary: list(raw.summary, 40).map((x) => text(x, 600)).filter(Boolean),
    charts, tables,
  };
}

const pct = (x) => `${(x * 100).toFixed(1)}%`;
const whole = (x) => (x === null || x === undefined ? "" : Math.round(x).toLocaleString("en-US"));

/**
 * What to draw, as plain groups: { title, notes, figures: [{ title, svg }], tables: [{ title, head, rows, note, folded }] }.
 * Quality files of the same test are drawn together, so runs made on different days can be compared; every other
 * test is its own group. `sources` is [{ name, file }].
 */
export function resultGroups(sources) {
  const tests = new Map();
  for (const s of sources) if (s.file.type === "quality") {
    const key = `${s.file.benchmark.id} ${s.file.benchmark.sizes}`;
    tests.set(key, [...(tests.get(key) ?? []), s]);
  }
  return [...[...tests.values()].map(qualityGroup), ...sources.filter((s) => s.file.type === "test").map(testGroup)];
}

function qualityGroup(sources) {
  const id = sources[0].file.benchmark.id;
  const all = sources.flatMap((s) => s.file.machines.map((m) => ({ ...m, source: s.name, file: s.file })));
  const count = new Map();
  for (const m of all) count.set(m.label, (count.get(m.label) ?? 0) + 1);
  all.forEach((m, i) => {
    m.display = count.get(m.label) > 1 ? `${m.label} (${m.source})` : m.label;
    m.color = PALETTE[i % PALETTE.length];
    m.range = scoreRange(id, m.outcomes);
  });
  const name = sources[0].file.benchmark.name;
  const notes = [
    "The line on a score is its 95% range: where it would probably land with other questions of the same kind. Two scores whose ranges overlap may still differ; the sentences below compare them question by question, which is the surer test.",
  ];
  if (new Set(all.map((m) => m.range.questions)).size > 1) notes.push("These files did not all ask the same number of questions. The comparisons use only the questions both were asked.");
  if (new Set(all.map((m) => m.file.maxTokens)).size > 1) notes.push("The reply limit differed between these files, which can change a score.");
  if (all.some((m) => m.file.judge)) notes.push(`Graded by a second model: ${[...new Set(all.map((m) => m.file.judge).filter(Boolean))].join(", ")}.`);

  const figures = [{
    title: `${name} score`,
    svg: rowChartSvg({ title: `${name}: share right`, note: "Higher is better.", unit: "%", top: 100, spanNote: "line shows the 95% range",
      bars: all.map((m) => ({ label: m.display, color: m.color, value: m.range.score * 100, min: m.range.low * 100, max: m.range.high * 100 })) }),
  }];
  const costChart = (key, title, unit, note, digits) => {
    if (!all.some((m) => m.cost?.[key] != null)) return;
    figures.push({ title: `${name} ${title.toLowerCase()}`, svg: rowChartSvg({ title: `${name}: ${title.toLowerCase()}`, note, unit, digits, bars: all.map((m) => ({ label: m.display, color: m.color, value: m.cost?.[key] ?? null })) }) });
  };
  costChart("tokensPerRight", "Tokens per right answer", "tokens", "Every token written, thinking and wrong answers included, per right answer. Lower is better.", 0);
  costChart("secPerRight", "Seconds per right answer", "seconds", "Time answering, wrong answers included, per right answer. Lower is better.", 1);
  const streams = new Set(all.map((m) => m.cost?.streams).filter((x) => x != null));
  if (streams.size > 1) notes.push("These runs asked different numbers of questions at once, so their seconds do not compare.");

  const sentences = [];
  for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) {
    sentences.push(compareSentence(all[i].display, all[j].display, compareAnswers(id, all[i].outcomes, all[j].outcomes)));
  }
  const extra = all.some((m) => m.extra);
  const tables = [{
    title: "SCORES AND COST",
    head: ["MACHINE", "FROM", "MODEL", "THINKING", "REPLY LIMIT", "QUESTIONS", "RIGHT", "95% RANGE", "NO REPLY", "CUT OFF", "TOKENS PER ANSWER", "TOKENS PER RIGHT", "SECONDS PER RIGHT", ...(extra ? ["ALSO"] : [])],
    rows: all.map((m) => [m.display, m.source, m.model, m.thinking, m.file.maxTokens ? String(m.file.maxTokens) : "", String(m.range.questions), pct(m.range.score), `${pct(m.range.low)} to ${pct(m.range.high)}`, String(m.errors), String(m.truncated), whole(m.cost?.medianTokens), whole(m.cost?.tokensPerRight), m.cost?.secPerRight != null ? m.cost.secPerRight.toFixed(1) : "", ...(extra ? [m.extra] : [])]),
  }];
  const kinds = [...new Set(all.flatMap((m) => m.kinds.map((k) => k.name)))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  if (kinds.length > 1) {
    tables.push({
      title: "BY KIND OF QUESTION", folded: true,
      head: ["KIND", ...all.map((m) => m.display)],
      rows: kinds.map((k) => [k, ...all.map((m) => { const e = m.kinds.find((x) => x.name === k); return e ? `${pct(e.strict / e.total)} (${e.strict}/${e.total})` : ""; })]),
    });
  }
  return { title: `ANSWER QUALITY · ${name}${sources[0].file.benchmark.sizes ? ` · ${sources[0].file.benchmark.sizes}` : ""}`, notes, sentences: sentences.slice(0, 28), figures, tables };
}

function testGroup(s) {
  const f = s.file;
  const labels = [...new Set(f.charts.flatMap((c) => c.series.map((x) => x.label)))];
  const color = (label) => PALETTE[labels.indexOf(label) % PALETTE.length];
  return {
    title: `${f.title.toUpperCase()} · ${s.name}`,
    notes: [f.complete ? "" : "This test was stopped before it finished, so it covers only part of what was asked.", f.machines.length > 0 ? `Machines: ${f.machines.join("; ")}.` : "", f.settings ? `Settings: ${f.settings}.` : ""].filter(Boolean),
    sentences: f.summary,
    figures: f.charts.map((c) => ({
      title: c.title,
      svg: c.type === "line"
        ? lineChartSvg({ top: c.unit.startsWith("%") ? 100 : null, title: c.title, note: c.note, unit: c.unit, digits: c.digits, xTitle: c.xTitle, xLabels: c.xLabels, lines: c.series.map((x) => ({ label: x.label, color: color(x.label), shape: SHAPES[labels.indexOf(x.label) % SHAPES.length], points: c.xLabels.map((_, i) => x.points[i] ?? null) })) })
        : rowChartSvg({ top: c.unit.startsWith("%") ? 100 : null, title: c.title, note: c.note, unit: c.unit, digits: c.digits, spanNote: c.spanNote, bars: c.series.map((x) => ({ label: x.label, color: color(x.label), value: x.points[0]?.value ?? null, min: x.points[0]?.min, max: x.points[0]?.max })) }),
    })),
    tables: f.tables,
  };
}
