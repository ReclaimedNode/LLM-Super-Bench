/**
 * The one local server. Serves the page from disk and streams a race to it.
 *
 * Every asset is local: no CDN, no web font, no analytics, no telemetry. The
 * outbound calls this process makes are to the lane URLs in the config, and one
 * anonymous request a day to GitHub asking whether a newer version exists (see
 * update.ts; LLM_SUPER_BENCH_NO_UPDATE_CHECK=1 turns it off).
 */

import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { CONFIG_PATH, EXAMPLE_CONFIG_PATH, PROJECT_ROOT, loadConfig, loadPromptSource } from "./config.ts";
import { Jobs, QUESTION_SETS, listSets, questionsHere, readSet, setPath, sshHelp } from "./jobs.ts";
import { RECORD_FORMAT, loadSteps } from "./methodology.ts";
import { readdir } from "node:fs/promises";
import { basename } from "node:path";
import { readLanesState, withServedModels } from "./lanes.ts";
import { PRESETS, PRESET_IDS, targetCharsFor } from "./prompt.ts";
import { passwordOk } from "./auth.ts";
import { makeUpdateChecker } from "./update.ts";
import { MAX_REQUEST_BYTES, makeThrottle, sameOriginOk, withSecurityHeaders } from "./guard.ts";
import { applyEdit, checkMachine, parseEditedLanes } from "./editor.ts";
import { differences, probeDetails } from "./details.ts";
import { setupFor } from "./asked.ts";
import { listResults, listRuns, readResultText, readRunText, saveRun } from "./runstore.ts";
import { toolInfo } from "./toolinfo.ts";
import { UNKNOWN_CAPACITY, presetFit, probeCapacity, streamLimit } from "./capacity.ts";
import type { LaneCapacity } from "./capacity.ts";
import { runRace } from "./race.ts";
import { parseRaceRequest } from "./request.ts";
import { concurrencyOptions } from "./streams.ts";
import { REPLY_LENGTHS, TEMPERATURES, applySettings, parseSettings, samplingOf, samplingWarning } from "./settings.ts";
import { buildRunFile, hasFinishedRun, raceRows } from "./runfile.ts";
import type { RunFile } from "./runfile.ts";
import { watchMemory } from "./memory.ts";
import { parseSweepRequest, runSweep } from "./sweep.ts";
import type { SweepEvent } from "./sweep.ts";
import { SUBMISSION_NAME, prepare as prepareSubmission } from "./submit.ts";
import type { RaceEvent } from "./types.ts";

const PUBLIC_DIR = resolve(PROJECT_ROOT, "public");

const STATIC_FILES: Record<string, { file: string; type: string }> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/index.html": { file: "index.html", type: "text/html; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/style.css": { file: "style.css", type: "text/css; charset=utf-8" },
  "/results.html": { file: "results.html", type: "text/html; charset=utf-8" },
  "/results.js": { file: "results.js", type: "text/javascript; charset=utf-8" },
  "/charts.js": { file: "charts.js", type: "text/javascript; charset=utf-8" },
  "/stats.js": { file: "stats.js", type: "text/javascript; charset=utf-8" },
  "/more-results.js": { file: "more-results.js", type: "text/javascript; charset=utf-8" },
  "/tools.js": { file: "tools.js", type: "text/javascript; charset=utf-8" },
  "/results.css": { file: "results.css", type: "text/css; charset=utf-8" },
};

const loaded = await loadConfig();
// The machines can be changed from the page, so these are read at each request
// and never captured: `config` and `laneIds` are replaced when a change is saved.
let config = loaded.config;
let usedExample = loaded.usedExample;
/** The machine set in use. The page can switch to another race.config.<name>.json, and every save goes to this one. */
let configPath = loaded.usedExample ? CONFIG_PATH : loaded.path;
const maxConcurrency = config.maxConcurrency ?? 16;
let laneIds = config.lanes.map((_, i) => `lane-${i}`);

// Read the prompt source once at boot so a race never waits on disk.
let sourceText = "";
let sourceError: string | null = null;
try {
  sourceText = await loadPromptSource(config);
} catch (err) {
  sourceError = err instanceof Error ? err.message : String(err);
}

function sse(event: RaceEvent | SweepEvent): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

let raceInFlight = false;
/** Aborted by STOP. Only set while a race or sweep is running. */
let currentRun: AbortController | null = null;

/**
 * Optional password for the whole page, from RACE_PASSWORD (or `password` in the
 * config). The page has no accounts: with this set the browser asks once, for any
 * user name and this password. It is a lock on a shared LAN, not a substitute
 * for keeping the port off the internet.
 */
const password = (process.env.RACE_PASSWORD ?? config.password ?? "").trim();

/**
 * `bun start` with no password: the page answers this computer only, so it may change machines and settings and
 * start the long jobs. Anything that came from another computer cannot reach it, and a request that names another
 * host (another site's page pointed at this port by a trick of DNS) is refused.
 */
const localOnly = password === "" && process.env.LSB_LOCAL === "1";
/** Whether the page may change machines and settings and start jobs. */
const canChange = password !== "" || localOnly;
const NEEDS_PASSWORD = "This needs a password, because it lets the page make this server ask any address on the network. Start it with bun start (this computer only), or with RACE_PASSWORD=... and reload.";

const jobs = new Jobs();

/**
 * Runs one job that talks to the page over an event stream, and holds the one
 * race lock for as long as it runs. `isOpen` turns false when the page goes away.
 */
function eventStream(
  job: (emit: (e: RaceEvent | SweepEvent) => void, isOpen: () => boolean, signal: AbortSignal) => Promise<void>,
): Response {
  raceInFlight = true;
  // Named apart from the stream's own `controller` below, which would shadow it.
  const stopper = new AbortController();
  currentRun = stopper;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const encoder = new TextEncoder();
      let open = true;
      const emit = (event: RaceEvent | SweepEvent) => {
        if (!open) return;
        try {
          controller.enqueue(encoder.encode(sse(event)));
        } catch {
          open = false;
        }
      };
      try {
        await job(emit, () => open, stopper.signal);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        emit({ type: "lane-error", laneId: "race", message, elapsedSec: 0 });
      } finally {
        raceInFlight = false;
        if (currentRun === stopper) currentRun = null;
        open = false;
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      }
    },
    cancel() {
      // The page went away. The job notices through isOpen and stops between races.
    },
  });
  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" },
  });
}

/** The latest finished race or sweep, for the results page. Also saved to results/ as it finishes. */
let lastRun: RunFile | null = null;

async function keepRun(file: RunFile): Promise<void> {
  if (!hasFinishedRun(file)) return;
  lastRun = file;
  await saveRun(file); // the page still has it in memory if this cannot write
}

const throttle = makeThrottle();
const tool = await toolInfo();
const updates = makeUpdateChecker();

export const server = Bun.serve({
  port: config.port,
  ...(localOnly ? { hostname: "127.0.0.1" } : {}),
  idleTimeout: 255, // seconds; a 32K race on slow hardware outlives the default
  maxRequestBodySize: MAX_REQUEST_BYTES,
  async fetch(req, srv) {
    return withSecurityHeaders(await handle(req, srv.requestIP(req)?.address ?? "unknown"));
  },
});

async function handle(req: Request, client: string): Promise<Response> {
  {
    const url = new URL(req.url);

    if (localOnly && !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(req.headers.get("host") ?? "")) {
      return new Response("This page answers this computer only. Open it as http://localhost.", { status: 403 });
    }

    // Another website must not be able to act through the visitor's saved password.
    if (!sameOriginOk(req.method, req.headers)) {
      return Response.json({ error: "This request came from another site, so it was refused." }, { status: 403 });
    }

    const wait = throttle.waitSec(client);
    if (wait > 0) {
      return new Response(`Too many wrong passwords. Try again in ${wait} seconds.`, { status: 429, headers: { "Retry-After": String(wait) } });
    }
    if (!passwordOk(req.headers.get("authorization"), password)) {
      // Asking for the password (no header yet) is normal; only a wrong one counts.
      if (req.headers.get("authorization")) throttle.failed(client);
      return new Response("This page needs the password.", {
        status: 401,
        headers: { "WWW-Authenticate": 'Basic realm="LLM-Super-Bench", charset="UTF-8"' },
      });
    }
    if (password !== "") throttle.passed(client);

    const stat = STATIC_FILES[url.pathname];
    if (stat && req.method === "GET") {
      const file = Bun.file(resolve(PUBLIC_DIR, stat.file));
      if (!(await file.exists())) return new Response("missing asset", { status: 500 });
      return new Response(file, {
        headers: { "Content-Type": stat.type, "Cache-Control": "no-store" },
      });
    }

    if (url.pathname === "/api/config" && req.method === "GET") {
      // Read on every load rather than once at boot, because that is what makes
      // `lanes down`, `lanes up --model 14b`, reload change the lane headers
      // with this server left running the whole time.
      const served = withServedModels(config, await readLanesState());
      return Response.json({
        // Base URLs are deliberately absent: they are hostnames, and this page
        // gets filmed.
        lanes: served.lanes.map((l, i) => ({
          laneId: `lane-${i}`,
          label: l.label,
          displayModel: l.displayModel ?? l.model,
        })),
        presets: PRESET_IDS.map((id) => ({
          id,
          label: PRESETS[id].label,
          targetTokens: PRESETS[id].targetTokens,
          targetChars: targetCharsFor(id, config.charsPerToken),
        })),
        // The streams-per-machine buttons. 1 is an ordinary race.
        concurrencyOptions: concurrencyOptions(maxConcurrency),
        maxTokens: config.maxTokens,
        thinking: config.thinking ?? "auto",
        replyLengths: REPLY_LENGTHS,
        // How every machine is asked to sample, and the temperature buttons.
        ...samplingOf(config),
        temperatures: TEMPERATURES,
        samplingWarning: samplingWarning(samplingOf(config)),
        charsPerToken: config.charsPerToken,
        promptFile: config.promptFile,
        usingExampleConfig: usedExample,
        // Changing machines from the page needs the password, because it lets the
        // page make this server ask any address on the network.
        editable: canChange,
        set: basename(configPath),
        sourceError,
      });
    }

    // Asked of the machines themselves, every time, because the server on the
    // other end can be restarted with a different slot count between races.
    // `?lanes=lane-0,lane-1` is the set that would race together.
    if (url.pathname === "/api/capacity" && req.method === "GET") {
      const asked = url.searchParams.get("lanes");
      const wanted = asked === null || asked === "" ? laneIds : asked.split(",").map((s) => s.trim());
      const unknown = wanted.filter((id) => !laneIds.includes(id));
      if (unknown.length > 0) {
        return Response.json({ error: `Unknown machine: ${unknown.map((u) => JSON.stringify(u)).join(", ")}.` }, { status: 400 });
      }
      const picked = config.lanes
        .map((lane, i) => ({ laneId: `lane-${i}`, lane }))
        .filter(({ laneId }) => wanted.includes(laneId));
      const found = await Promise.all(picked.map(({ lane }) => probeCapacity(lane)));
      return Response.json({
        // Base URLs stay out of it, like everywhere else the browser looks.
        lanes: picked.map(({ laneId, lane }, i) => ({
          laneId,
          label: lane.label,
          slots: found[i]!.slots,
          contextTokens: found[i]!.contextTokens,
          source: found[i]!.source,
        })),
        selection: streamLimit(found, maxConcurrency),
        // Prompt sizes a machine's reported context looks too small for.
        presetFit: presetFit(
          picked.map(({ lane }, i) => ({ label: lane.label, contextTokens: found[i]!.contextTokens })),
          PRESET_IDS.map((id) => ({ id, targetTokens: PRESETS[id].targetTokens })),
          config.maxTokens,
        ),
      });
    }

    // STOP: cuts off every request in the race or sweep that is running. The
    // machines see their connections close and stop generating.
    if (url.pathname === "/api/stop" && req.method === "POST") {
      if (!currentRun || currentRun.signal.aborted) {
        return Response.json({ error: "Nothing is running." }, { status: 409 });
      }
      currentRun.abort();
      return Response.json({ ok: true });
    }

    // ---- reply length, thinking and sampling, for every machine (needs the password)
    if (url.pathname === "/api/settings" && req.method === "POST") {
      if (!canChange) return Response.json({ error: NEEDS_PASSWORD }, { status: 403 });
      if (raceInFlight) {
        return Response.json({ error: "A race is running. Change this after it finishes." }, { status: 409 });
      }
      const parsed = parseSettings(await req.json().catch(() => ({})));
      if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 });
      // On the built-in example config nothing is written, so a settings click cannot create a config of mock machines.
      const result = await applySettings({ config, change: parsed.change, writePath: usedExample ? undefined : configPath });
      if (!result.ok) return Response.json({ error: result.error }, { status: 400 });
      config = result.config;
      return Response.json({
        ok: true,
        maxTokens: config.maxTokens,
        thinking: config.thinking ?? "auto",
        ...samplingOf(config),
        samplingWarning: samplingWarning(samplingOf(config)),
        saved: !usedExample,
      });
    }

    // ---- changing which machines are tested (needs the password)
    if (url.pathname.startsWith("/api/lanes")) {
      if (!canChange) return Response.json({ error: NEEDS_PASSWORD }, { status: 403 });

      if (url.pathname === "/api/lanes-config" && req.method === "GET") {
        return Response.json({
          lanes: config.lanes.map((l) => ({ label: l.label, baseUrl: l.baseUrl, notes: l.notes ?? "", engine: l.engine ?? "", quant: l.quant ?? "", watts: l.watts ?? null, slots: l.slots ?? null })),
          minMachines: 1,
          maxMachines: 4,
        });
      }

      if (url.pathname === "/api/lanes/check" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as { baseUrl?: unknown };
        return Response.json(await checkMachine(body.baseUrl));
      }

      if (url.pathname === "/api/lanes/save" && req.method === "POST") {
        if (raceInFlight) {
          return Response.json({ error: "A race is running. Save after it finishes." }, { status: 409 });
        }
        const parsed = parseEditedLanes(await req.json().catch(() => ({})));
        if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 });

        // Held while the machines are asked, so a race cannot start on half a change.
        raceInFlight = true;
        try {
          const result = await applyEdit({ config, edited: parsed.lanes, writePath: configPath });
          if (!result.ok) return Response.json({ error: result.problems.join(" ") , problems: result.problems }, { status: 400 });
          config = result.config;
          laneIds = config.lanes.map((_, i) => `lane-${i}`);
          usedExample = false;
          return Response.json({ ok: true, lanes: config.lanes.length });
        } finally {
          raceInFlight = false;
        }
      }
    }

    // Whether the repository has a newer version. Asked of GitHub at most once a day, and only ever told.
    if (url.pathname === "/api/update" && req.method === "GET") {
      return Response.json(await updates.status(), { headers: { "Cache-Control": "no-store" } });
    }

    // Runs saved in results/, newest first, and one of them by name. Only names that look like a saved run's are served.
    if (url.pathname === "/api/runs" && req.method === "GET") {
      return Response.json({ runs: await listRuns(), results: await listResults() }, { headers: { "Cache-Control": "no-store" } });
    }
    if (url.pathname.startsWith("/api/runs/") && req.method === "GET") {
      let wanted = "";
      try {
        wanted = decodeURIComponent(url.pathname.slice("/api/runs/".length)).slice(0, 80);
      } catch {
        /* a broken escape is just a name that matches nothing */
      }
      const text = (await readRunText(wanted)) ?? (await readResultText(wanted));
      if (text === null) return Response.json({ error: "No such saved run." }, { status: 404 });
      return new Response(text, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    }

    // The latest finished race or sweep, as the file the results page draws and people can share.
    if (url.pathname === "/api/last-run" && req.method === "GET") {
      if (!lastRun) return Response.json({ error: "Nothing has finished yet. Run a race or a sweep first." }, { status: 404 });
      return Response.json(lastRun, { headers: { "Cache-Control": "no-store" } });
    }

    // What each machine says about itself, and where two machines are set up differently.
    if (url.pathname === "/api/machines" && req.method === "GET") {
      const asked = url.searchParams.get("lanes");
      const wanted = asked === null || asked === "" ? laneIds : asked.split(",").map((s) => s.trim());
      const unknown = wanted.filter((id) => !laneIds.includes(id));
      if (unknown.length > 0) {
        return Response.json({ error: `Unknown machine: ${unknown.map((u) => JSON.stringify(u)).join(", ")}.` }, { status: 400 });
      }
      const served = withServedModels(config, await readLanesState());
      const picked = served.lanes
        .map((lane, i) => ({ laneId: `lane-${i}`, lane }))
        .filter(({ laneId }) => wanted.includes(laneId));
      const machines = await Promise.all(picked.map(({ lane, laneId }) => probeDetails(lane, laneId)));
      return Response.json({ machines, differences: differences(machines) });
    }

    if (url.pathname.startsWith("/api/tools")) return handleTools(req, url);

    if ((url.pathname === "/api/race" || url.pathname === "/api/sweep") && req.method === "POST" && jobs.running()) {
      return Response.json({ error: `${jobs.status()!.title} is running on the machines. Wait for it, or stop it under TESTS.` }, { status: 409 });
    }

    if (url.pathname === "/api/race" && req.method === "POST") {
      if (raceInFlight) {
        return Response.json({ error: "A race is already running." }, { status: 409 });
      }
      const parsed = parseRaceRequest(await req.json().catch(() => ({})), { laneIds, maxConcurrency });
      if (!parsed.ok) {
        return Response.json({ error: parsed.error }, { status: 400 });
      }
      const { preset, laneIds: racingLaneIds, concurrency } = parsed.request;
      if (preset !== "short" && sourceError) {
        return Response.json({ error: sourceError }, { status: 400 });
      }

      // Taken before the first await below, so two clicks cannot both get past
      // the check above while this one is still asking the machines.
      raceInFlight = true;
      let raceConfig: typeof config;
      let asked: Awaited<ReturnType<typeof setupFor>>;
      try {
        // The same record the page read, so the name in the lane header, the id
        // preflight checks for, and the model the request asks for are one fact.
        raceConfig = withServedModels(config, await readLanesState());
        // Asked again now, not trusted from when the page loaded.
        asked = await setupFor(raceConfig, racingLaneIds);
      } catch (err) {
        raceInFlight = false;
        throw err;
      }

      return eventStream(async (emit, _isOpen, signal) => {
        await runRace({
          signal,
          config: raceConfig,
          preset,
          sourceText,
          emit: (event) => {
            if (event.type === "race-done") {
              void keepRun(
                buildRunFile({
                  kind: "race",
                  rows: raceRows(preset, concurrency, event.results),
                  lanes: raceConfig.lanes.map((l, i) => ({ laneId: `lane-${i}`, label: l.label, displayModel: l.displayModel, model: l.model, ...(l.watts !== undefined ? { watts: l.watts } : {}) })),
                  setups: asked.setups,
                  maxTokens: raceConfig.maxTokens,
                  thinking: raceConfig.thinking,
                  sampling: samplingOf(raceConfig),
                  tool,
                }),
              );
            }
            emit(event);
          },
          laneIds: racingLaneIds,
          concurrency,
          laneSlots: concurrency > 1 ? asked.slots : {},
          laneSetups: asked.setups,
        });
      });
    }

    if (url.pathname === "/api/sweep" && req.method === "POST") {
      if (raceInFlight) {
        return Response.json({ error: "A race is already running." }, { status: 409 });
      }
      const parsed = parseSweepRequest(await req.json().catch(() => ({})), { laneIds, maxConcurrency });
      if (!parsed.ok) {
        return Response.json({ error: parsed.error }, { status: 400 });
      }
      const request = parsed.request;
      if (request.presets.some((p) => p !== "short") && sourceError) {
        return Response.json({ error: sourceError }, { status: 400 });
      }

      raceInFlight = true;
      let raceConfig: typeof config;
      let asked: Awaited<ReturnType<typeof setupFor>>;
      try {
        raceConfig = withServedModels(config, await readLanesState());
        asked = await setupFor(raceConfig, request.laneIds);
      } catch (err) {
        raceInFlight = false;
        throw err;
      }

      return eventStream(async (emit, isOpen, signal) => {
        // Started here and stopped in the finally below, so a sweep that throws cannot leave a sampler running.
        const memory = request.memory ? watchMemory(raceConfig.lanes, request.laneIds) : undefined;
        try {
        const done = await runSweep({
          ...(memory ? { memory } : {}),
          signal,
          config: raceConfig,
          sourceText,
          request,
          laneSlots: Math.max(...request.concurrencies) > 1 ? asked.slots : {},
          laneSetups: asked.setups,
          shouldStop: () => !isOpen(),
          // The table also goes to disk, so a sweep left running overnight is still there in the morning.
          emit: (event) => {
            if (event.type !== "sweep-done") return emit(event);
            const stamp = new Date().toISOString().replace(/[:.]/g, "-");
            const savedAs = `results/sweep-${stamp}.csv`;
            mkdir(resolve(PROJECT_ROOT, "results"), { recursive: true })
              .then(() => writeFile(resolve(PROJECT_ROOT, savedAs), event.csv))
              .catch(() => {});
            void keepRun(
              buildRunFile({
                kind: "sweep",
                rows: event.rows,
                lanes: raceConfig.lanes.map((l, i) => ({ laneId: `lane-${i}`, label: l.label, displayModel: l.displayModel, model: l.model, ...(l.watts !== undefined ? { watts: l.watts } : {}) })),
                setups: asked.setups,
                maxTokens: raceConfig.maxTokens,
                thinking: raceConfig.thinking,
                sampling: samplingOf(raceConfig),
                tool,
                complete: event.complete,
                fixedLength: request.fixedLength,
              }),
            );
            emit({ ...event, savedAs } as SweepEvent);
          },
        });
        void done;
        } finally {
          memory?.stop();
        }
      });
    }

    return new Response("not found", { status: 404 });
  }
}

/** The TESTS panel: the methodology, downloads, updates and switching machine sets, all as jobs. */
async function handleTools(req: Request, url: URL): Promise<Response> {
  if (url.pathname === "/api/tools" && req.method === "GET") {
    const steps = await loadSteps();
    const records = (await readdir(resolve(PROJECT_ROOT, "results")).catch(() => [] as string[])).filter((n) => /^methodology-.+\.json$/.test(n)).sort().reverse().slice(0, 40);
    const read = await Promise.all(records.map(async (name) => {
      const r = (await Bun.file(resolve(PROJECT_ROOT, "results", name)).json().catch(() => null)) as { format?: string; createdAt?: string; machine?: string; plan?: string[]; steps?: { id: string; status: string }[] } | null;
      if (!r || r.format !== RECORD_FORMAT) return null;
      const done = (r.plan ?? []).filter((id) => r.steps?.find((s) => s.id === id)?.status === "done").length;
      return { name, createdAt: r.createdAt, machine: r.machine, plan: r.plan, done, total: r.plan?.length ?? 0 };
    }));
    return Response.json({
      canChange,
      platform: process.platform,
      set: basename(configPath),
      sets: listSets(),
      machines: config.lanes.map((l) => l.label),
      steps: steps.steps.map(({ id, name, question, core, needs }) => ({ id, name, question, core, needs })),
      questions: questionsHere(),
      records: read.filter(Boolean),
      job: jobs.status(),
      busy: raceInFlight,
    }, { headers: { "Cache-Control": "no-store" } });
  }
  if (url.pathname === "/api/tools/job" && req.method === "GET") {
    return Response.json({ job: jobs.status() }, { headers: { "Cache-Control": "no-store" } });
  }
  // A prepared submission, to save from the browser: the page may be open on another computer than the one that holds results/.
  if (url.pathname.startsWith("/api/tools/submission/") && req.method === "GET") {
    const name = url.pathname.slice("/api/tools/submission/".length);
    const file = SUBMISSION_NAME.test(name) ? Bun.file(resolve(PROJECT_ROOT, "results", name)) : null;
    if (!file || !(await file.exists())) return new Response("not found", { status: 404 });
    return new Response(file, { headers: { "Content-Type": "application/json", "Content-Disposition": `attachment; filename="${name}"`, "Cache-Control": "no-store" } });
  }
  if (req.method !== "POST") return new Response("not found", { status: 404 });
  if (!canChange) return Response.json({ error: NEEDS_PASSWORD }, { status: 403 });
  const body = ((await req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
  const text = (v: unknown, max = 80) => (typeof v === "string" && v.length <= max && !/[\u0000-\u001f]/.test(v) ? v : null);
  const machine = text(body.machine);
  const known = (name: string | null) => name !== null && config.lanes.some((l) => l.label === name);

  if (url.pathname === "/api/tools/stop") return Response.json({ ok: jobs.stop() });

  // Nothing is sent anywhere: this writes results/submission-<time>.json and says what is in it.
  if (url.pathname === "/api/tools/submit") {
    const record = text(body.record, 120);
    const hardware = text(body.hardware, 120);
    const notes = body.notes === undefined || body.notes === "" ? undefined : typeof body.notes === "string" && body.notes.length <= 500 ? body.notes : null;
    if (record === null) return Response.json({ error: "Pick a run to share." }, { status: 400 });
    if (hardware === null || hardware.trim().length < 3) return Response.json({ error: "Say what the machine is, for example: Mac Studio M3 Ultra, 512 GB." }, { status: 400 });
    if (notes === null) return Response.json({ error: "The notes can be at most 500 characters." }, { status: 400 });
    const launchNotes = body.launchNotes === undefined || body.launchNotes === "" ? undefined : typeof body.launchNotes === "string" && body.launchNotes.length <= 2000 && !/[\u0000-\u0008\u000b-\u001f]/.test(body.launchNotes) ? body.launchNotes : null;
    if (launchNotes === null) return Response.json({ error: "The launch notes can be at most 2000 characters." }, { status: 400 });
    const p = await prepareSubmission({ record, hardware, notes, launchNotes });
    return Response.json({ ok: p.ok, name: p.name, bytes: p.bytes, url: p.url, lines: p.lines });
  }

  if (url.pathname === "/api/tools/ssh") {
    const lane = config.lanes.find((l) => l.label === machine);
    if (!lane) return Response.json({ error: "Pick a machine." }, { status: 400 });
    return Response.json(sshHelp(lane));
  }

  if (url.pathname === "/api/tools/set") {
    if (raceInFlight || jobs.running()) return Response.json({ error: "Something is running. Switch sets after it finishes." }, { status: 409 });
    const path = setPath(body.file);
    const next = path ? readSet(path) : null;
    if (!path || !next) return Response.json({ error: "That machine set could not be read." }, { status: 400 });
    config = next;
    configPath = path;
    usedExample = false;
    laneIds = config.lanes.map((_, i) => `lane-${i}`);
    try {
      sourceText = await loadPromptSource(config);
      sourceError = null;
    } catch (err) {
      sourceError = err instanceof Error ? err.message : String(err);
    }
    return Response.json({ ok: true });
  }

  if (url.pathname !== "/api/tools/start") return new Response("not found", { status: 404 });
  if (raceInFlight) return Response.json({ error: "A race or sweep is running. Start this after it finishes." }, { status: 409 });
  const env = { RACE_CONFIG: configPath };
  const action = body.action;
  let started: ReturnType<Jobs["start"]>;
  if (action === "check" || action === "run") {
    if (!known(machine)) return Response.json({ error: "Pick a machine." }, { status: 400 });
    const ids = Array.isArray(body.steps) ? body.steps.filter((s): s is string => typeof s === "string" && /^M\d{2,3}$/.test(s)) : [];
    if (ids.length === 0) return Response.json({ error: "Pick at least one step." }, { status: 400 });
    const router = text(body.router);
    const routerModel = text(body.routerModel, 200);
    if (router !== null && router !== "" && !known(router)) return Response.json({ error: "Pick the router from the machines." }, { status: 400 });
    const args = ["methodology", action, "--machine", machine!, "--steps", ids.join(","), ...(router ? ["--router", router] : []), ...(router && routerModel ? ["--router-model", routerModel] : [])];
    started = jobs.start(action, `${action === "check" ? "Checking" : "Running"} ${ids.join(", ")} on ${machine}`, args, env);
  } else if (action === "resume") {
    const record = text(body.record, 120);
    if (record !== null && !/^methodology-[\w-]+\.json$/.test(record)) return Response.json({ error: "No such run." }, { status: 400 });
    started = jobs.start("resume", "Finishing a stopped run", ["methodology", "resume", ...(record ? [resolve(PROJECT_ROOT, "results", record)] : [])], env);
  } else if (action === "compare") {
    const pair = [text(body.a, 120), text(body.b, 120)];
    if (pair.some((p) => p === null || !/^methodology-[\w-]+\.json$/.test(p))) return Response.json({ error: "Pick two runs to compare." }, { status: 400 });
    started = jobs.start("compare", "Comparing two runs", ["methodology", "compare", ...pair.map((p) => resolve(PROJECT_ROOT, "results", p!))], env);
  } else if (action === "fetch") {
    const suite = body.suite;
    if (typeof suite !== "string" || !(QUESTION_SETS as readonly string[]).includes(suite)) return Response.json({ error: "Unknown question set." }, { status: 400 });
    started = jobs.start("fetch", `Downloading the ${suite} questions`, ["quality:fetch", suite], env);
  } else if (action === "update") {
    started = jobs.start("update", "Updating the tool", ["update"], env);
  } else {
    return Response.json({ error: "Unknown action." }, { status: 400 });
  }
  return started.ok ? Response.json(started) : Response.json({ error: started.error }, { status: 409 });
}

const openWarning =
  localOnly ? "" : password === ""
    ? `
  WARNING: no password is set. Anyone on this network can start races. Changing machines is switched off.
           Set one with:  RACE_PASSWORD='something-long' bun run race    (or use bun start, for this computer only)
`
    : "";

const laneLines = config.lanes
  .map((l) => `    ${l.label.padEnd(10)} ${l.displayModel ?? l.model}`)
  .join("\n");

console.log(`
  LLM-SUPER-BENCH

    http://localhost:${server.port}

  Lanes (${config.lanes.length}):
${laneLines}

  Config: ${!usedExample ? configPath : usedExample ? `${EXAMPLE_CONFIG_PATH}  (no race.config.json yet -- using the example, which points at the mock lanes)` : CONFIG_PATH}
  Prompt: ${config.promptFile}${sourceError ? `  [${sourceError}]` : ""}
${openWarning}`);
