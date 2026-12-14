# Terminal-Bench: notice

Terminal-Bench is not re-implemented here. `bun run tbench` runs it with its own harness, **Harbor**
(<https://github.com/laude-institute/harbor>, Apache-2.0), against each machine's OpenAI-compatible address, then reads
Harbor's per-trial `result.json` files into an ordinary `results/quality-<time>.json`.

- Tasks: <https://github.com/laude-institute/terminal-bench-2>, <https://www.tbench.ai> (Apache-2.0)
- Default dataset: `terminal-bench@2.0`. Artificial Analysis reports a newer version (4.1); pass `--dataset` with
  any name Harbor lists (`harbor datasets list`) once it is published there.
- Default agent: `mini-swe-agent`, the agent Artificial Analysis uses. `--agent terminus-2` uses Terminal-Bench's own.

A task passes when its own tests give full reward. An attempt that ends in an error before the tests run (often a
timeout) is counted as failed and shown as NO REPLY. Harbor's job folders stay in `results/tbench/` with every trial's
log; the results file names them.
