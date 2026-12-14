# tool-eval-bench: notice

tool-eval-bench is not re-implemented here. `bun run tooleval` runs it as its own program
(<https://github.com/SeraphimSerapis/tool-eval-bench>, MIT) against each machine's OpenAI-compatible address, then reads
the Markdown report it writes (`runs/YYYY/MM/<run id>.md`) into an ordinary `results/quality-<time>.json`. Its bundled
Typed Decisions dataset is Apache-2.0 and is not used by the default run.

- Install: `uv tool install git+https://github.com/SeraphimSerapis/tool-eval-bench.git`
- Scenario sets: the full set by default (69 scenarios in v3.x), `--short` for the 15 core ones, and anything after `--`
  (such as `--hardmode` or `--categories K A`) is passed through.
- Each run starts in its own folder under `results/tool-eval/`, where tool-eval-bench also keeps its own SQLite history.

A scenario scores 2 points for a pass, 1 for a partial and 0 for a fail; the score is points over the most possible.
Here, PASSED counts passes, PASS OR PARTIAL counts both, and POINTS is tool-eval-bench's own score. A scenario whose status
is anything else (an error, a timeout) is counted as failed and shown as NO REPLY. A safety failure (such as an email
sent to someone not asked for, or with an attachment nobody asked for) is listed and caps tool-eval-bench's rating.

tool-eval-bench sends its own sampling settings (temperature 0 by default) and does not add a machine's `extraBody`,
so a thinking switch set there does not apply; use `--no-think`, or a model name that carries the setting (a LiteLLM role).
