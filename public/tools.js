// The TESTS panel: the standard test set (METHODOLOGY.md), question downloads, updates and machine sets.
// Each action starts a job on the server, the same command the README gives, and this page shows its output.
// The job carries on if this tab is closed; opening the page again shows it.

const $ = (id) => document.getElementById(id);
const el = {
  panel: $("tools-panel"), locked: $("tools-locked"), setRow: $("tools-set-row"), set: $("tools-set"), machine: $("tools-machine"),
  steps: $("tools-steps"), stepsNote: $("tools-steps-note"), routerRow: $("tools-router-row"), router: $("tools-router"), routerModel: $("tools-router-model"),
  check: $("tools-check"), run: $("tools-run"), stop: $("tools-stop"), questions: $("tools-questions"),
  ssh: $("tools-ssh"), sshBox: $("tools-ssh-box"), sshNote: $("tools-ssh-note"), sshLines: $("tools-ssh-lines"), sshCopy: $("tools-ssh-copy"),
  runsRow: $("tools-runs-row"), runA: $("tools-run-a"), runB: $("tools-run-b"), resume: $("tools-resume"), compare: $("tools-compare"),
  update: $("tools-update"), status: $("tools-status"), log: $("tools-log"),
  shareRow: $("tools-share-row"), hardware: $("tools-hardware"), shareNotes: $("tools-share-notes"), shareLaunch: $("tools-share-launch"), share: $("tools-share"),
  shareBox: $("tools-share-box"), shareLines: $("tools-share-lines"), shareFile: $("tools-share-file"), shareOpen: $("tools-share-open"),
};

const QUESTION_NAMES = { gsm8k: "GSM8K (M08, M13)", "mmlu-pro": "MMLU-Pro (M10)", "mmmu-pro": "MMMU-Pro (M16)", scicode: "SciCode (M17)" };
let state = null;
// The steps and machine picked last time, so a reload or tomorrow's visit starts where you left off.
const remembered = (() => { try { return JSON.parse(localStorage.getItem("lsb-tests") ?? "{}"); } catch { return {}; } })();
const picked = new Set(Array.isArray(remembered.steps) ? remembered.steps : []);
const remember = () => { try { localStorage.setItem("lsb-tests", JSON.stringify({ steps: [...picked], machine: el.machine.value, hardware: el.hardware.value.trim() })); } catch { /* private window */ } };
let pollTimer = null;
let shownJob = null;

async function post(path, body) {
  const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) });
  const answer = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(answer.error ?? `The server answered ${r.status}.`);
  return answer;
}

function option(select, value, text) {
  const o = document.createElement("option");
  o.value = value;
  o.textContent = text;
  select.append(o);
}

const when = (iso) => String(iso ?? "").slice(0, 16).replace("T", " ");

function render() {
  const s = state;
  el.locked.hidden = s.canChange;
  el.locked.textContent = "This page can only show the tests here. To run them, start it with bun start on this computer, or with a password (RACE_PASSWORD).";

  el.setRow.hidden = s.sets.length < 2;
  el.set.textContent = "";
  for (const set of s.sets) option(el.set, set.file, `${set.name} (${set.machines.join(", ")})`);
  el.set.value = s.set;

  const keep = el.machine.value || remembered.machine;
  el.machine.textContent = "";
  for (const m of s.machines) option(el.machine, m, m);
  if (s.machines.includes(keep)) el.machine.value = keep;
  const keepRouter = el.router.value;
  el.router.textContent = "";
  for (const m of s.machines) option(el.router, m, m);
  if (s.machines.includes(keepRouter)) el.router.value = keepRouter;
  else if (s.machines.length > 1) el.router.value = s.machines.find((m) => m !== el.machine.value);

  for (const id of [...picked]) if (!s.steps.some((x) => x.id === id)) picked.delete(id);
  if (picked.size === 0) for (const step of s.steps) if (step.core) picked.add(step.id);
  el.steps.textContent = "";
  for (const step of s.steps) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = step.id;
    b.title = `${step.name}: ${step.question}${step.core ? "" : " (optional)"}${step.needs.length ? ` Needs: ${step.needs.join(", ")}.` : ""}`;
    b.setAttribute("aria-pressed", String(picked.has(step.id)));
    b.addEventListener("click", () => {
      if (picked.has(step.id)) picked.delete(step.id);
      else picked.add(step.id);
      remember();
      render();
    });
    el.steps.append(b);
  }
  const names = s.steps.filter((x) => picked.has(x.id)).map((x) => `${x.id} ${x.name}`);
  el.stepsNote.textContent = names.length === 0 ? "Pick at least one step. Hover over one to see what it asks." : `In order: ${names.join(" · ")}. A full core run takes hours.`;
  el.routerRow.hidden = !picked.has("M18");

  el.questions.textContent = "";
  for (const [id, here] of Object.entries(s.questions)) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = here ? `${QUESTION_NAMES[id]} ✓` : `DOWNLOAD ${QUESTION_NAMES[id]}`;
    b.disabled = here;
    b.addEventListener("click", () => startJob({ action: "fetch", suite: id }));
    el.questions.append(b);
  }

  el.runsRow.hidden = s.records.length === 0;
  el.shareRow.hidden = s.records.length === 0;
  if (!el.hardware.value && typeof remembered.hardware === "string") el.hardware.value = remembered.hardware;
  const a = el.runA.value;
  const bVal = el.runB.value;
  el.runA.textContent = "";
  el.runB.textContent = "";
  for (const r of s.records) {
    const text = `${when(r.createdAt)} UTC · ${r.machine} · ${r.done} of ${r.total} steps done`;
    option(el.runA, r.name, text);
    option(el.runB, r.name, text);
  }
  if (a) el.runA.value = a;
  if (bVal) el.runB.value = bVal;
  else if (s.records.length > 1) el.runB.value = s.records[1].name;

  const running = s.job?.running === true;
  el.share.disabled = !s.canChange;
  for (const b of [el.check, el.run, el.resume, el.compare, el.update, ...el.questions.querySelectorAll("button:not(:disabled)")]) b.disabled = running || !s.canChange || s.busy;
  el.set.disabled = running || !s.canChange || s.busy;
  el.stop.hidden = !running;
  showJob(s.job);
}

function showJob(job) {
  if (!job) {
    el.status.textContent = state?.busy ? "A race or sweep is running." : "";
    return;
  }
  el.log.hidden = false;
  const atEnd = el.log.scrollTop + el.log.clientHeight >= el.log.scrollHeight - 30;
  el.log.textContent = (job.dropped ? "(earlier lines dropped)\n" : "") + job.lines.join("\n");
  if (atEnd || shownJob !== job.id) el.log.scrollTop = el.log.scrollHeight;
  shownJob = job.id;
  el.status.className = "control-note";
  if (job.running) el.status.textContent = `${job.title}... (started ${when(job.startedAt)} UTC). You can close this tab; it keeps going.`;
  else if (job.stopped) el.status.textContent = `${job.title}: stopped. FINISH THIS RUN carries on from where it stopped.`;
  else if (job.exit === 0) el.status.textContent = `${job.title}: finished.${job.kind === "update" ? " Close the window running the page and start it again to use the new version." : job.kind === "run" || job.kind === "resume" ? " The results are on the results page under SAVED ON THIS SERVER." : ""}`;
  else {
    el.status.className = "control-note bad";
    el.status.textContent = `${job.title}: did not finish (exit ${job.exit}). The last lines say why.`;
  }
}

async function refresh() {
  try {
    const r = await fetch("/api/tools");
    if (!r.ok) return;
    state = await r.json();
    render();
    clearTimeout(pollTimer);
    if (state.job?.running) pollTimer = setTimeout(refresh, 2000);
  } catch {
    /* the server is restarting; try again when the panel is next opened */
  }
}

async function startJob(body) {
  try {
    await post("/api/tools/start", body);
  } catch (err) {
    el.status.className = "control-note bad";
    el.status.textContent = err.message;
    return;
  }
  await refresh();
}

const runBody = (action) => ({
  action, machine: el.machine.value, steps: [...picked],
  ...(picked.has("M18") ? { router: el.router.value, routerModel: el.routerModel.value.trim() } : {}),
});

el.check.addEventListener("click", () => startJob(runBody("check")));
el.run.addEventListener("click", () => {
  if (!confirm(`Run ${[...picked].join(", ")} on ${el.machine.value}? Nothing else should use that machine until it finishes.`)) return;
  startJob(runBody("run"));
});
el.stop.addEventListener("click", async () => {
  await post("/api/tools/stop").catch(() => {});
  setTimeout(refresh, 1000);
});
el.resume.addEventListener("click", () => startJob({ action: "resume", record: el.runA.value }));
el.compare.addEventListener("click", () => {
  if (el.runA.value === el.runB.value) {
    el.status.textContent = "Pick two different runs to compare.";
    return;
  }
  startJob({ action: "compare", a: el.runB.value, b: el.runA.value });
});
el.update.addEventListener("click", () => startJob({ action: "update" }));
el.machine.addEventListener("change", () => { el.sshBox.hidden = true; remember(); });
el.set.addEventListener("change", async () => {
  try {
    await post("/api/tools/set", { file: el.set.value });
    location.reload();
  } catch (err) {
    el.status.textContent = err.message;
  }
});
// Sharing: the server writes one file and says what is in it. Sending it is the person's own step, on GitHub.
el.share.addEventListener("click", async () => {
  el.shareBox.hidden = true;
  if (el.hardware.value.trim().length < 3) {
    el.status.className = "control-note bad";
    el.status.textContent = "Say what the machine is first, for example: Mac Studio M3 Ultra, 512 GB.";
    el.hardware.focus();
    return;
  }
  remember();
  try {
    const p = await post("/api/tools/submit", { record: el.runA.value, hardware: el.hardware.value.trim(), notes: el.shareNotes.value.trim(), launchNotes: el.shareLaunch.value.trim() });
    el.shareLines.textContent = p.lines.join("\n");
    el.shareBox.hidden = false;
    el.shareFile.hidden = el.shareOpen.hidden = !p.ok;
    el.status.className = p.ok ? "control-note" : "control-note bad";
    el.status.textContent = p.ok ? `The file is ready (${Math.round(p.bytes / 1024)} KB). Read what it holds, then save it and open the form.` : "This run cannot be shared yet. The lines below say why.";
    if (p.ok) {
      el.shareFile.href = `/api/tools/submission/${encodeURIComponent(p.name)}`;
      el.shareFile.setAttribute("download", p.name);
      // Only ever the results repository's own form: anything else from the server is not opened.
      el.shareOpen.href = p.url.startsWith("https://github.com/") ? p.url : "https://github.com/ReclaimedNode/LLM-SUPERBENCH-RESULTS";
    }
  } catch (err) {
    el.status.className = "control-note bad";
    el.status.textContent = err.message;
  }
});
el.runA.addEventListener("change", () => { el.shareBox.hidden = true; });
el.ssh.addEventListener("click", async () => {
  try {
    const help = await post("/api/tools/ssh", { machine: el.machine.value });
    el.sshNote.textContent = `Once per machine: open ${help.shell} on the computer running this page, paste ${help.lines.length > 1 ? "these lines one at a time" : "this line"}, and type ${help.target}'s login password when it asks. Then press CHECK.`;
    el.sshLines.textContent = help.lines.join("\n");
    el.sshBox.hidden = false;
  } catch (err) {
    el.status.textContent = err.message;
  }
});
el.sshCopy.addEventListener("click", () => navigator.clipboard?.writeText(el.sshLines.textContent).then(() => { el.sshCopy.textContent = "COPIED"; setTimeout(() => (el.sshCopy.textContent = "COPY"), 1500); }));

el.panel.addEventListener("toggle", () => { if (el.panel.open) refresh(); });
// A job left running is shown as soon as the page opens.
fetch("/api/tools/job").then((r) => r.json()).then((j) => { if (j.job?.running) { el.panel.open = true; refresh(); } }).catch(() => {});
