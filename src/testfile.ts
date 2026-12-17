/**
 * The file the single-purpose tests save (agent conversation, realistic load, JSON output, router overhead, soak).
 *
 * Each test measures something of its own, so instead of teaching the results page about every one, a test says
 * what to show: sentences, charts and tables. The raw measurements go along in `data`, so any number shown can be
 * worked out again. Like a run file it holds no address, host name or folder.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { PROJECT_ROOT } from "./config.ts";
import { baseName } from "./details.ts";
import type { MachineSetup } from "./details.ts";
import { toolInfo } from "./toolinfo.ts";
import type { RaceConfig } from "./types.ts";

export const TEST_FORMAT = "llm-super-bench-test";
export type TestKind = "agent" | "load" | "json" | "router" | "soak";

export interface Point {
  value: number;
  min?: number;
  max?: number;
}

export interface TestChart {
  type: "line" | "bar";
  title: string;
  note: string;
  unit: string;
  digits: number;
  /** Line charts: what the x axis is, and its positions. */
  xTitle?: string;
  xLabels?: string[];
  /** One per machine (or machine and mode). Bars have one point. */
  series: { label: string; points: (Point | null)[] }[];
  /** What the thin line on a bar or point spans, in words. */
  spanNote?: string;
}

export interface TestTable {
  title: string;
  note?: string;
  head: string[];
  rows: (string | number | null)[][];
}

export interface TestFile {
  format: typeof TEST_FORMAT;
  version: 1;
  kind: TestKind;
  title: string;
  createdAt: string;
  complete: boolean;
  tool?: { version: string; commit: string | null };
  settings: Record<string, string | number | boolean>;
  machines: { id: string; label: string; model: string; setup: MachineSetup | null }[];
  summary: string[];
  charts: TestChart[];
  tables: TestTable[];
  data: unknown;
}

export interface TestResult {
  summary: string[];
  charts: TestChart[];
  tables: TestTable[];
  data: unknown;
  complete: boolean;
}

export function buildTestFile(o: {
  kind: TestKind;
  title: string;
  config: RaceConfig;
  laneIds: string[];
  setups: Record<string, MachineSetup>;
  settings: TestFile["settings"];
  result: TestResult;
  tool?: TestFile["tool"];
  now?: Date;
}): TestFile {
  return {
    format: TEST_FORMAT,
    version: 1,
    kind: o.kind,
    title: o.title,
    createdAt: (o.now ?? new Date()).toISOString(),
    complete: o.result.complete,
    ...(o.tool ? { tool: o.tool } : {}),
    settings: o.settings,
    machines: o.laneIds.map((id) => {
      const lane = o.config.lanes[Number(id.replace("lane-", ""))]!;
      return { id, label: lane.label, model: baseName(lane.displayModel ?? lane.model), setup: o.setups[id] ?? null };
    }),
    summary: o.result.summary,
    charts: o.result.charts,
    tables: o.result.tables,
    data: o.result.data,
  };
}

export async function saveTestFile(file: TestFile, dir: string = resolve(PROJECT_ROOT, "results")): Promise<string> {
  const name = `test-${file.kind}-${file.createdAt.replace(/[:.]/g, "-")}.json`;
  await mkdir(dir, { recursive: true });
  await writeFile(resolve(dir, name), JSON.stringify(file, null, 2) + "\n");
  return name;
}

/** Plain aligned columns for the terminal. */
export function textTable(head: string[], rows: (string | number | null)[][]): string {
  const all = [head, ...rows.map((r) => r.map((c) => (c === null ? "-" : String(c))))];
  const widths = head.map((_, c) => Math.max(...all.map((r) => (r[c] ?? "").length)));
  return all.map((r) => r.map((cell, c) => cell.padEnd(widths[c]!)).join("  ").trimEnd()).join("\n");
}

/** Saves the result, then prints its sentences and tables. Returns the exit status. */
export async function finishTest(o: Omit<Parameters<typeof buildTestFile>[0], "tool">): Promise<number> {
  const file = buildTestFile({ ...o, tool: await toolInfo() });
  for (const t of file.tables) console.log(`\n${t.title}\n${textTable(t.head, t.rows)}${t.note ? `\n${t.note}` : ""}`);
  if (file.summary.length > 0) console.log("\n" + file.summary.join("\n"));
  const name = await saveTestFile(file);
  console.log(`\nSaved results/${name}. It is on the results page under SAVED ON THIS SERVER.`);
  return file.complete ? 0 : 1;
}
