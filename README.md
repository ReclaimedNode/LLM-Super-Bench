# LLM-Super-Bench

> **Based on the harness in NetworkChuck's [mac-studio-m5-ultra-local-ai](https://github.com/theNetworkChuck/mac-studio-m5-ultra-local-ai)** (MIT).
> This is an independent project built on that work, not an official release. The original race, scoreboard and
> timing rules are NetworkChuck's; see [Credits](#credits) and [NOTICE.md](NOTICE.md) for what was added.

(Formerly "LLM Race". The commands and file names, such as `bun run race` and `race.config.json`, are unchanged.)

Send the same prompt to two, three or four computers running local AI models at the same
instant. Watch the replies stream side by side. Get an honest scoreboard.

It is both the measuring instrument and the on-camera graphic, so the rule throughout is that
no number appears under a name it has not earned.

## Start here: one command, then everything is on the page

It works the same on macOS, Windows and Linux. Once, on the computer that will run the tests:

1. Install [Bun](https://bun.sh) (its page has a one-line installer for each system) and [Git](https://git-scm.com).
2. `git clone https://github.com/reclaimednode/LLM-Super-Bench`

Then, every time:

```bash
cd LLM-Super-Bench
bun start
```

The page opens in your browser. Everything else is done there:

| To | Where on the page |
|---|---|
| Add or change the machines | **MANAGE MACHINES**: type an address and it fills in the model, and starts the notes from what the server reports |
| Race, sweep, see charts | The controls at the top, **SWEEP**, **VIEW CHARTS** |
| Run the [standard test set](METHODOLOGY.md), check a machine first, finish a stopped run, compare two runs | **TESTS** |
| Download questions for the quality tests | **TESTS**, under QUESTIONS |
| Switch to another set of machines (`race.config.<name>.json`) | **TESTS**, under MACHINE SET |
| Read memory, GPU power and temperature | **TESTS**, SET UP FOR THIS MACHINE: one line to paste, once per machine |
| Send a run to the [public results](https://github.com/ReclaimedNode/LLM-SUPERBENCH-RESULTS) | **TESTS**, SHARE THESE RESULTS |
| Update the tool | **TESTS**, UPDATE FROM GITHUB, then start it again |

Leave the window running `bun start` open while you use the page. A test started under TESTS keeps running if you close the
browser tab, and shows its progress when you open the page again.

With no password, `bun start` answers only the computer it runs on, so nobody else on the network can use it. To open it
from other computers, start it with a password: `RACE_PASSWORD='something-long' bun start` (on Windows PowerShell:
`$env:RACE_PASSWORD='something-long'; bun start`). Every command below still works from a terminal, for scripts and
scheduled jobs.

## What it can test

| Question | How | Details |
|---|---|---|
| Which machine answers sooner and writes faster? | The race page: `bun run race` | [Choosing what to race](#choosing-what-to-race) |
| How does that change with prompt size and streams? | **SWEEP** on the page, or `bun run sweep` | [Sweep](#sweep-many-races-one-table) |
| How much does speculative decoding (MTP) help on prose, code, JSON or a copy? | `bun run sweep --text prose,code,json,rewrite --fixed-length` | [Kinds of text](#kinds-of-text-and-speculative-decoding) |
| How much memory and GPU power does it use, and how hot does it get? | **MEMORY + POWER** in a sweep, or `--memory` | [Memory, power and heat](#memory-power-and-heat-during-a-sweep) |
| Are the answers right, how sure is the score, and what did they cost? | `bun run quality` | [Quality](#are-the-answers-right-bun-run-quality) |
| Is more thinking worth it? | `bun run quality --thinking off,low,high` | [Quality](#are-the-answers-right-bun-run-quality) |
| Can it call tools, or do real work in a terminal? | `bun run tooleval`, `bun run tbench` | [Tools](#calling-tools-bun-run-tooleval), [terminal](#agent-work-in-a-terminal-bun-run-tbench) |
| How long does an agent wait on each turn, and does the prompt cache work? | `bun run agent` | [Single-purpose tests](#single-purpose-tests) |
| How bad are the slowest waits when requests arrive at random? | `bun run load` | [Single-purpose tests](#single-purpose-tests) |
| Can a program read its JSON? | `bun run jsontest` | [Single-purpose tests](#single-purpose-tests) |
| What does a router such as LiteLLM add? | `bun run router` | [Single-purpose tests](#single-purpose-tests) |
| Does it slow down once it is hot? | `bun run soak` | [Single-purpose tests](#single-purpose-tests) |

**To test machines the same way every time**, use `bun run methodology`: numbered steps that are only ever added to, run in
order, recorded, and compared with an earlier run. See [METHODOLOGY.md](METHODOLOGY.md).

Everything is saved in `results/` and loads on the results page. `scripts/head-to-head.sh` runs a whole set
[in one command](#a-second-set-of-machines-and-a-full-head-to-head-in-one-command).

## Run it yourself, from zero

**What you need**
- One computer to run this page (any Mac, Linux or Windows machine with [Bun](https://bun.sh) installed). It only sends requests and draws charts, so a small machine is fine.
- One or more computers running a local model behind an **OpenAI-compatible server**. That is the thing being tested. Common ways to get one (check each engine's own docs for the current command):
  - llama.cpp: `llama-server -m model.gguf --host 0.0.0.0 --port 8000`
  - vLLM: `vllm serve <model> --host 0.0.0.0 --port 8000`
  - Ollama, LM Studio, SGLang, TGI, KoboldCpp, TensorFold, MLX-LM: start their server and note its address. See [Engines](#engines).
- The machines must be reachable from the computer running this page. Bind the server to `0.0.0.0` (not just localhost) and allow the port through any firewall.

**Steps**
1. `git clone https://github.com/reclaimednode/LLM-Super-Bench && cd LLM-Super-Bench`
2. Try it with no hardware first: `bun run mock` in one terminal, `bun start` in another, and press START on the page that opens.
3. Point it at your real machines: on the page, add each machine's name and address under **MANAGE MACHINES** (for example `http://192.168.1.50:8000`). The page asks each machine what it is running and saves the list for you.
4. Pick **HEAD TO HEAD** or **SOLO**, a prompt size and a stream count, then press START. Use **SWEEP** to run many sizes and stream counts in one go.
   With more than two machines saved, buttons under MACHINES pick which two race head to head (or which one runs solo). The page remembers the pick.
5. When it finishes, **VIEW CHARTS** shows the graphs and **DOWNLOAD DATA** saves a file you can send to others to compare. See [Charts and sharing results](#charts-and-sharing-results).

Run a model that thinks before it answers? Read [Thinking models](#thinking-models) first, or the reply may look empty.

## Updating

Press **UPDATE FROM GITHUB** under TESTS, then close the window running the page and `bun start` again. Or, on the machine that runs it:

```bash
cd ~/LLM-Super-Bench
bun run update
```

then restart the server. `bun run update` is a safe `git pull`: it lists what is new, takes it, and tells you in plain words if it cannot.
It changes nothing it was not asked to, and it never leaves you at a Git prompt.

- **"You and GitHub each have changes the other does not"** means you committed inside this folder (for example the downloaded IFEval
  questions) while GitHub also moved on. Nothing was changed. Run `bun run update --merge` to keep both; if your changes clash with
  the new ones it undoes itself and names the files. Send your own commits to GitHub afterwards with `git push`, or leave them local.
- **Files you edited but did not commit** are kept. If they clash with the update it stops and changes nothing; copy them aside,
  update, and put them back. Your `race.config.json` is never touched, because it is not tracked by Git.
- **A zip download** cannot update itself: download the new version and copy your `race.config.json` into it.
- Plain `git pull` also works. If Git says "divergent branches", you are in the first case: use `git pull --no-rebase` to keep both.

## Quick start (a headless Mac Mini and your machines)

You need [Bun](https://bun.sh) and nothing else. No `bun install`: there are no dependencies.

```bash
# Start the page. The password is what lets you manage the machines from the page.
RACE_PASSWORD='something-long' bun run race
```

Then, **from any other computer on the network**, open `http://<the Mini's name or IP>:9500`
(for example `http://your-mac-mini.local:9500`). The server listens on every network address, so the
Mini needs no screen. The browser asks for the password once; any user name works.

On a first run the page opens **MANAGE MACHINES** for you. Enter each machine's name and address
(for example `http://192.168.1.50:8000`). As soon as an address is entered the page asks that
machine and shows what answered: model file, quantization, build, slots and context. Press
**SAVE AND USE** and the machines are in use at once, with no restart. The list is written to
`race.config.json`, and you can change it again at any time.

Then open **MACHINE DETAILS**, run a 4K race, and try a small **SWEEP**.

Prefer the command line? This does the same job:

```bash
bun run init "Mac Studio=http://192.168.1.50:8000" "CMP 170HX=http://192.168.1.51:8000" \
  --notes "Mac Studio=-c 262144, spec decoding on"
```

To keep it running across reboots on the Mini, see *Hosting and the password* below.

## Manage machines

**MANAGE MACHINES** follows the choice under **MACHINES** at the top. **HEAD TO HEAD** shows two
machine rows and **SOLO** shows one. For each: a name (what the scoreboard shows), an address, and
optional notes about how it was started. In solo you change the first machine only; the second one
you saved stays for head to head as long as it still answers. **SAVE AND USE** asks every machine for its exact model id first, and saves only if
all of them answer, so a typo cannot leave the page pointing at nothing. A machine you keep keeps the
settings the page does not show (API key, slot count, extra request fields). Saving is refused while
a race is running.

It needs the password (`RACE_PASSWORD`). Without one the panel says so and does nothing, because
letting the page change addresses would let anyone on the network make this server ask any address.

## Run it

```bash
bun install          # no dependencies; this is a no-op and works offline
bun run mock         # terminal 1: two fake lanes, no AI hardware needed
bun run race         # terminal 2: prints the URL
```

Open the URL, press START. That works out of the box with no config, because with no
`race.config.json` the tool falls back to `race.config.example.json`, which points at the mock
lanes.

Three rows of buttons sit above START and decide what the race is: which **machines** (head to
head, or any one of them on its own), how big a **prompt** (Short up to 128K), and how many
**streams per machine** (1 up to however many the machines you picked can run at once). See [Choosing what to race](#choosing-what-to-race).

```bash
bun run report              # median of the last 10 runs per lane and preset
bun run report --last 30
bun test
```

## Configure the real lanes

Copy the example and edit it. `race.config.json` is gitignored: it is where hostnames live, and
they never go in git.

```bash
cp race.config.example.json race.config.json
```

```jsonc
{
  "port": 9500,
  "maxTokens": 512,        // cap on each reply, so a race cannot run forever
  "temperature": 0,        // sent to every machine; 0 is greedy, the fair setting for a speed race
  // "topP": 0.95, "topK": 20,   // optional; sent only when set. Set both whenever temperature is above 0
  "charsPerToken": 4,      // how the 8K / 32K presets convert tokens to characters
  "promptFile": "prompts/sample.txt",
  "requestTimeoutMs": 180000,
  "preflightTimeoutMs": 30000,
  "maxConcurrency": 16,    // the most streams per machine the page offers (powers of two up to this)
  "lanes": [
    {
      "label": "Desktop",                        // what the screen calls it
      "baseUrl": "http://<host-a>:8090",         // no /v1 on the end
      "model": "/full/path/as/the/endpoint/lists/it",
      "displayModel": "Model-A-4bit",            // optional; defaults to the last path segment
      "slots": 4,                                // optional; see "How many streams" below
      "extraBody": { "chat_template_kwargs": { "enable_thinking": false } },  // optional; extra request fields for this machine
      "notes": "-c 262144, spec decoding on"      // optional; how it was started, which the API cannot report
    },
    { "label": "Laptop", "baseUrl": "http://<host-b>:8090", "model": "..." }
  ]
}
```

Two to four lanes. Any OpenAI-compatible streaming chat endpoint works
(`POST {baseUrl}/v1/chat/completions` with `stream: true`).

**The model id must be exactly what the endpoint lists at `GET {baseUrl}/v1/models`.** Some
servers, `mlx_lm.server` among them, treat an unrecognised `model` as a model to go and
*download*, so a typo becomes a call out to huggingface.co and a 404. The tool checks the model
list before every race and refuses to start a lane whose id is not there, naming what the
endpoint does have.

`displayModel` exists because a real model id is often a full filesystem path containing your
username. The screen shows the last path segment by default, and base URLs are never sent to
the browser at all.

## Start the servers: `bun run lanes`

The race page does not start anything — it points at two endpoints that are already serving. Starting
them by hand is a pair of long ssh one-liners that have to be right about six things at once, so it is
written down instead:

```bash
bun run lanes up       # start a model server on every lane in race.config.json
bun run lanes status   # what is running, and what each endpoint is serving
bun run lanes down     # stop exactly what `up` started, by pid
bun run race           # then the page

bun run lanes up --model 14b   # or start them all on a named model instead
```

The host and port come from each lane's `baseUrl`, the model from its `model`, and the binaries from
`~/bench-envs/llm/bin` unless the lane carries an `ssh` block saying otherwise. Every server binds
`0.0.0.0`, runs with the prompt cache off and thinking off, and writes to `/tmp/llm-race-server-<port>.log`
on its own machine.

### Changing the model without editing the config

`--model <key>` starts every lane on that model instead of the one in the config, for this session
only. `race.config.json` is never written to:

```bash
bun run lanes down
bun run lanes up --model 14b
# then reload the race page — `bun run race` keeps running
```

| key | on the screen | folder under `~/bench-models` |
|------|--------------------------|--------------------------|
| `14b` | Qwen3 14B 4-bit | `Qwen3-14B-4bit` |
| `27b` | Qwen3.8 27B 4-bit | `Qwen3.8-27B-4bit` |
| `31b` | Gemma 4 31B 16-bit | `gemma-4-31b-it-bf16` |
| `122b` | Qwen3.5 122B-A10B 4-bit | `Qwen3.5-122B-A10B-4bit` |
| `35b` | Qwen3.6 35B-A3B 4-bit | `Qwen3.6-35B-A3B-4bit` |

Each key is a folder every lane machine carries, so one key starts the same weights on both —
two machines running different models is not a race. A key the tool does not know, and `--model`
with nothing after it, are both refused by name, and nothing is started.

What `up` started goes into `.lanes.json` beside the pids: the model id, the name for the screen,
and the key. **The race page reads that record on every load, and the race sends that model id in
every request** — so `lanes down`, `lanes up --model 31b`, reload changes what the lane headers
say and what actually gets raced, with `bun run race` left running the whole time. Preflight
checks the endpoint for the started model rather than the config's. With no record — nothing
started by this tool, or `lanes down` since — every lane falls back to its `model` and
`displayModel` in `race.config.json`. `bun run lanes status` prints the model each lane is
serving.

Two things it is careful about:

- **A lane is not up because a process started.** It is up when the endpoint LISTS the exact model id
  the race will ask for — because the race's own preflight refuses anything else, and because
  `mlx_lm.server` treats an unknown model name as one to go and *download*. A lane that never lists it
  is stopped again rather than left half-started, and the message says what the endpoint is serving
  instead.
- **Everything it starts, it stops by pid.** The server's pid and its keep-awake's pid are written to
  `.lanes.json` (gitignored) the moment they are known, and `down` stops exactly those. Never a pattern
  match: these machines run other things, and `pkill -f mlx_lm.server` is a way to take down somebody
  else's work.

Each machine is also held awake while it serves, because a Mac set to sleep after a minute will drop
off the network mid-race and it looks like a network fault when it does.

**A sleeping machine is woken, not reported as broken.** The first ssh to a Mac that is asleep fails
with "Operation timed out"; a ping wakes it and a retry a few seconds later works. So every managed
command — `lanes up`, `setup-lane`, `bench`, `imagebench`, `videobench`, `power` — makes its first
contact through one shared step that, on a sleep-shaped failure, pings the host and tries again, up to
four tries over about half a minute, saying so in plain words each time. A failure that waiting cannot
fix — an unauthorised key, a hostname that does not resolve, a changed host key — is never retried:
it fails on the first try with the error ssh gave. If the last try still fails, the message says what
a person can do: press a key on that Mac, or turn automatic sleep off in System Settings.

## Choosing what to race

Three rows of buttons, all read when you press START and locked while a race runs. Nothing on
the screen is a number from a different race than the one it sits under: a choice the page
sends that the server does not recognise is refused with a sentence, never quietly turned into
something else.

**Machines.** `HEAD TO HEAD` races every lane in `race.config.json` at the same instant. Pressing
a lane's own name races that machine alone, and the other lane's tile is not drawn. One machine
has nothing to be ahead of, so the board is headed RESULT instead of SCOREBOARD and its sentences
say what the machine did ("Studio reached the first word in 1.2s") instead of naming a winner.
Only the machines picked are preflighted and sent a request. Each lane's id is its position in the
config, so a lane keeps its tile whichever machines are in the race.

**Prompt size.** The preset table below. Short has no source text; the rest read that many
approximate tokens of `promptFile`.

**Streams per machine.** How many requests each machine is sent at the same instant: 1, 2, 4, 8
and so on, up to what the machines can run at once (see below) and never past `maxConcurrency`. Every machine gets the same number, and stream *N* on one machine
reads the same prompt as stream *N* on the other. The prompts differ from each other only in their
`[race-run <id>-s<N>]` first line, so no stream can be served from another's cache. With more than
one stream the lane's numbers mean this, and the tile and the scoreboard say so under each:

| shown | what it is |
|---|---|
| FIRST WORD | the **median** of the streams' first words ("median of 4 streams") |
| SPEED PER STREAM | the median over the streams of each stream's own speed, by the race's formula |
| ALL STREAMS | every stream together, below |
| TOTAL | until the **last** stream finished |

```
all streams = sum of (count - 1) over the streams
              -----------------------------------------------
              (latest last piece) - (earliest first piece)
```

It is the speed formula with the gaps added up and the window widened to cover all of them, so
with one stream it *is* the speed formula. Like speed it leaves out the wait before the first
word, so a machine that prefilled slowly is marked down once, on first word. Two streams that ran
one after the other are not counted as if they overlapped: the window stretches across both.

The lane's text pane follows stream 1 and says so ("Showing stream 1 of 4"); the numbers count
all of them. If some of a lane's streams fail, the lane is still scored on the ones that finished
and a note on the board names how many did not. A lane that lost streams carried less load than
its rival, so it is left out of the ALL STREAMS ranking and the note says that too. If every
stream of a lane fails, the lane failed and the reason is shown.

**How many streams: the page asks the machines.** Whenever you pick machines (and when the page
loads) it asks each one how many requests it runs at once, and draws only the stream counts those
machines can run. For llama.cpp's `llama-server` that is `total_slots` from `GET /props`; the
context it reports for one request is shown beside it. In a head-to-head the smaller of the two
decides, since both get the same number. A server that cannot say (vLLM, mlx_lm.server, or one that
is down) is shown as "can't tell" and does not lower the limit; for those, put `"slots": N` on the
lane in `race.config.json` (vLLM's `--max-num-seqs`, say) and that number is used instead of asking.
The server asks again when the race starts, so a restart with a different `-np` is picked up. If a
race still asks for more streams than a machine runs at once, the scoreboard says how many waited
in its queue and that its first word and total are not like for like.

**Prompt sizes that may not fit.** The page also reads each machine's reported context. A size
whose prompt plus the reply cap (`maxTokens`) looks bigger than that is drawn with a dashed border,
and a line under the sizes names the machine. It is a warning and never a block: servers differ in
whether the context they report is per slot or shared, so you decide. A prompt that really does not
fit comes back as an error on that machine.

**The server decides how much of this it can do.** Streams beyond what a server will run at once
are queued by it, and a queue shows up as a later first word on the later streams, not as an
error. With llama.cpp's `llama-server`, start it with enough slots (`-np`, or `--parallel`) for
the number you will ask for, and remember that its context is divided between the slots, so a
long prompt at high concurrency needs a `-c` large enough for its share. A request that does not
fit comes back as an HTTP error on that lane and is shown as one.


## Stopping a race or a sweep

While a race or sweep is running a **STOP** button appears beside START. It cuts every request off
at once. The machines see their connections close and stop generating, so a 128K prompt does not
keep a machine busy after you have given up on it. Each lane is marked STOPPED (not FAILED), the
scoreboard says it was stopped and does not score it, and the stopped run stays in `results/runs.jsonl`
with the error "Stopped by you", so the report leaves it out of the medians. In a sweep, the race that
was cut off is left out of the table, the races that finished are kept, and the CSV is still written.
Closing the page does not stop a race; it only stops a sweep after the race in progress.

## Machine details

Open **MACHINE DETAILS** under the controls. For each machine picked above the page asks the
machine itself (`/props`, `/slots`, `/v1/models`) and shows its model file (never the folder it
sits in), the quantization read from that file name, the llama.cpp build, slots, context per slot,
trained context, image support and whether its chat template mentions thinking. A line under the
cards says where two machines differ. A machine that does not answer is shown as such, never as
zeros.

llama-server cannot report how it was started, so `-c`, `-ngl`, flash attention and speculative
decoding are not visible. Put them in `"notes"` on the lane and they are shown on the card and saved
with the results. The setup each machine reported when a race started is saved on every line of
`results/runs.jsonl` (`setup`) and in the last columns of the sweep CSV (`model_file`, `quant`,
`llama_cpp_build`, `slots`, `context_per_slot`, `machine_notes`), so a number found later still says
what produced it.

## Sweep: many races, one table

After a one-stream race with a prompt of 500 tokens or more, each finished tile also says
**PROMPT TAKEN IN**: the server's own prompt token count divided by the seconds to the first word.
That wait includes the first generated token, so it reads a little low; at 32K and up it is nearly
all prompt. It is shown, not ranked.

Open **SWEEP** under the controls. Pick prompt sizes, stream counts and a repeat count (1, 3 or 5),
and the machines picked above (head to head or one machine). **RUN SWEEP** runs every combination
one after another, as ordinary races you can watch, and fills in a table with, for each combination
and machine, the **median** of its runs with the lowest and highest in brackets:

| column | what it is |
|---|---|
| FIRST WORD | seconds to the first word |
| FIRST ANSWER | seconds to the first word of the reply itself, after any thinking. The same as FIRST WORD for a model that does not think |
| SPEED | one stream's tokens/sec (the median stream when there were several) |
| ALL STREAMS | every stream together, only with more than one stream |
| PROMPT TOK/S | prompt tokens ÷ seconds to first word. Blank where that would be a guess: several streams, a thinking model, a cache hit, no usage report, or a prompt under 500 tokens |
| TOTAL | seconds until everything finished |
| RUNS | runs finished / runs asked for. A failed run is left out of the medians, not counted as zero. Streams that failed inside a finished run are counted beside it, and so are runs that fell short of a [fixed length](#fixed-length) |
| PEAK MEMORY AND POWER | only when MEMORY + POWER is on: the most host and GPU memory in use over the cell's runs against the total, then the GPUs' average watts, the hottest card, and "slowed by heat" when the driver said so |

SIZE also names the [kind of text](#kinds-of-text-and-speculative-decoding) when it is not prose ("4k code").

**WARM-UP** (on by default) runs one short race first and throws it away, so the first measured
run is not the one that wakes the model up. It is not in the table or in `runs.jsonl`.

A sweep is limited to 60 races (sizes x stream counts x repeats x kinds of text), and the server waits 1.5 seconds between races. **DOWNLOAD CSV** saves
the table, and the server also writes it to `results/sweep-<time>.csv`, so a sweep left running
overnight is there in the morning. Every race in a sweep is also appended to `results/runs.jsonl`
like any other. Closing the page stops the sweep after the race in progress.

The same thing over HTTP, without the page:

```bash
curl -N -X POST http://localhost:9500/api/sweep -H 'content-type: application/json' \
  -d '{"presets":["4k","16k"],"concurrencies":[1,2],"repeats":3}'
```

It also takes `"lanes"`, `"warmup"`, `"memory"`, `"texts"` (such as `["prose","code"]`) and `"fixedLength"`.

### Sustained streams

A sweep over two or more stream counts ends with one more line per machine and prompt size: the most streams it
**sustained**. The tool climbs the stream counts the sweep ran, fewest first, and stops at the first one that was not
clean. A stream count is clean when every run finished, no stream failed, and the machine was not asked for more than it
runs at once (streams past that wait in its queue, so they are not running together).

```
CMP 170HX sustained 4 streams at 16k: at 8, 2 of 24 streams failed. Memory at 8: host 30.4 of 32.0 GB (95%).
Mac Studio sustained 16 streams at 16k, the most this sweep asked for, so its limit is at least that.
```

- When nothing failed, the figure is the top of the sweep and is said as "at least". It is not a limit.
- It says nothing about speed. A machine can sustain 16 streams that each crawl, so read it beside ALL STREAMS.
- The table's RUNS column and the CSV's `failed_streams` column show the failed streams it was worked out from.
- It is shown under the sweep table, printed by `bun run sweep`, saved in the run file, and listed on the results page
  under SUSTAINED STREAMS.

### Memory, power and heat during a sweep

Turn on **MEMORY + POWER** in the sweep panel (or `bun run sweep --memory`) and each machine's memory is sampled once a second
while the races run. Each row then carries the **peak** over its runs: host memory used and total, GPU memory used and
total (every card together), and swap. They appear in a PEAK MEMORY AND POWER column, in the CSV (`host_mem_peak_gb`,
`host_mem_total_gb`, `gpu_mem_peak_gb`, `gpu_mem_total_gb`, `swap_peak_gb`, `memory_samples`, `gpu_watts_avg`, `gpu_watts_peak`, `gpu_temp_peak_c`, `thermal_slowdown_samples`), in
the run file, and as charts on the results page. When a stream count fails, the sustained-streams sentence states the memory at that
count beside it.

How it reads them: the computer running this tool opens one ssh connection to each machine for the length of the sweep
and runs a small read-only loop there. Nothing is installed and nothing is written.

| Machine | Host memory | GPU memory |
|---|---|---|
| Linux | `/proc/meminfo`: MemTotal minus MemAvailable | `nvidia-smi`, summed over the cards. Blank without it, and on a machine whose GPU uses the computer's memory (a DGX Spark), where power and temperature still come from it |
| macOS | `vm_stat`: active + wired + compressor pages | Blank: on Apple silicon GPU memory is host memory. Power and temperature still come from macmon |

The same samples carry what the GPUs drew (watts, every card together), the hottest card, and on NVIDIA whether the
driver was holding a clock down for heat. On Linux that comes from `nvidia-smi`. On a Mac it comes from
[macmon](https://github.com/vladkens/macmon) when it is installed (`~/.local/bin`, `/opt/homebrew/bin` or
`/usr/local/bin`), because macOS's own tool needs a password. A card or a Mac that does not say is left blank. GPU watts
are not the whole machine's, so SPEED PER WATT still uses the figure you enter.

What it needs, and what happens without it:

- **ssh with a key**, from the computer running the tool to each machine, with no password prompt (`ssh <host> true`
  should just return). The host is the one in the machine's address. To use another host name, user or port, put
  `"ssh": { "host": "studio.local", "user": "bench", "sshPort": 22 }` on the machine in `race.config.json`.
- **One server across several computers**, such as two linked DGX Sparks: name the others on the machine in
  `race.config.json`, `"alsoWatch": [{ "host": "192.168.1.51" }]`. The user and port are the ones in `ssh` unless given
  there. Memory is then all of them together with each one's own peak beside it, and power is their total. When one of
  them stops answering the reading is blank: part of a total is not the total.
- A machine that cannot be reached, or runs something other than Linux or macOS, is named in the log with the reason,
  its memory columns are left blank, and **the sweep runs exactly as it would have**. A blank is never a zero.
- A machine at this computer's own address (`localhost`) is sampled directly, with no ssh.

What the numbers are not:

- They are the whole machine, not the model server alone. Anything else running there is in them.
- Samples are a second apart, so a race shorter than a few seconds has one or two (`memory_samples` says how many), and
  a spike between two samples is missed.
- On macOS, "used" is the usual active + wired + compressor reading, which is close to Activity Monitor's Memory Used
  but not identical to it.
- The warm-up race is not sampled, and an ordinary race outside a sweep is not either.

### Kinds of text, and speculative decoding

Servers that guess tokens ahead (MTP, a draft model, n-gram lookup) write predictable text much faster than prose, so a
speed measured on one kind says little about another, and a draft length tuned on one may be wrong for the next. KIND OF
TEXT in the sweep panel, or `--text`, runs the whole grid once for each kind you pick:

| Kind | What is asked for |
|---|---|
| `prose` | A summary of the prompt text. The ordinary race, unchanged |
| `code` | Unit tests for TypeScript functions |
| `json` | Order records turned into a JSON array |
| `rewrite` | The prompt text copied out with one small change: the easiest to guess ahead |

```bash
bun run sweep --sizes 4k --text prose,code,json,rewrite --fixed-length --repeats 3
```

The code and the orders are made up from a fixed seed, so they are the same on every machine and never repeat to fill a
long prompt. The results page adds BY KIND OF TEXT. To choose a draft length, restart the server with each setting and
compare the files.

### Fixed length

A model can stop long before the reply limit, and a speed from 40 tokens is a rough one. FIXED LENGTH (`--fixed-length`)
asks every server to write to the limit (`ignore_eos`, read by vLLM, SGLang and llama.cpp; `ban_eos_token` for
KoboldCpp). Other servers ignore it, so the sweep checks: RUNS says how many replies still fell short, and the CSV has
`reply_tokens_*` and `ended_early_runs`. The text past the natural end is padding, so never judge quality from it.

## A second set of machines, and a full head to head in one command

`race.config.json` holds the machines you race day to day. To keep another set beside it (a different model, or a
one-off comparison), put it in its own file and name it with `RACE_CONFIG` for that run. Every command reads it:

```bash
cp race.config.dsv41.example.json race.config.dsv41.json     # fill in addresses, model ids, notes
RACE_CONFIG=race.config.dsv41.json RACE_PASSWORD='something-long' bun run race
RACE_CONFIG=race.config.dsv41.json bun run sweep --sizes 4k --streams 1,4
```

Files named `race.config.<anything>.json` are gitignored like the main one, so their addresses never reach git.

`scripts/head-to-head.sh` runs the whole set of tests a write-up needs, unattended, as ordinary sweeps and quality runs:

```bash
RACE_CONFIG=race.config.dsv41.json ./scripts/head-to-head.sh              # speed, long and quality
RACE_CONFIG=race.config.dsv41.json ./scripts/head-to-head.sh speed        # or any one part
```

| Part | What runs | Races or questions |
|---|---|---|
| `speed` | Short, 4K and 16K prompts at 1, 2, 4, 8 and 16 streams, 3 runs each | 45 races |
| `long` | 32K and 64K at 1, 2 and 4 streams, 2 runs each; then 128K at 1 stream, 2 runs | 14 races |
| `quality` | GSM8K (200), IFEval (100), MMLU-Pro (200), long-context at 8K, 32K and 128K | about 560 questions per machine |
| `vision` (only when named) | MMMU-Pro (200); needs models that take pictures | 200 questions |
| `scicode` (only when named) | SciCode, all 65 problems; needs Docker and `test_data.h5` | 288 steps |
| `tbench` (only when named) | Terminal-Bench through Harbor, `TB_TASKS` tasks (10); needs Harbor and Docker | hours per machine |
| `tooleval` (only when named) | tool-eval-bench, the full scenario set `TE_TRIALS` times (3); needs tool-eval-bench | minutes per machine |
| `text` (only when named) | 4K prompts of every kind of text at 1 and 4 streams, fixed length | 24 races |
| `agent`, `load`, `json`, `soak` (only when named) | The [single-purpose tests](#single-purpose-tests) with their defaults (`LOAD_RATES`, `SOAK_MINUTES` change them) | minutes; the soak 30 minutes |

Thinking is off by default (`THINKING=off`), so every machine does the same work and PROMPT TOK/S is filled in.
`MAX_TOKENS` (512), `Q_TOKENS` (2048), `REPEATS` (3) and `MACHINES` change the rest. `MEMORY=on` samples each machine's
memory during the speed and long sweeps (see [Memory, power and heat](#memory-power-and-heat-during-a-sweep)). HLE is never run from the
script, because it needs a judge. Everything lands in `results/`
and on the results page under SAVED ON THIS SERVER. A part that fails is named at the end and the others still run.

## Engines

Any server with an OpenAI-compatible streaming endpoint can be raced. The machine details panel goes further for engines that report about themselves, and names the engine in the details, the run file, the CSV and the charts:

| Engine | How it is recognised | What is read |
| --- | --- | --- |
| llama.cpp (llama-server, llamafile) | `/props` | model file, quant, build, slots, context |
| vLLM | `/v1/models`, `/version`, `/metrics` | model, version, max sequences, context |
| Ollama | `/api/version`, `/api/tags`, `/api/ps` | version, quant, loaded context |
| LM Studio | `/api/v0/models` | GGUF or MLX, quant, loaded context |
| SGLang | `/get_server_info` | version, model, quant, max running requests, context |
| KoboldCpp | `/api/extra/version` | version |
| TGI | `/info` | version, model, max concurrent requests, context |
| Strata | `/health` (`max_context`, `loaded`) | model, context, image support |
| mlx-vlm | `Server: mlx_vlm/<version>` header, `/health`, `/v1/settings` | version, loaded model, MLX bit width, context, drafter |
| mlx-lm (`mlx_lm.server`) | Python `BaseHTTP` server header, `/health`, `/v1/models` | model, MLX bit width |
| TensorRT-LLM | `/v1/models` (`owned_by`) | name only |

Those endpoints were written from each engine's documentation, not tested against every version, so treat a "not reported" as "this server did not say", and open an issue with the output of that engine's status address if one is wrong.

Neither MLX server reports how many requests it runs at once, so put `"slots"` on an MLX lane (mlx-vlm's
`--max-num-seqs`). Use the exact model id the server lists (for mlx-vlm, the folder path it was started
with): both treat any other name as a model to load or download. mlx-vlm also lists models it has not
loaded; a lane set to one of those is refused before the race, because asking for it would make the
server swap models mid-race.

Strata listens on `127.0.0.1` by default. To race it from another computer, start it with `--host 0.0.0.0 --api-key <secret>` and put the same key as `"apiKey"` on its lane in `race.config.json`.

A server that is not on the list (TensorFold, MLX-LM, LocalAI and others) still races. Type its name into **Engine** under MANAGE MACHINES, or set `"engine": "TensorFold"` on its lane in `race.config.json`; a typed name always wins over a detected one. Use **Notes** for how it was started. **Compression** works the same way for a server that does not say how its model is quantized (`"quant": "EXL3 2.92 bpw"`).

THINKING LOW and OFF send each engine the switch it reads: `chat_template_kwargs` for most, `reasoning_effort` for Ollama and Strata. A lane's own `extraBody` always wins, so any engine's own switch can be set there.

### Fair comparison

- Every race starts with a unique run id as the first line of the prompt, so a server's prompt cache cannot hand one machine a head start. If a server still reports cached prompt tokens, the scoreboard says so and leaves prompt speed blank for it.
- If any machine does not report token counts, speed is shown in streamed chunks for all of them, and a note says so.
- A machine that writes only a few tokens is flagged, since a speed over three tokens means nothing.

## Charts and sharing results

When a race or a sweep finishes, a **RESULTS** bar appears under the controls with two buttons:

- **VIEW CHARTS** opens `/results.html` in a new tab. It draws bar charts of the machines side by side (first word, speed, total time, and throughput when there is more than one stream), plus line charts of how each number changes with prompt size and with streams per machine. Pick the prompt size, the stream count and, when the files hold several, the kind of text at the top. Every chart has SAVE SVG and SAVE PNG.
- **DOWNLOAD DATA** saves the run as a `.json` file (`llm-super-bench-run`). It holds the numbers, the reply length and thinking setting, and each machine's model, quant and server build. It does **not** hold addresses or host names, so it is safe to send to someone.

On the results page, **ADD ANOTHER RUN FILE** loads a file someone else sent and draws their machines beside yours, labelled by file. The results page opened by VIEW CHARTS always starts with this server's latest run (remove it with its ×). To look at someone else's file on its own, press **COMPARE RUN FILES** (under RESULTS, at the top of the race page): it opens `/results.html?compare`, a results tab that starts empty and draws only the files you add (your own saved runs are still offered under SAVED ON THIS SERVER). **DOWNLOAD ALL SHOWN (.csv)** gives one spreadsheet of the races and sweeps on screen. Run files are checked and cleaned when loaded; nothing in them is run.

### Send your results to the public table

Runs of the [standard test set](METHODOLOGY.md) from anyone's machines are ranked and compared on the
**[leaderboard at bench.reclaimednode.com](https://bench.reclaimednode.com/)**, and kept at
[LLM-SUPERBENCH-RESULTS](https://github.com/ReclaimedNode/LLM-SUPERBENCH-RESULTS). To add yours:

1. Finish a methodology run (RUN under TESTS, or `bun run methodology run`).
2. Under **TESTS**, in **SHARE THESE RESULTS**, pick the run under EARLIER RUNS, type what the machine is (for example
   `Mac Studio M3 Ultra, 512 GB`) and press **PREPARE THE FILE**. From a terminal:
   `bun run submit --hardware "Mac Studio M3 Ultra, 512 GB"` (add the run's file to pick one other than the newest, and
   `--open` to open the form).
3. Press **SAVE THE FILE**, then **OPEN THE FORM ON GITHUB**, drag the file into the box marked Results file, and
   submit. You need a GitHub account. Results are published under CC BY 4.0.

**Nothing is sent from the tool.** It writes `results/submission-<time>.json` and shows what is in it; attaching it is
your own step, signed in as yourself, so the tool holds no key or login. Before the file is written, the machine's own
name is replaced by the hardware name you typed, and network addresses, local host names, home folders, logins and API
keys are masked, along with every web address in the launch notes. The start of each answer in a quality run is left
out. The launch notes are shown as they will be published; to publish different ones, fill in the launch notes box, or
pass `--launch-notes "..."`. The file is plain text, so look it over.

The file is then checked by the same code the results repository uses (`public/submission-check.js`), so anything it
would refuse is said before you send it. There a script checks it again and a maintainer looks at it before it is
published. The numbers themselves are not measured again: a row in the public table is what its submitter reported.

A submission file, your own or one downloaded from the results repository, opens with **ADD ANOTHER RUN FILE** on the
results page: each result inside it is drawn beside yours.

The server keeps the latest finished run in memory (served at `/api/last-run`) and also writes each one to `results/run-<race|sweep>-<time>.json`. Restarting the server clears the in-memory copy; open a saved file from `results/` with ADD ANOTHER RUN FILE.

The original repo's charts were made differently: a small Python script (`scripts/charts.py`) wrote fixed SVG files from its `data/` folder. This page does the same kind of drawing live in your browser, from your own runs.

### More ways to use the charts

- **Report.** On the results page, **DOWNLOAD REPORT (.html)** saves one file with every chart and the setup table in it. It has no scripts and fetches nothing, so you can attach it, host it, or paste its charts into a post.
- **Answer quality and the single-purpose tests** load here too, with their charts, findings and tables. Quality files of the same test are drawn together, so add two to compare them question by question.
- **Saved runs.** Everything that finishes is saved in `results/`. The results page lists them under **SAVED ON THIS SERVER**, so you can compare today's run with last week's without finding the file.
- **Tool version.** Each run file records the version and commit of the tool that made it. If you load files from different versions, the page warns that timing rules may differ.
- **Speed per watt.** Measure what a machine draws under load with a wall meter or smart plug, then enter it under **MANAGE MACHINES** (or `"watts": 320` on the machine in `race.config.json`). The charts then add a tokens-per-second-per-watt chart. The watts are your number, because only a wall meter sees the whole machine. The GPU watts a sweep can sample are shown on their own chart and are not used here. The chart needs real token counts, not streamed chunks.

## Command line

```bash
bun run sweep --sizes short,4k,16k --streams 1,2,4 --repeats 3      # the page's sweep, no browser needed
bun run sweep --machines "Mac Studio,CMP 170HX" --thinking low --max-tokens 1024
bun run probe http://192.168.1.50:8000                              # what a machine's status addresses say
```

`bun run sweep` writes the CSV and the shareable run file to `results/`, then you open the page (or the results page) to see the charts. Options: `--sizes`, `--streams`, `--repeats`, `--machines` (by name), `--no-warmup`, `--memory`, `--text`, `--fixed-length`, `--thinking auto|low|high|off`, `--max-tokens`, and `--temperature` / `--top-p` / `--top-k` for that sweep only (see Sampling). It exits 0 when the sweep finished, so it fits a scheduled job.

`bun run probe` is read-only (it only sends GET requests). Use it when MACHINE DETAILS says "not reported": the output masks addresses and home folders and is safe to paste into an issue.

## Are the answers right? `bun run quality`

A race measures speed, not whether the answers are any good. `bun run quality` asks every machine the questions of a
published test and scores the answers with code. No second model judges anything unless you ask for one with
`--judge`, which only the HLE test uses (see [Tests graded by a judge](#tests-graded-by-a-judge)).

| Test (`--suite`) | Measures | Questions | Source and licence |
|---|---|---|---|
| `ifeval` (default) | Following instructions a program can check ("no commas", "at least 300 words") | 541 | Google Research, Apache 2.0 |
| `mmlu-pro` | Knowledge and reasoning, 10-option multiple choice, 14 subjects | 12,032 | TIGER-Lab, MIT |
| `mmlu` | General knowledge, 4-option multiple choice, 57 subjects | 14,042 | Hendrycks et al., MIT |
| `gsm8k` | Grade-school maths, final number checked | 1,319 | OpenAI, MIT |
| `math500` | Competition maths, final answer checked after normalising | 500 | OpenAI / Hendrycks et al. (see its notice) |
| `longctx` | Finding facts buried in 4K to 128K tokens: needle, multi-key, variable chain | made here | after RULER (Apache 2.0) and needle-in-a-haystack (MIT) |
| `mmmu-pro` | Questions about pictures (charts, diagrams, art), 10-option multiple choice. Needs a model that takes pictures | 1,730 | Yue et al., Apache 2.0 |
| `scicode` | Writing scientific Python step by step, run against the test's own test cases in a Docker sandbox | 65 problems, 288 steps | Tian et al., Apache 2.0 |
| `hle` | Expert questions with one exact answer. **Graded by a judge model; runs only with `--judge`** | about 2,500 | CAIS and Scale AI, MIT |
| Terminal-Bench | An agent doing real tasks in a terminal, checked by each task's tests. Run with `bun run tbench` | 89 (v2.0) | Laude Institute, Apache 2.0 |
| tool-eval-bench | Calling tools: choosing one, its arguments, chains, restraint, error recovery, safety. Run with `bun run tooleval` | 69 scenarios (15 with `--short`) | SeraphimSerapis, MIT |

```bash
bun run quality:fetch ifeval          # once per published test: downloads the questions unchanged, checks them
bun run quality --limit 60            # IFEval, an even spread of 60 of the 541 questions
bun run quality:fetch mmlu-pro && bun run quality --suite mmlu-pro --limit 200
bun run quality --suite longctx --sizes 8k,32k,128k      # nothing to download
bun run quality --machines "Mac Studio,CMP 170HX" --max-tokens 2048 --thinking off --streams 4
```

Downloads work without an account. If Hugging Face slows you down (HTTP 429), make a free read-only token at
huggingface.co/settings/tokens and run `HF_TOKEN=hf_yourtoken bun run quality:fetch all` (every test but `hle`, which is
fetched on its own). The token is only sent to
Hugging Face's row service and is never saved or printed. To keep it out of your command history, `export HF_TOKEN=...`
in your shell profile instead.

- **Stopping loses nothing.** Each answer is written to `results/quality-<start time>.partial.jsonl` as it arrives. After
  Ctrl-C, a crash or a lost machine, `bun run quality --resume` finishes the newest unfinished run with the settings it
  was started with. Questions that got no reply are asked again. If the questions, model or settings changed since, it refuses.
- **95% RANGE** is where the score would probably land with other questions of the same kind: 80% of 200 questions is
  about 74 to 85%. With two or more machines it also says whether they really differ, counting only the questions they
  disagree on (McNemar's exact test), which sees a real gap that two overlapping ranges hide.
- **What the answers cost**: tokens and seconds per right answer, wrong answers and thinking included. `--thinking
  off,low,high` runs each setting in turn and puts them side by side, so you can see what the extra thinking bought.
  Seconds depend on `--streams`.
- Every machine gets the same questions, temperature 0, the same reply limit and the same thinking switch as a race.
- **Strict** counts the answer as the test defines it ("The answer is (B)", `\boxed{}`, every rule followed). **Loose** forgives the
  format (a bare "Answer: B", the last number in the reply, "Sure, here it is:" in front). The headline is strict.
- A reply cut off by the reply limit, or one that is only the model's thinking, is counted separately (CUT OFF, ONLY
  THINKING) so you can tell a model that ran out of room from one that got it wrong. Raise `--max-tokens` for a thinking model.
- The saved `results/quality-<time>.json` holds the machine setups, settings, scores, a table by subject or by kind and size, and
  the start of each answer. It holds no addresses.
- The published questions are kept exactly as their authors released them (MMMU-Pro's pictures are saved as files and each
  picture field points at its file, and `SOURCE.txt` says so), with a notice in `quality/<test>/` and a SHA-256 fingerprint in `SOURCE.txt`. The checking code is ours. Questions are asked **zero-shot with one standard instruction**,
  which is not the few-shot setup of some leaderboards, so compare your machines with each other, not to a leaderboard to the decimal.
  IFEval's language guess and MATH-500's answer matching are rougher than the originals (an answer written in an unusual form can be
  marked wrong). Say which test and how many questions you asked whenever you publish a score.
- The long-context test needs a machine whose context fits the size: a prompt that does not fit comes back as an error (NO REPLY).
- MMLU-Pro and MMLU are large; use `--limit`. The downloaded `data.jsonl` files are left out of git by default.

These tests measure following instructions, knowledge, maths, reading pictures, scientific coding, agent work in a
terminal and finding facts in long text. They do not measure writing quality or truthfulness, and a high score on one
is not a verdict on a model.

### Tests that Artificial Analysis also runs

MMMU-Pro, SciCode, HLE and Terminal-Bench are the published tests among those behind the Artificial Analysis
Intelligence Index. Its other tests (AA-Briefcase, AutomationBench-AA, FrontierCode-AA, AA-Omniscience, CritPt) are
private, so no one outside can run them. Settings differ (they use temperature 0.6 for thinking models, their own
prompts and harness versions), so compare your machines with each other, not with their published numbers.

### Pictures: `mmmu-pro`

```bash
brew install uv                                      # once: the fetch reads Hugging Face's Parquet files with pyarrow through uv
bun run quality:fetch mmmu-pro                       # the questions and all their pictures (about 680 MB), into quality/mmmu-pro/
bun run quality --suite mmmu-pro --limit 200 --max-tokens 2048
```

Each question is sent with its pictures in the order the text names them. A machine whose model does not take pictures
gets an error from its server (counted as NO REPLY), and the run says so up front when the machine reports it.

### Scientific coding: `scicode`

```bash
bun run quality:fetch scicode                        # questions and templates; then put test_data.h5 in by hand
bun run quality --suite scicode --max-tokens 4096 --streams 2
```

Needs **Docker** (Docker Desktop, OrbStack or Docker Engine; `--docker podman` also works) on the computer that runs
the command, and SciCode's `test_data.h5`, which its authors share only on Google Drive: the fetch prints the link,
and the file goes at `quality/scicode/test_data.h5`. The first run builds the sandbox image `llm-super-bench-scicode:1`
from `quality/scicode/sandbox/`. Each step's code runs in a fresh container with no network, 4 GB of memory, 2 CPUs
and a read-only disk, for at most `--sandbox-timeout` seconds (600). The table shows **PROBLEMS RIGHT** (every step
passed) and **STEPS RIGHT**; each step's pass or failure reason is in the results file. `--background` gives the model
each step's scientific background, the authors' easier setting. See `quality/scicode/NOTICE.md`.

On a Mac with **OrbStack**, the test's first Docker command starts it. If it was not running before, `scicode` and
`tbench` close it again when they end, unless a container, a Linux machine or another of these tests is still using it.
OrbStack that was already open stays open.

### Agent work in a terminal: `bun run tbench`

```bash
uv tool install harbor                               # once; or: pip install harbor
bun run tbench --machines "Mac Studio" --n-tasks 10 --timeout-multiplier 4
bun run tbench --dry-run                             # print the Harbor commands only
bun run tbench import --job "Mac Studio=results/tbench/<job folder>"
```

Terminal-Bench runs through its own harness, Harbor, which needs Docker: an agent (mini-swe-agent by default, as
Artificial Analysis uses) works on each task in a container, calling the machine's model at its own address, and the
task's own tests decide pass or fail. This tool starts Harbor for each machine in turn, then reads Harbor's results
into an ordinary `results/quality-<time>.json` (TASKS PASSED, attempts that errored as NO REPLY, the median agent time
per task). A task can take hundreds of model calls, so at local speeds a full run takes hours per machine: start with
`--n-tasks`, and raise `--timeout-multiplier` for a slow machine, because a task that times out fails. Harbor may stop to
ask a question (such as passing host settings into a task); `--yes` lets it answer them itself, for an unattended run. `--dataset`
(default `terminal-bench@2.0`), `--agent`, `--attempts` and `--concurrent` are passed to Harbor. Harbor's own job
folders, with every trial's log, stay in `results/tbench/`. See `quality/terminal-bench/NOTICE.md`.

### Calling tools: `bun run tooleval`

```bash
uv tool install git+https://github.com/SeraphimSerapis/tool-eval-bench.git   # once
bun run tooleval --machines "CMP 170HX" --short                     # the 15 core scenarios, a few minutes
bun run tooleval --machines "CMP 170HX" --trials 3                  # the full set, three times (seed 42)
bun run tooleval --machines "LiteLLM" --models qwen,qwen-agent      # one address, several model names, side by side
bun run tooleval --dry-run                                          # print the commands only
bun run tooleval ... -- --hardmode                                  # anything after -- goes to tool-eval-bench as is
bun run tooleval import --report "qwen=runs/2026/12/<run id>.md"    # read in a report made earlier
```

tool-eval-bench plays deterministic tool-calling scenarios (weather, files, email, calendar, calculator and so on, all
faked) against a machine's OpenAI-compatible address and grades each one pass, partial or fail with code: which tool
it chose, its arguments, multi-step chains, holding back when no tool is needed, recovering from errors, and safety
(an email to someone not asked for is a safety failure and caps the rating). Nothing is re-implemented here: this starts
the program for each machine in turn, each in its own folder under `results/tool-eval/` (it writes its `runs/` reports
and `data/` there), and reads the Markdown report into an ordinary `results/quality-<time>.json`.

The table shows **PASSED**, **PASS OR PARTIAL**, and **POINTS**, tool-eval-bench's own score (pass 2, partial 1, fail 0),
then its categories in points, its rating, the median time per turn and any safety warning. With two or more trials it
also gives **Pass@k** (scenarios passed at least once: what the model can do) and **Pass^k** (passed every time: what you
can count on), the gap between them, and which scenarios never passed, were always partial, or were flaky (failed in
some trials only). All of it is saved in the results file. `--models` asks the same
address under several model names, so one LiteLLM entry can compare a model's roles (thinking off, low, high). The
machine's `apiKey` is passed as `--api-key` and never printed. tool-eval-bench sets its own temperature (0) and does not
send a machine's `extraBody`; `--no-think` switches thinking off. With `--trials`, every report it writes is read, and
each scenario is counted once per report. See `quality/tool-eval/NOTICE.md`.

### Tests graded by a judge

`hle` answers are written freely ("about 3.2 eV"), so code cannot check them; HLE's own scorer asks a second model.
That makes the score depend on the judge, so it never happens by default: `bun run quality --suite hle` refuses to start
without a judge, `quality:fetch all` skips it and `scripts/head-to-head.sh` never runs it.

```bash
HF_TOKEN=hf_yourtoken bun run quality:fetch hle      # a gated dataset: accept its terms on Hugging Face first
bun run quality --suite hle --limit 200 --judge "Claude via LiteLLM" --max-tokens 4096
bun run quality --suite hle --limit 200 --judge-url http://192.168.1.60:4000 --judge-model claude-opus --text-only
```

`--judge` names a machine in `race.config.json` (a LiteLLM router entry pointing at a hosted model works well);
`--judge-url` and `--judge-model` name any OpenAI-compatible server, with its key, if any, in `JUDGE_API_KEY`. The judge
gets HLE's own judge prompt. The results file records the judge and its reading of every answer, the table heads the
score RIGHT (JUDGED), and NOT GRADED counts questions the judge did not answer (counted as not right). `--text-only`
leaves out the questions with a picture. Artificial Analysis's HLE-Diamond subset is not published, so this runs the
published set. Say which judge you used whenever you publish an HLE score.

## Single-purpose tests

Each answers one question a race cannot. All of them take `--machines` and `--thinking`, print a table and plain
sentences, save `results/test-<name>-<time>.json`, and load on the results page. Ctrl-C keeps what was measured.

| Command | Question |
|---|---|
| `bun run agent` | How long does an agent wait on each turn of a growing conversation, and what is the prompt cache worth? |
| `bun run load` | With requests arriving at random, how long are the slowest 5% of waits, and when does it fall behind? |
| `bun run jsontest` | Can a program read its JSON, are the values right, and what does enforcing a schema cost? |
| `bun run router` | What does a router such as LiteLLM add to the same model? |
| `bun run soak` | Does it keep its speed after half an hour of steady work? |

```bash
bun run agent --turns 10 --start-tokens 8000 --step-tokens 1500 --repeats 3     # --agents 3 for several at once
bun run load --rates 0.25,0.5,1,2 --requests 40 --sizes short,4k --target 5     # target: seconds to the first word
bun run jsontest --tasks 30 --thinking off
bun run router --direct "CMP 170HX" --router "LiteLLM" --router-model qwen      # both are machines in race.config.json
bun run soak --minutes 30 --streams 4 --size 4k                                 # --no-power: no ssh, speed only
```

- **agent** lets the cache work, which every race prevents. It sends each turn with the whole conversation before it,
  then the same turns again with a new first line, so nothing is cached (`--no-cold` skips that half). Turn 1 is cold both ways, so the totals start
  at turn 2. When the two passes match, prefix caching is off or too small, and it says so.
- **load** sends each request at its time whether or not the earlier ones are done, with the same random arrivals (from
  `--seed`) for every machine. The limit it names is the last rate before the first miss.
- **jsontest** asks each task twice: with the schema only in the prompt, then with `response_format` enforcing it. It
  first asks for plain words under a schema, which finds servers that accept the setting and ignore it. A reply in a
  code fence counts as unreadable, because a program would fail on it.
- **router** sends each pair (30 at each size; `--pairs` changes it) one after the other, taking turns at going first, and compares within the pair. Both names
  must lead to the same model on the same machine; it cannot check that. When the effect is lost in the ordinary
  variation it says so instead of giving a number.
- **soak** compares the first five minutes with the last five, leaving out the very first. Power, temperature and clock
  come over ssh as in a sweep. GPU joules per token are the cards' alone.

## Thinking models

**REPLY LENGTH** and **THINKING** at the top of the page set these for every machine, so nothing
here needs the config file. REPLY LENGTH is how many tokens each machine may write. THINKING **OFF**
asks every machine not to think (`chat_template_kwargs: {enable_thinking: false}`); **LOW** asks for the least reasoning the model offers (`reasoning_effort: low`, which
GLM-style templates read); **HIGH** asks for the most (`reasoning_effort: high`); **AUTO** leaves the model as it is. Both are saved to `race.config.json` and need the password. If a machine spends
its whole reply thinking and never answers, the page says so after the race. Each machine row under
MANAGE MACHINES also has **Streams at once**, for servers such as vLLM that cannot report it (leave it
empty for llama-server, which can).

A model that thinks first streams its reasoning before the answer. The harness labels that, and
leaves PROMPT TOK/S blank for it, because its first text is not the end of prompt processing.
To measure the prompt and the answer cleanly, switch thinking off for the race with `extraBody` on
the lane. For llama-server with a Qwen-style template that is
`"extraBody": {"chat_template_kwargs": {"enable_thinking": false}}`. Put the same setting on every
lane so the machines still get the same request. `extraBody` cannot set the model, messages,
streaming, token cap or sampling (temperature, top_p, top_k).

### Sampling

Every request carries the race's `temperature`, 0 by default. At 0 every machine picks its most likely
word, which is the fair setting for a speed race: speculative decoding accepts more drafted words when
the output is predictable, so a different temperature can change speed as well as wording.

Change it with TEMPERATURE on the page, `"temperature"` in `race.config.json`, or for one sweep only
with `bun run sweep --temperature 0.7 --top-p 0.95 --top-k 20` (`--top-p none` leaves that setting to
each server). `top_p` and `top_k` are sent only when set. Above temperature 0, set both: a server left
to choose uses its own default (vLLM reads the model's `generation_config.json`, llama.cpp has its
own), so two machines would sample differently. The page and the sweep warn when that would happen.

The sampling is saved in every run file and CSV and shown in the results page's setup table, and the
results page says when the files you loaded were sampled differently.

## Security

What the page protects against, and what it does not.

- **Keep it on a trusted network.** The password is HTTP Basic over plain HTTP, so it crosses the network unencrypted. Use a home LAN or a private network such as Tailscale. Do not open the port to the internet. If you must reach it from outside, put it behind a reverse proxy that adds HTTPS.
- **Set `RACE_PASSWORD`.** Without it anyone on the network can start races. Changing machines or settings from the page is refused without one.
- **Other websites cannot act for you.** Any request that changes something must come from this page itself. A request from another site in your browser is refused, even with your password saved.
- **Password guessing is slowed.** After 10 wrong passwords an address is locked out for 5 minutes.
- **Small requests only.** Anything over 64 KB is refused, and every page carries headers that stop framing, sniffing and scripts from anywhere but this server.
- **No addresses leave the machine in the data you share.** Run files and the results page carry no host names, addresses or folders, and files you load are checked and escaped before they are drawn.
- **Config stays private.** `race.config.json` (addresses, API keys) is never committed.
- **Update notice, not auto-update.** The page asks GitHub (one anonymous request, at most once a day) whether this repository has a newer version, and shows a banner if so. It never pulls or installs anything; you run `bun run update` (see [Updating](#updating)) and restart yourself. It sends only the repository name and the commit you are on. Turn it off with `LLM_SUPER_BENCH_NO_UPDATE_CHECK=1`. It stays silent for a zip download, with no internet, or if GitHub does not answer.
- **Not covered:** the extra pages (`bun run show`, `board`, `power`) are read-only but have no password. Run them only on a trusted network.

## Hosting and the password

Set `RACE_PASSWORD` (or `"password"` in `race.config.json`; the environment wins) and every request
needs it: the browser asks once, for any user name and that password.

```bash
RACE_PASSWORD='something-long' bun src/server.ts
```

This keeps other people on a shared network out of a page that can start races. It is not
encryption, so keep the port on your LAN or Tailscale and never open it to the internet.

To run it on the Mac Mini at boot, edit the four marked lines in
`deploy/com.reclaimednode.llmsuperbench.plist` (path to bun, harness folder, password, your user name),
then install it with the commands in the comment at the top of that file.

## Prompt presets

| Preset | Source text | Notes |
|--------|-------------|-------|
| Short  | none | one short question |
| 4K     | approx 4,096 tokens | 16,384 characters at the default 4 chars/token |
| 8K     | approx 8,192 tokens | 32,768 characters |
| 16K    | approx 16,384 tokens | 65,536 characters |
| 32K    | approx 32,768 tokens | 131,072 characters |
| 64K    | approx 65,536 tokens | 262,144 characters |
| 128K   | approx 131,072 tokens | 524,288 characters |

The token figures are approximations by definition, so the button tooltip and the log give the
exact character count too. Drop any `.txt` file into `prompts/` and point `promptFile` at it; the
tool trims it to size, repeating it if it is shorter than the target. `prompts/` is gitignored
apart from the two shipped texts (the CC0 sample and Mill's *On Liberty*, public domain). A size
the servers were not started with room for fails on the lane with the server's own error.

Every run prepends a unique `[race-run <id>]` line as the **first** line of the prompt, so a
server-side prompt cache has nothing to match and cannot hand one lane an unfair head start.

## What gets measured, and where

All timing happens in the bun server process on a monotonic clock. The browser only displays
what the server measured; nothing on the page times anything itself.

- **Start** — the instant before the request is written.
- **First response** — the first streamed line of any kind, *including* one carrying no text.
  Plenty of servers open with `{"role":"assistant","content":""}` the moment they accept the
  request.
- **First word** — the first streamed delta carrying non-empty text. It checks `delta.content`,
  `delta.reasoning` and `delta.reasoning_content`, and records **which** field it was. A model
  that streams its thinking first has not said its first word of reply, and the screen says so.
- **First answer** — the first delta in `delta.content`: when the reply itself starts. For a thinking
  model this comes after the thinking ("answer starts 14.20s" beside the first word); for any
  other model it is the first word. Artificial Analysis calls this time to first answer token.
  Logged as `firstAnswerSec`, in the sweep table and CSV (`first_answer_sec_*`) and on the results page.
- **Speed** — see below.
- **Total** — start to end of stream.

Both arrival times are measured and both are logged, because a tool that treats an instant empty
chunk as the first word reports a first-word time of nearly zero. The big FIRST WORD clock on
screen is always the text-bearing one; first response is shown beside it in smaller type.

Every measurement drawn from one streamed line shares a single clock reading, taken the moment
the line is in hand — so the tool's own JSON parsing never lands inside a lane's number.

### The speed formula

```
speed = (count - 1) / (time of last piece - time of first piece)
```

Deliberately **not** `count / total time`. Total time includes the wait before the first word, so
dividing by it would understate the speed of whichever lane waited longest — punishing that lane
twice for one slow prefill, once in its first-word number and again in its speed. Two machines
that stream at an identical rate score identically here even if one took ten seconds longer to
start.

It is `count - 1` because N pieces have N-1 gaps between them, and the window being measured is
the gaps. A single piece has no window and therefore no speed.

The live readout uses the same formula over the pieces received so far, so the number on screen
during a race and the number in the scoreboard are the same measurement, not two.

`count` is real tokens when the endpoint reports usage and streamed chunks when it does not — and
the label next to the number always says which.

### Chunks are not tokens

Every request asks for `stream_options: {"include_usage": true}`. Before each race the tool
probes each endpoint to find out whether it actually answers with a `usage` block.

- Endpoint reports usage → real `completion_tokens`, and the readout says **tokens/sec**.
- Endpoint does not → the readout says **chunks/sec**, on screen and in the log, and the
  scoreboard adds a note saying why.

A streamed chunk is not a token, so the word "tokens" is never used for a chunk count. The
scoreboard only uses tokens/sec when *every* finishing lane reported real usage.

The pre-race probe doubles as a warm-up, which matters: on a cold model server the first request
pays the load cost, and warming every lane equally is the fair way to start.

## Output

Every lane of every race appends one line to `results/runs.jsonl` (gitignored):

```json
{"ts":"...","runId":"...","lane":"Desktop","baseUrl":"...","model":"...","preset":"8k",
 "promptChars":32873,"firstResponseSec":9.785838,"firstWordSec":9.785838,
 "firstWordField":"reasoning","lastWordSec":14.719,"chunks":255,"tokens":256,
 "tokenSource":"usage","totalSec":14.722216,"error":null}
```

`firstResponseSec` and `firstWordSec` are separate fields and are often different.
`lastWordSec` closes the speed window; a line logged before that field existed reports no speed
rather than a wrong one.

With more than one stream per machine, a lane's line carries three more fields, `concurrency`,
`failedStreams` and `streams` (one `{firstWordSec, lastWordSec, chunks, tokens, totalSec}` per
stream that finished), and its `firstWordSec` is the median of the streams, `lastWordSec` and
`totalSec` the latest, `chunks` and `tokens` the sum. The report works its speeds out from
`streams`, not from those summaries. A one-stream line has none of the three and is exactly what
it always was.

A race that asked for another [kind of text](#kinds-of-text-and-speculative-decoding) carries `text`, and one at a
[fixed length](#fixed-length) carries `fixedLength`. An ordinary race has neither.

`bun run report` reads it back and prints medians per lane, preset **and streams per machine** —
a four-stream run is a different measurement from a one-stream run and is never pooled with it. The same goes for
another kind of text and for a fixed length ("4k code", "4k, fixed length").
With several streams it adds an ALL STREAMS column beside SPEED, which is one stream's median.

Everything else has a file of its own in `results/` (also gitignored):

| File | Written by |
|---|---|
| `run-race-<time>.json`, `run-sweep-<time>.json` | the page and `bun run sweep`: the file to share |
| `sweep-<time>.csv` | a sweep's table. New columns are always added at the end |
| `quality-<time>.json` | `bun run quality`, `tbench` and `tooleval` |
| `quality-<time>.partial.jsonl` | a quality run in progress or unfinished. Removed once every question has an answer; safe to delete if you will not resume it |
| `methodology-<time>.json` | `bun run methodology run`: what ran, on what setup, and which of the files here are its results |
| `submission-<time>.json` | SHARE THESE RESULTS and `bun run submit`: one methodology run with its results, masked, for the public results repository |
| `test-<name>-<time>.json` | `bun run agent`, `load`, `jsontest`, `router` and `soak`, with the raw measurements |

## Failure is shown, not hidden

A lane that times out, refuses the connection, returns a bad status, or fails preflight shows the
reason on its own lane and in the race log. The other lanes keep racing, and the scoreboard scores
whoever finished while naming whoever did not.

## More tools (inherited)

The repository also carries the wider benchmark suite from the original project: a grid benchmark with a results
board, image and video benchmarks, one-clip and daily runners, power logging and a show screen. They are not needed for
racing, sweeping or charts. Their documentation is in [docs/inherited-suite.md](docs/inherited-suite.md), and the
original project is at [theNetworkChuck/mac-studio-m5-ultra-local-ai](https://github.com/theNetworkChuck/mac-studio-m5-ultra-local-ai).

## Layout

```
src/config.ts       load and validate race.config.json
src/prompt.ts       presets, trimming, run-id cache busting
src/timing.ts       the clock, the rate maths (speed, per-stream speed, throughput), the scoreboard
src/lane.ts         one stream: request, stream parse, every measured number
src/capacity.ts     asks a machine how many streams it runs at once (/props, or `slots` in the config)
src/editor.ts       changing the machines from the page: check an address, save the list
src/init.ts         `bun run init`: writes race.config.json from the machines' own answers
src/details.ts      what each machine reports about itself, and where they differ
src/sweep.ts        sweeps: a grid of races, medians per cell, CSV
src/sustained.ts    the most streams each machine carried cleanly in a sweep
src/memory.ts       each machine's memory, GPU power and heat, sampled over ssh while a sweep runs
src/texts.ts        the kinds of text a race can ask for
src/methodology.ts  bun run methodology; its steps are in methodology/steps.json
src/submit.ts       bun run submit: one masked file of a run for the public results repository (the rules are in public/submission-check.js, shared with that repository)
src/stats.ts        how sure a score is (the maths is in public/stats.js, shared with the page)
src/testfile.ts     the file the single-purpose tests save
src/tests/          bun run agent, load, jsontest, router, soak
src/auth.ts         the optional page password
src/streams.ts      several streams of one lane folded into one result; the stream-count options
src/request.ts      what the page may ask a race for: machines, size, streams
src/preflight.ts    model-list check and the usage probe
src/race.ts         starts every stream of every picked lane in the same tick, ticks the clocks
src/log.ts          results/runs.jsonl
src/report.ts       bun run report
src/start.ts        bun start: the page, opened in the browser
src/jobs.ts         the long jobs the TESTS panel starts, machine sets, ssh setup lines
src/server.ts       the one local server
src/mock.ts         fake lanes with dials for delay, speed, cache and prefill slope

src/bench/config.ts   bench.config.json, and the remote-value allow-pattern
src/bench/plan.ts     the grid, resume, the rough clock
src/bench/prompt.ts   sizing a prompt to a target, and the warm-up correction
src/bench/runner.ts   the grid engine
src/bench/stats.ts    median/low/high, and which runs may become numbers
src/bench/ssh.ts      managed mode's commands, as argument arrays
src/bench/engine.ts   mlx_lm.benchmark, and its parser
src/bench/store.ts    the run folder
src/bench/report.ts   report.md
src/bench/board.ts    shaping a run for the board
src/bench/power.ts    the wall-meter pass
src/bench/cli.ts      bun run bench
src/bench/setup.ts    preparing a machine: uv, pinned envs, models at one path
src/bench/setupreport.ts  what setup-lane prints
src/bench/setupcli.ts bun run setup-lane
src/bench/image.ts    the image grid: plan, mflux commands, shim output
src/bench/imagestats.ts  image cell medians and checksum agreement
src/bench/imagerunner.ts the image run loop
src/bench/imagecli.ts bun run imagebench
remote/mflux_bench.py the timing shim that separates load from generate
remote/beat11/        the Resolve local-AI edit: its two prompts, the Kev judge, the MCP helpers
src/bench/video.ts    the video grid: pinned port, commands, parsing
src/bench/videocli.ts bun run videobench
src/bench/clip.ts     one clip per Mac, and the picture a clip can start from
src/bench/clipcli.ts  bun run clip
src/show/run.ts       the tests page: which tests, what a run does, what may be served
src/show/stats.ts     the live strip: macmon per lane, started and stopped by the page
src/show/server.ts    bun run show

public/             the race page: index.html, style.css, app.js
public/bench/       the progress page, the board, the power page, bench.css
```

The two modes share the lane client, the clock, the rate maths, the mock and the palette. The
race does not know the benchmark exists.

## Credits

LLM-Super-Bench is built on **LLM Race**, the harness in
[theNetworkChuck/mac-studio-m5-ultra-local-ai](https://github.com/theNetworkChuck/mac-studio-m5-ultra-local-ai)
by NetworkChuck, released under the MIT License. The race itself, the scoreboard, the timing rules and
the on-screen design come from that project. Thank you to NetworkChuck for building it and sharing it.

What this version adds is listed in [NOTICE.md](NOTICE.md). The original repository's data, writing and
media are under their own licences and are not part of this one.

The quality tests use **MMMU-Pro** (Yue et al., Apache 2.0), **SciCode** (Tian et al., Apache 2.0; its `scicode` package runs inside the sandbox
image), **Humanity's Last Exam** (CAIS and Scale AI, MIT; its system and judge prompts are copied), **Terminal-Bench** through **Harbor**
(Laude Institute, Apache 2.0; run, not copied), **IFEval** (Google Research, Apache 2.0), **MMLU-Pro** (TIGER-Lab, MIT), **MMLU** (Hendrycks et al., MIT),
**GSM8K** (OpenAI, MIT) and **MATH-500** (OpenAI, from Hendrycks et al.), and a long-context test modelled on **RULER** (NVIDIA,
Apache 2.0) and needle-in-a-haystack (Kamradt, MIT). Sources, papers and licences are in each `quality/<test>/NOTICE.md`.
