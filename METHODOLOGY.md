# Testing methodology

How machines are tested with LLM-Super-Bench, so that a number measured today can be measured again next year and
compared with one from a machine that does not exist yet.

It is a numbered list of steps and one command that runs them. The list is in
[`methodology/steps.json`](methodology/steps.json), and the command reads it, so what is written here is what runs.

```bash
bun run methodology check --machine "CMP 170HX"      # is everything ready? sends almost nothing
bun run methodology run   --machine "CMP 170HX"      # every core step, in order, unattended
bun run methodology resume                           # finish a run that was stopped
bun run methodology compare results/methodology-<first>.json results/methodology-<second>.json
bun run methodology list
```

Everything here can also be done from the page: `bun start`, then **TESTS**. Pick the machine and the steps, press
CHECK, then RUN. FINISH THIS RUN and COMPARE WITH work on the runs listed under EARLIER RUNS, and the questions M08 and
M10 need are a DOWNLOAD button away. The page runs exactly the commands shown here and shows their output.

## The one rule: steps are only ever added

- A step keeps its number and its exact command for good. New steps go at the end with the next number.
- A step is never edited, moved, renumbered or removed, even when a better one is added. The better one is a new step,
  and the old one stays, because old results are only worth keeping while the same test can still be run.
- A correction is a new step too. Say under [Notes on steps](#notes-on-steps) which step it follows and why.
- A new core step runs after the existing ones, so it cannot change the conditions they run in.

`bun test` enforces this. It reads every version of `steps.json` in Git's history and fails if any step that was ever in
it has changed. It also fails if a step would no longer send what it was defined to send: each step carries a fingerprint
of its prompts, questions and arrival times (**Inputs** below), and the run itself refuses to start when one does not match.
That leaves one thing to people: **if a change alters how a step is timed or scored, add a new step for it.**

## What is held still

| Held still | How |
|---|---|
| Every setting of a step | Written out in its command, so a changed default changes nothing |
| Temperature 0, top_p and top_k not sent, 4 characters per token, the prompt text (*On Liberty*), time limits | Pinned in `steps.json`. The run uses them whatever `race.config.json` says, and does not touch that file |
| Prompts, made-up texts, JSON tasks, arrival times | Made from fixed seeds and fingerprinted |
| Questions | The same ones every time. Downloaded sets are recorded by SHA-256 |
| Length of replies in the speed steps | Every reply runs to the limit, where the server supports it. The results say when one did not |
| Prompt cache | Defeated in every step except M05, which is about it |
| Heat left over from the step before | Fixed order, and 60 seconds of rest between steps |
| Company | One machine at a time. The server must be idle before each step: the run waits up to 5 minutes, and records it if it was still busy |

What cannot be held still is **recorded** in `results/methodology-<time>.json`: the engine, model file, quant, build,
slots and context the server reports, your notes, a fingerprint of the machine's extra request fields, the tool's commit,
and the computer that ran the test. A resumed run refuses to continue if any of the server's have changed.

## Before a run

1. **Test the model server's own address, never a router's.** A router can retry, or quietly send a request to another
   machine when one is busy. (M18 is the exception, and measures exactly that.)
2. **Take the machine out of use.** Stop or repoint everything that calls it: assistants, agents, dashboards, scheduled
   jobs. `check` reports requests in progress for vLLM and llama-server; other servers do not say.
3. **Write the launch command in the machine's notes** (MANAGE MACHINES, or `"notes"` in `race.config.json`): the exact
   model, context, parallel requests, speculative decoding, cache type and any patch. The server cannot report most of
   it, and a run without it cannot be set up again.
4. **Restart the model server**, so every run starts from the same state. The first step warms it up.
5. **Run from the same computer each time**, wired, with a Git copy of the tool that has no local changes.
6. Set up key-based ssh to the machine for memory, power and temperature (see
   [README](README.md#memory-power-and-heat-during-a-sweep)). Without it those are blank and everything else still runs.
7. Download the questions once: `bun run quality:fetch gsm8k && bun run quality:fetch mmlu-pro`.
8. `bun run methodology check --machine "<name>"`, and deal with every note it prints.

## Running

`run` does the core steps in order. Some take hours on a slow machine, and the soak alone is half an hour. Ctrl-C is safe:
`resume` carries on, keeping finished steps and the answers of a half-finished quality step. An interrupted speed step
starts over, because half of one is not a measurement.

Optional steps need something installed or take much longer. Name them: `--steps M13,M14`. For M18 also give the router:
`--steps M18 --router "LiteLLM" --router-model qwen`.

## What counts as a result

1. **Run the whole thing twice** on an unchanged setup, restarting the server in between.
2. **Compare the two.** A figure that repeats within its step's tolerance is a result. Scores are compared question by
   question instead, because two honest runs of 200 questions can differ by a few points by luck.
3. Keep both records. The first one is the **baseline** for that machine and setup.
4. After any change (a model, a quant, a flag, a driver, an engine version) it is a new setup: run it twice again, and
   compare it with the old baseline to see what the change did.

The tolerances are starting points chosen before any machine was measured this way, not properties of your hardware. When
a machine's own two runs differ by more, that spread is the finding: report it, and do not claim a smaller difference
between two machines than either one shows with itself.

### When a figure does not repeat

Look in this order: other requests on the server (the record's `busyBefore`), a setup difference (`compare` lists them), heat
(the temperature charts, and M12), memory pressure or swap, replies that stopped short of the limit, and a different tool
commit. Fix the cause and run that step again on both sides. Never pick the better of two runs.

## Publishing

Give the step numbers, the machine's setup and launch command, the tool's commit, how many runs, and the range as well as
the middle. Give the number of questions with every score. Say which steps failed or were skipped. Do not compare these
scores with a public leaderboard's: the prompts differ.

## Adding a step

1. Add it at the end of `methodology/steps.json` with the next number and today's date. Write out every setting.
   Set `"core": false` unless every machine should run it from now on.
2. Run `bun run methodology list` and `bun test`. The test prints the fingerprint to put in `inputs` and the text to add
   under [Steps](#steps).
3. Add a line under [Notes on steps](#notes-on-steps) saying why it was added.
4. If it needs a new command, its result file must be one the results page reads, and `figuresOf` in
   `src/methodology.ts` must know which of its figures should repeat.

Older machines do not have to be tested again: `compare` uses the steps two runs share. To bring one up to date, run only
the new step on it with `--steps`.

## Steps

### M01 Speed by size and streams

How fast does it answer and write, from a short question to 16K, for 1 to 16 users at once?

```bash
bun run sweep --machines "{machine}" --sizes short,4k,16k --streams 1,2,4,8,16 --repeats 3 --text prose --fixed-length --memory --thinking off --max-tokens 512 --temperature 0 --top-p none --top-k none
```

Core. Added 2026-12-17. Repeats within 5%. Inputs `3a246ac939b80e3a`.

### M02 Long prompts

How does it cope with 32K and 64K prompts, alone and for 4 users?

```bash
bun run sweep --machines "{machine}" --sizes 32k,64k --streams 1,4 --repeats 3 --text prose --fixed-length --memory --thinking off --max-tokens 512 --temperature 0 --top-p none --top-k none
```

Core. Added 2026-12-17. Repeats within 5%. Inputs `f29143ef89066b08`.

### M03 The longest prompt

How does it cope with 128K?

```bash
bun run sweep --machines "{machine}" --sizes 128k --streams 1 --repeats 3 --text prose --fixed-length --memory --thinking off --max-tokens 512 --temperature 0 --top-p none --top-k none
```

Core. Added 2026-12-17. Repeats within 5%. Inputs `411c3fe86db3f917`.

### M04 Speed by kind of text

How much does guessing tokens ahead help on prose, code, JSON and a copy?

```bash
bun run sweep --machines "{machine}" --sizes 4k --streams 1,4 --repeats 3 --text prose,code,json,rewrite --fixed-length --memory --thinking off --max-tokens 512 --temperature 0 --top-p none --top-k none
```

Core. Added 2026-12-17. Repeats within 5%. Inputs `173fddea8cd3c1bc`.

### M05 Agent conversation

How long does an agent wait on each turn, and what is the prompt cache worth?

```bash
bun run agent --machines "{machine}" --turns 10 --start-tokens 8000 --step-tokens 1500 --repeats 3 --agents 1 --max-tokens 128 --thinking off
```

Core. Added 2026-12-17. Repeats within 10%. Inputs `011a04b0d316f385`.

### M06 Realistic load

How long are the slowest waits when requests arrive at random?

```bash
bun run load --machines "{machine}" --rates 0.25,0.5,1,2 --requests 40 --sizes short,4k --target 5 --max-tokens 256 --seed 1 --thinking off
```

Core. Added 2026-12-17. Repeats within 20%. Inputs `d1f847654fcdebf4`.

### M07 JSON output

Can a program read its JSON, and are the values right?

```bash
bun run jsontest --machines "{machine}" --tasks 50 --max-tokens 1024 --thinking off
```

Core. Added 2026-12-17. Repeats within 10%. Inputs `c5bb97177c163157`.

### M08 Maths

Does it get grade-school maths right?

```bash
bun run quality --machines "{machine}" --suite gsm8k --limit 200 --streams 4 --max-tokens 2048 --thinking off
```

Core. Added 2026-12-17. Repeats within 10%. Needs: quality/gsm8k/data.jsonl.

### M09 Following instructions

Does it do what it is told?

```bash
bun run quality --machines "{machine}" --suite ifeval --limit 200 --streams 4 --max-tokens 2048 --thinking off
```

Core. Added 2026-12-17. Repeats within 10%. Inputs `59f3ab04119e0c0c`.

### M10 Knowledge and reasoning

Does it know things, across 14 subjects?

```bash
bun run quality --machines "{machine}" --suite mmlu-pro --limit 300 --streams 4 --max-tokens 2048 --thinking off
```

Core. Added 2026-12-17. Repeats within 10%. Needs: quality/mmlu-pro/data.jsonl.

### M11 Finding facts in long text

Does it still read carefully at 8K, 32K and 128K?

```bash
bun run quality --machines "{machine}" --suite longctx --sizes 8k,32k,128k --streams 1 --max-tokens 2048 --thinking off
```

Core. Added 2026-12-17. Repeats within 10%. Inputs `284756979cb54f25`.

### M12 Half an hour of steady work

Does it slow down once it is hot?

```bash
bun run soak --machines "{machine}" --minutes 30 --streams 4 --size 4k --max-tokens 512 --thinking off
```

Core. Added 2026-12-17. Repeats within 5%. Inputs `7e155d89481a3904`.

### M13 What thinking is worth

Does more thinking buy better answers, and at what cost?

```bash
bun run quality --machines "{machine}" --suite gsm8k --limit 200 --streams 4 --max-tokens 8192 --thinking off,low,high
```

Optional: runs only when named. Added 2026-12-17. Repeats within 10%. Needs: quality/gsm8k/data.jsonl.

### M14 Calling tools

Does it pick the right tool and use it properly, every time?

```bash
bun run tooleval --machines "{machine}" --trials 3 --seed 42 --no-think
```

Optional: runs only when named. Added 2026-12-17. Repeats within 10%. Needs: tool-eval-bench.

### M15 Work in a terminal

Can it finish real tasks as an agent?

```bash
bun run tbench --machines "{machine}" --yes --dataset terminal-bench@2.0 --agent mini-swe-agent --attempts 1 --concurrent 1 --n-tasks 10 --timeout-multiplier 4
```

Optional: runs only when named. Added 2026-12-17. Repeats within 10%. Needs: harbor, docker.

### M16 Pictures

Can it answer questions about pictures?

```bash
bun run quality --machines "{machine}" --suite mmmu-pro --limit 200 --streams 4 --max-tokens 2048 --thinking off
```

Optional: runs only when named. Added 2026-12-17. Repeats within 10%. Needs: quality/mmmu-pro/data.jsonl.

### M17 Scientific code

Can it write scientific Python that passes its tests?

```bash
bun run quality --machines "{machine}" --suite scicode --limit 65 --streams 2 --max-tokens 4096 --thinking off --sandbox-timeout 600
```

Optional: runs only when named. Added 2026-12-17. Repeats within 10%. Needs: quality/scicode/data.jsonl, quality/scicode/test_data.h5, docker.

### M18 What a router adds

How much slower is the same model through a router?

```bash
bun run router --direct "{machine}" --router "{router}" --sizes short,4k --pairs 30 --max-tokens 128 --thinking off
```

Optional: runs only when named. Added 2026-12-17. Repeats within 20%. Needs: a second machine entry for the router. Inputs `b04966d70ac9f149`.

## Sharing a run

A finished run can be added to the public results at
[LLM-SUPERBENCH-RESULTS](https://github.com/ReclaimedNode/LLM-SUPERBENCH-RESULTS), where the same steps on other
people's machines are kept:

```bash
bun run submit --hardware "Mac Studio M3 Ultra, 512 GB"     # the newest run; or SHARE THESE RESULTS under TESTS
```

It writes one file with the run's record and the results of every finished step, with the machine's name replaced by
the hardware name and anything that says where a machine is masked, and gives the address of the form to attach it
to. Nothing is sent by the tool. Because the steps never change, a run shared today still compares with one shared
next year: `compare` uses the steps two runs have in common. Put the launch command in the machine's notes before the
run, since it is what lets someone else set the same thing up. See "Send your results to the public table" in the
README.

## Notes on steps

Added to at the end, like the steps.

- 2026-12-17: M01 to M18 are the first set. Tests graded by a second model (HLE) are left out on purpose: their scores
  move when the judge does.
