#!/usr/bin/env bash
# The full head-to-head plan for a blog post, run unattended with the tools already in this repo.
# Every step is an ordinary `bun run sweep` or `bun run quality`, so the results land in results/ and
# show up on the page under VIEW CHARTS / SAVED ON THIS SERVER like any other run.
#
#   RACE_CONFIG=race.config.dsv41.json ./scripts/head-to-head.sh            # everything
#   RACE_CONFIG=race.config.dsv41.json ./scripts/head-to-head.sh speed      # one part
#   RACE_CONFIG=race.config.dsv41.json ./scripts/head-to-head.sh speed long quality
#
# Parts:
#   speed    short/4K/16K prompts x 1,2,4,8,16 streams, 3 runs each (45 races)
#   long     32K/64K prompts x 1,2,4 streams, 2 runs each (12 races), then 128K x 1 stream, 2 runs
#   quality  GSM8K 200, IFEval 100, MMLU-Pro 200, long-context fact finding at 8K/32K/128K
#
# Extra parts, run only when named (not in the default run):
#   vision   MMMU-Pro 200 (needs models that take pictures)
#   scicode  SciCode, all 65 problems (needs Docker and quality/scicode/test_data.h5; runs the model's code in a sandbox)
#   tbench   Terminal-Bench through Harbor, TB_TASKS tasks (needs Harbor and Docker; hours per machine)
#   tooleval tool-eval-bench, the full scenario set TE_TRIALS times (needs tool-eval-bench; minutes per machine)
#   text     4K prompts of prose, code, JSON and rewriting x 1,4 streams, every reply to the limit (shows speculative decoding)
#   agent    a 10-turn agent conversation with the prompt cache working, then the same turns cold
#   load     requests arriving at random at LOAD_RATES a second
#   json     JSON replies, with the schema asked for and then enforced
#   soak     SOAK_MINUTES of steady work, with GPU power and temperature
# HLE is never run from here: it is graded by a second model, so run it yourself with --judge.
#
# Settings (environment):
#   MACHINES     machine names to race, comma separated (default: every machine in the config)
#   THINKING     off | low | high | auto            (default off: same work on every machine, clean prompt timing)
#   MAX_TOKENS   reply length for the speed parts (default 512)
#   Q_TOKENS     reply length for the quality parts (default 2048)
#   REPEATS      runs per cell for the speed part (default 3)
#   TB_TASKS     tasks for the tbench part (default 10; empty for all)
#   TE_TRIALS    trials for the tooleval part (default 3)
#   LOAD_RATES   average requests per second for the load part (default 0.25,0.5,1)
#   SOAK_MINUTES length of the soak part (default 30)
#   MEMORY       on to sample each machine's host and GPU memory during the speed and long sweeps
#                (needs ssh from this machine to each one; default off)
#
# A sweep is capped at 60 races, which is why the grid is split into parts. Each part exits on its own
# failure without stopping the parts after it; the summary at the end says which ones did not finish.
set -uo pipefail
cd "$(dirname "$0")/.."

THINKING="${THINKING:-off}"
MAX_TOKENS="${MAX_TOKENS:-512}"
Q_TOKENS="${Q_TOKENS:-2048}"
REPEATS="${REPEATS:-3}"
PARTS=(${@+"$@"})
[ ${#PARTS[@]} -eq 0 ] && PARTS=(speed long quality)

if [ -n "${RACE_CONFIG:-}" ]; then
  [ -f "$RACE_CONFIG" ] || { echo "RACE_CONFIG=$RACE_CONFIG does not exist."; exit 2; }
  echo "Using machines from $RACE_CONFIG"
else
  echo "Using machines from race.config.json (set RACE_CONFIG to use another file)"
fi

# macOS ships bash 3.2, where "${list[@]}" of an empty list is an error under `set -u`. Every list that can be
# empty is therefore written ${list[@]+"${list[@]}"}, which is nothing at all when the list is.
machines=()
[ -n "${MACHINES:-}" ] && machines=(--machines "$MACHINES")
memory=()
[ "${MEMORY:-off}" = on ] && memory=(--memory)
failed=()

step() {
  local name="$1"; shift
  echo
  echo "=== $name ($(date '+%H:%M'))"
  if ! "$@"; then
    failed+=("$name")
    echo "!!! $name did not finish"
  fi
}

have() { [ -f "quality/$1/data.jsonl" ] || [ "$1" = ifeval ]; }

for part in "${PARTS[@]}"; do
  case "$part" in
    speed)
      step "speed: short/4K/16K x 1-16 streams" \
        bun run sweep --sizes short,4k,16k --streams 1,2,4,8,16 --repeats "$REPEATS" \
          --thinking "$THINKING" --max-tokens "$MAX_TOKENS" ${machines[@]+"${machines[@]}"} ${memory[@]+"${memory[@]}"}
      ;;
    long)
      step "long: 32K/64K x 1,2,4 streams" \
        bun run sweep --sizes 32k,64k --streams 1,2,4 --repeats 2 \
          --thinking "$THINKING" --max-tokens "$MAX_TOKENS" ${machines[@]+"${machines[@]}"} ${memory[@]+"${memory[@]}"}
      step "long: 128K x 1 stream" \
        bun run sweep --sizes 128k --streams 1 --repeats 2 --no-warmup \
          --thinking "$THINKING" --max-tokens "$MAX_TOKENS" ${machines[@]+"${machines[@]}"} ${memory[@]+"${memory[@]}"}
      ;;
    quality)
      for s in gsm8k mmlu-pro; do
        have "$s" || step "download $s questions" bun run quality:fetch "$s"
      done
      step "quality: GSM8K (200)" bun run quality --suite gsm8k --limit 200 --thinking "$THINKING" --max-tokens "$Q_TOKENS" --streams 4 ${machines[@]+"${machines[@]}"}
      step "quality: IFEval (100)" bun run quality --suite ifeval --limit 100 --thinking "$THINKING" --max-tokens "$Q_TOKENS" --streams 4 ${machines[@]+"${machines[@]}"}
      step "quality: MMLU-Pro (200)" bun run quality --suite mmlu-pro --limit 200 --thinking "$THINKING" --max-tokens "$Q_TOKENS" --streams 4 ${machines[@]+"${machines[@]}"}
      step "quality: long-context 8K/32K/128K" bun run quality --suite longctx --sizes 8k,32k,128k --thinking "$THINKING" --max-tokens "$Q_TOKENS" ${machines[@]+"${machines[@]}"}
      ;;
    vision)
      have mmmu-pro || step "download mmmu-pro questions and pictures" bun run quality:fetch mmmu-pro
      step "vision: MMMU-Pro (200)" bun run quality --suite mmmu-pro --limit 200 --thinking "$THINKING" --max-tokens "$Q_TOKENS" --streams 4 ${machines[@]+"${machines[@]}"}
      ;;
    scicode)
      have scicode || step "download scicode questions" bun run quality:fetch scicode
      step "scicode: SciCode (65 problems)" bun run quality --suite scicode --thinking "$THINKING" --max-tokens "$Q_TOKENS" --streams 2 ${machines[@]+"${machines[@]}"}
      ;;
    tbench)
      tasks=()
      [ -n "${TB_TASKS-10}" ] && tasks=(--n-tasks "${TB_TASKS-10}")
      # --yes: Harbor would otherwise stop the unattended run to ask before passing host settings into a task.
      step "tbench: Terminal-Bench" bun run tbench --yes ${tasks[@]+"${tasks[@]}"} ${machines[@]+"${machines[@]}"}
      ;;
    tooleval)
      think=()
      [ "$THINKING" = "off" ] && think=(--no-think)
      step "tooleval: tool-eval-bench (${TE_TRIALS:-3} trials)" bun run tooleval --trials "${TE_TRIALS:-3}" --seed 42 ${think[@]+"${think[@]}"} ${machines[@]+"${machines[@]}"}
      ;;
    text)
      step "text: prose, code, JSON and rewriting at 4K" \
        bun run sweep --sizes 4k --streams 1,4 --text prose,code,json,rewrite --fixed-length --repeats "$REPEATS" \
          --thinking "$THINKING" --max-tokens "$MAX_TOKENS" ${machines[@]+"${machines[@]}"} ${memory[@]+"${memory[@]}"}
      ;;
    agent)
      step "agent: a 10-turn conversation, cached and cold" bun run agent --thinking "$THINKING" ${machines[@]+"${machines[@]}"}
      ;;
    load)
      step "load: requests arriving at random" bun run load --rates "${LOAD_RATES:-0.25,0.5,1}" --thinking "$THINKING" ${machines[@]+"${machines[@]}"}
      ;;
    json)
      step "json: JSON replies, asked for and enforced" bun run jsontest --thinking "$THINKING" ${machines[@]+"${machines[@]}"}
      ;;
    soak)
      step "soak: ${SOAK_MINUTES:-30} minutes of steady work" bun run soak --minutes "${SOAK_MINUTES:-30}" --thinking "$THINKING" ${machines[@]+"${machines[@]}"}
      ;;
    *)
      echo "Unknown part \"$part\". Parts: speed, long, quality, and when named: vision, scicode, tbench, tooleval, text, agent, load, json, soak."; exit 2 ;;
  esac
done

echo
if [ ${#failed[@]} -eq 0 ]; then
  echo "All parts finished. Open the page and press VIEW CHARTS, or load the files in results/ on the results page."
else
  echo "Finished, but these did not complete: ${failed[*]}"
  echo "Their partial results are still in results/. Re-run just that part, e.g. ./scripts/head-to-head.sh long"
  exit 1
fi
