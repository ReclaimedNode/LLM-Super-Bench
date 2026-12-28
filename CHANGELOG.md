# Changelog

## Unreleased

- **OrbStack is opened for `scicode` and `tbench`** when it is closed, where they stopped with "failed to connect to the
  docker API", and closed again when they end. It stays open if it was open before, or if a container, a Linux machine or
  another of these tests is using it. No prompt or setting changed.
- Stopping `tbench` passes the stop on to Harbor and waits for it, where Harbor could be left running.
- **GPU power and heat on a DGX Spark** are read. Its GPU shares the computer's memory and answers `[N/A]` for its own,
  and the whole line was dropped for it.
- **One server across several computers** (`alsoWatch`): memory, power and heat are read on each and given together.
- TensorFold's build is its own version. It answers Ollama's address too, and was recorded as "Ollama 1.4.2". No server
  that is not Ollama is given Ollama's build now.
- The wait for an idle server before each methodology step works on TensorFold, from its `/metrics`.
- **Compression** can be typed in for a server that does not report it (MANAGE MACHINES, or `quant` in the config).
- The agent test says its waits are totals over the turns. No step, prompt or timing changed in any of these.
- A machine whose config names its engine is no longer given the build "vLLM" because its model list looks like
  vLLM's. Sharing a run can publish launch notes typed at the time in place of the machine's own (`--launch-notes`).
- **Share a run** (`bun run submit`, or SHARE THESE RESULTS under TESTS): one file of a methodology run for the public
  results at [LLM-SUPERBENCH-RESULTS](https://github.com/ReclaimedNode/LLM-SUPERBENCH-RESULTS). The machine's name
  becomes the hardware name you type, and addresses, host names, home folders, logins and keys are masked. Nothing is
  sent by the tool: you attach the file on GitHub yourself. The results page opens a submission file and draws each
  result in it.
- **`bun start`**: one command on macOS, Windows and Linux. It starts the page and opens it in the browser. With no
  password it answers this computer only, and everything on the page can be changed.
- **TESTS panel**: the standard test set (check, run, stop, finish a stopped run, compare two runs), question
  downloads, switching machine sets, the one-time ssh line for memory and power, and updating, all from the page. Each
  runs as a job on the server, so closing the tab does not stop it. Races and sweeps wait while one runs.
- **mlx-serve** is recognised, and whether its drafter or MTP head is loaded is recorded with every run.
- MANAGE MACHINES starts a machine's notes from what its server reports.
- Windows: tested on every push; no line-ending conversion; this computer is kept awake during a methodology run on
  Windows and Linux as on macOS.
- **Testing methodology** ([METHODOLOGY.md](METHODOLOGY.md), `bun run methodology`): 18 numbered steps with every setting
  written out, run in order on one machine at a time, with the setup recorded and a `compare` that says which figures
  repeated. Steps are only ever added at the end: a test checks the list against its whole Git history.
- **Quality runs can be resumed.** Every answer is saved as it arrives; `bun run quality --resume` finishes a stopped
  run and asks again only what got no reply. The results file is now named for when the run started.
- **How sure a score is.** Quality tables show a 95% range and say whether two machines really differ, question by
  question. Repeated trials of one scenario count once.
- **What a right answer costs**: tokens and seconds per right answer. `--thinking off,low,high` compares settings in
  one run. **HIGH** is a new thinking setting everywhere.
- **Quality files on the results page**, which they never reached before, with the new tests beside them.
- **Single-purpose tests**: `bun run agent` (a conversation with the prompt cache working), `load` (random arrivals, the
  slowest 5% of waits), `jsontest` (JSON a program can read, asked for and enforced), `router` (what LiteLLM adds) and
  `soak` (speed, power and heat over 30 minutes).
- **Sweeps by kind of text** (`--text prose,code,json,rewrite`) and at a **fixed length** (`--fixed-length`), both in the
  sweep panel. `bun run report` keeps them apart from ordinary races.
- **GPU power and temperature** beside memory, from `nvidia-smi`, or macmon on a Mac that has it. New columns go at the
  end of both CSVs.
- **README**: a table of what the tool can test and where each part is described, and a list of the files in `results/`.
- **`scripts/head-to-head.sh` on macOS's own bash 3.2**: without `MACHINES` set it opened an empty list, which that
  version refuses. New parts, run only when named: `text`, `agent`, `load`, `json`, `soak`.

- **tool-eval-bench** (`bun run tooleval`): runs tool-eval-bench, a deterministic tool-calling benchmark, against each
  machine's address, one at a time, and reads its Markdown report back into an ordinary quality results file: PASSED,
  PASS OR PARTIAL and POINTS (its own score), its categories, rating, median turn time and safety warnings. `--models`
  compares several model names at one address (such as LiteLLM roles). `tooleval import` reads reports made earlier.
  `scripts/head-to-head.sh` gains a `tooleval` part, run only when named. With several trials it adds Pass@k, Pass^k
  and the never-passed, always-partial and flaky scenarios, matching tool-eval-bench's own cross-trial summary.
- **Time to first answer.** For a model that thinks before it answers, FIRST WORD is the first word of its thinking.
  Each race now also records when the reply itself starts (`firstAnswerSec`, the first text in `delta.content`). The
  race shows "answer starts N s" beside the first word; the sweep table has a FIRST ANSWER column; the sweep CSV gains
  `first_answer_sec_median/min/max` after the first-word columns, and the results page's CSV `first_answer_median/min/max`
  with a First answer chart. Anything reading either CSV by column position after the first-word columns needs to read
  by name instead. Older run files without it still load and show it blank.
- **MMMU-Pro** (`--suite mmmu-pro`): 1,730 questions about pictures, 10 options, for models that take pictures.
  `quality:fetch mmmu-pro` reads Hugging Face's Parquet files for it (the dataset viewer's picture links are refused)
  through `quality/mmmu-pro/from_parquet.py` under `uv run --with pyarrow`, and saves every picture beside the questions.
- **SciCode** (`--suite scicode`): 65 scientific coding problems asked step by step on the model's own earlier code, as
  the authors' harness does, each step run against the test's own test cases in a Docker sandbox (no network, 4 GB,
  2 CPUs, read-only disk, time limit). Reports PROBLEMS RIGHT and STEPS RIGHT. The sandbox image is built on first use
  from `quality/scicode/sandbox/`. Its `test_data.h5` comes from the authors' Google Drive by hand.
- **Terminal-Bench** (`bun run tbench`): runs Terminal-Bench through its own harness, Harbor, against each machine's
  address, and reads the results back into an ordinary quality results file. `tbench import` reads a Harbor job made
  earlier.
- **Humanity's Last Exam** (`--suite hle`), graded by a judge model with HLE's own judge prompt. **Off by default**: it
  runs only with `--judge <machine>` or `--judge-url <url> --judge-model <id>`, is skipped by `quality:fetch all`, and is
  never run by `scripts/head-to-head.sh`. Results record the judge and its reading of each answer; NOT GRADED counts
  answers the judge did not grade.
- Quality questions can carry a system message and pictures, be graded by code that takes time (a sandbox, a judge),
  or ask several times in order. `scripts/head-to-head.sh` gains `vision`, `scicode` and `tbench` parts, run only when
  named.

- **Sustained streams.** A sweep over two or more stream counts now ends with the most streams each machine carried
  cleanly at each prompt size: every run finished, no stream failed, and no more streams than the machine runs at once.
  The climb stops at the first stream count that was not clean and says what was wrong there. When nothing failed the
  figure is said as "at least". Shown under the sweep table, printed by `bun run sweep`, saved in the run file
  (`sustained`) and listed on the results page and in the downloaded report.
- **Memory during a sweep.** MEMORY in the sweep panel, `bun run sweep --memory`, or `MEMORY=on` for
  `scripts/head-to-head.sh` samples each machine's host and GPU memory once a second while the races run, over ssh,
  with a read-only loop and nothing installed (Linux: `/proc/meminfo` and `nvidia-smi`; macOS: `vm_stat`). Each row
  carries the peak over its runs. New PEAK MEMORY column, two results-page charts (host and GPU memory at peak), and
  the memory at a failing stream count is stated in the sustained-streams sentence. A machine that cannot be sampled
  is named with the reason and left blank; the sweep is not affected. Off by default.
- Sweep rows, the sweep CSV and the results page's CSV gain `failed_streams`, `host_mem_peak_gb`, `host_mem_total_gb`,
  `gpu_mem_peak_gb`, `gpu_mem_total_gb`, `swap_peak_gb` and `memory_samples`, placed after the total-time columns and
  before `engine`. Anything reading the CSV by column position after `total_sec_max` needs to read by name instead.
  The RUNS column says when streams failed inside a run that finished.
- A machine's `ssh` block (`host`, `user`, `sshPort`, `binDir`) in `race.config.json` is now kept when the config is
  loaded and when machines are saved from the page. Before, saving from the page dropped it.

- `RACE_CONFIG=<file>` points every command (`race`, `sweep`, `quality`, `lanes`, `init`, the page's saves) at another
  machines file for that run, so a second set of machines can live beside `race.config.json` instead of replacing it.
  Relative names are read from the project folder. `race.config.*.json` is gitignored like `race.config.json`;
  `race.config.*.example.json` files are kept.
- `scripts/head-to-head.sh` runs a full head to head unattended: short/4K/16K at 1-16 streams, 32K/64K at 1-4 streams,
  128K at one stream, then GSM8K, IFEval, MMLU-Pro and the long-context test. The grid is split so no sweep passes the
  60-race limit. Choose parts (`speed`, `long`, `quality`) and settings (`MACHINES`, `THINKING`, `MAX_TOKENS`,
  `Q_TOKENS`, `REPEATS`) from the command line.
- `race.config.dsv41.example.json`: a starting point for DeepSeek V4.1 Flash on a vLLM machine against a Mac Studio
  on oMLX, with long timeouts for 64K and 128K prompts.

## 1.0.0 (2026-11-01)

The first tagged release. The numbers used before it (1.0.0 and 1.1.0 in `package.json`) were never tagged, and
everything they covered is listed here, newest first. Run files made before this release record version 1.1.0;
tell them apart by the commit they also record.

- Head to head now races exactly two machines. With more than two saved, buttons under MACHINES pick which two (and which one for SOLO); the pick is remembered in the browser. Before, head to head raced every saved machine at once. Saving machines from MANAGE MACHINES no longer drops machines past the two rows it shows.
- COMPARE RUN FILES moved into the header, as a RESULTS control beside MACHINES.
- **COMPARE RUN FILES** on the race page opens `/results.html?compare`, a results tab that starts empty and shows only the run files you add, so a file someone sent you is not drawn beside this server's latest run unless you add it. On the normal results page, this server's run can now be removed with its × like any other file.

- mlx-vlm and mlx-lm (`mlx_lm.server`) are recognised. mlx-vlm: version (from its `Server` header), loaded model,
  MLX bit width, context and whether a speculative drafter is loaded. mlx-lm: model and bit width. A path ending in a
  bit-width folder is shown with its parent (`Foo-MLX/8-bit`, not `8-bit`). Preflight refuses a lane set to a model
  mlx-vlm lists but has not loaded, since asking for it would swap models mid-race. `bun run probe` now shows the
  `Server` header and asks `/v1/settings`.
- Fixed: merging two image (or clip) runs failed with "Target already exists" because the second run's folder was
  copied onto the first's. Files are now copied one by one, and a real clash between two files still stops the merge.
- Tests: the image shim tests carry a stand-in for MLX's memory reading and use an output path no one can create,
  so they pass on any machine, including one without MLX and one running as root.
- Sampling is now a setting, saved with every result. TEMPERATURE on the page (0 by default), `--temperature`,
  `--top-p` and `--top-k` on `bun run sweep`, and `topP` / `topK` in `race.config.json`. top_p and top_k are sent
  only when set. Above temperature 0 with either unset, the page and the sweep warn that each server will use its own
  default (vLLM reads the model's `generation_config.json`, llama.cpp has its own), so the machines may sample
  differently. Run files, the sweep CSV, the results page's setup table and its CSV now record temperature, top_p and
  top_k, and the results page says when loaded files were sampled differently. A machine's `extraBody` may no longer
  set `top_p` or `top_k`.
- `quality:fetch` downloads more gently and can use an optional `HF_TOKEN` (free Hugging Face token) when Hugging Face limits downloads.
- `bun run quality` asks every machine the questions of a published test and scores whether the answers are right.
  Tests: IFEval (instructions, 541 questions), MMLU-Pro and MMLU (knowledge), GSM8K and MATH-500 (maths), and a long-context
  test (needle, multi-key, variable chain) made here. `bun run quality:fetch <test>` downloads the questions unchanged,
  checks them and records a fingerprint. Strict and loose scores, results by subject or by kind and size, cut-off and
  thinking-only replies counted separately, saved to `results/quality-<time>.json`. See `quality/<test>/NOTICE.md` for sources and licences.
- The mock server answers `stream: false` requests.
- `bun run update`: a safe `git pull` that explains itself. It takes what is new, and when you and GitHub both have changes it says so, changes nothing and offers `--merge`, which undoes itself if the two clash. The update banner now points to it. See README, Updating.
- `bun run quality` prints each machine's name, model and engine (never its address) before it starts.
- Fixed: the differences listed under Machine details were dark text on a dark panel and hard to read. They are now light.
- Charts page (`/results.html`) with bar and line charts, SVG and PNG export, a CSV of everything shown, and a
  self-contained HTML report you can post or send. Saved runs on the server can be added from a list.
- Run files (`.json`) you can share and load beside your own. They carry no addresses.
- Engines: llama.cpp, vLLM, Ollama, LM Studio, SGLang, KoboldCpp, TGI, TensorRT-LLM and Strata are recognised;
  others can be named by hand (for example TensorFold). The right thinking switch is sent per engine.
- `bun run probe <url>` prints what a machine's status addresses answer, for fixing "not reported".
- `bun run sweep` runs a sweep from the command line (for schedules and headless machines).
- Optional watts per machine, for a speed-per-watt chart (the number is yours; it is not measured here).
- Scoreboard warns when a server reused cached prompt tokens or wrote almost nothing.
- Security: other websites cannot act through a saved password, a request size cap, a lockout after repeated wrong
  passwords, browser security headers, and a startup warning when no password is set.
- Update notice (never auto-update) and a README split: the inherited suite's docs moved to `docs/`.
- Run files and the sweep CSV record the reply length, thinking setting and tool version.
- First release as LLM-Super-Bench, based on NetworkChuck's LLM Race harness: solo and head-to-head, selectable prompt
  sizes and stream counts, sweeps with CSV, machine details, editable machines, reply length and thinking controls.
