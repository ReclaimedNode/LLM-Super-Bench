# SciCode: notice

**SciCode** is not stored in this repository by default. `bun run quality:fetch scicode` downloads into this folder:

- `data.jsonl`: the 65 problems of the test split (288 steps), one per line, as the Hugging Face dataset viewer returns them;
- the prompt templates (`background_comment_template.txt`, `multistep_template.txt`), the three steps the authors
  supply rather than ask for (`13.6.txt`, `62.1.txt`, `76.3.txt`) and the Apache 2.0 licence, from the authors'
  repository at a fixed commit (see `SOURCE.txt`).

One file has to be downloaded by hand, because the authors share it only through Google Drive: **`test_data.h5`**, the
expected values every test case compares against. Get it from
<https://drive.google.com/drive/folders/1W5GZW6_bdiDAiipuFMqdUhvUaHIj6-pR> and put it here as `quality/scicode/test_data.h5`.

- Paper: Tian et al., *SciCode: A Research Coding Benchmark Curated by Scientists*, 2024, <https://arxiv.org/abs/2407.13168>
- Code and data: <https://github.com/scicode-bench/SciCode>, <https://huggingface.co/datasets/SciCode1/SciCode>
- Licence: Apache-2.0

## How it is run

Each problem is asked step by step, the way the authors' own harness (`eval/inspect_ai/scicode.py`) asks it: each
step's prompt shows the earlier steps with the model's **own** code for them, and the code is read from the reply the
same way. Each step's code, with the earlier steps' code and the dependencies above it, runs against that step's test
cases.

The code is written by a model, so it never runs on this computer directly. It runs in a Docker container built from
`sandbox/Dockerfile` (Python, numpy, scipy, sympy, h5py, matplotlib and the authors' `scicode` package for its
test-data reader): a fresh container per step, no network, 4 GB of memory, 2 CPUs, a read-only disk, and a time
limit (`--sandbox-timeout`, 600 seconds by default; the authors' harness allows 1,800). The image is built the first
time the test runs. `--docker podman` uses Podman instead.

**PROBLEMS RIGHT** counts a problem only when every one of its steps passes. **STEPS RIGHT** is the share of steps
that pass. The three supplied steps are not asked and not counted. By default the model is not given each step's
scientific background (the authors' main setting); `--background` gives it.

`data.jsonl`, the text files and `test_data.h5` are left out of git (see `.gitignore`).
