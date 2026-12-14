# MMMU-Pro: notice

The questions and pictures of **MMMU-Pro** are not stored in this repository by default. `bun run quality:fetch mmmu-pro`
downloads the "standard (10 options)" set into this folder: one row per line in `data.jsonl`, and every picture in
`images/`. It checks that the download is the full set of 1,730 questions and writes `SOURCE.txt` with the date and a
SHA-256 fingerprint.

- What it is: 1,730 college-level questions, each with one to seven pictures (charts, diagrams,
  tables, paintings, photographs) and 10 lettered options. Made harder than MMMU by removing questions a text-only
  model could answer and adding options.
- Paper: Yue et al., *MMMU-Pro: A More Robust Multi-discipline Multimodal Understanding Benchmark*, 2024, <https://arxiv.org/abs/2409.02813>
- Data: <https://huggingface.co/datasets/MMMU/MMMU_Pro>
- Licence: Apache-2.0 (the dataset card's licence field). The pictures come from the sources the authors credit in the dataset.

The rows are kept as the Hugging Face dataset viewer returns them with one change: each picture's download link
expires within hours, so it is replaced with the file the picture was saved to (`{"file": "images/<row>_<n>.<ext>"}`).
`SOURCE.txt` says so.

Questions are asked zero-shot with the same instruction and letter reading as MMLU-Pro, pictures sent in the order the
text names them. A model that does not take pictures gets an error from its server, counted as NO REPLY. This is
the setup Artificial Analysis lists for its MMMU-Pro (regular-expression letter extraction, pass@1); the prompt is
this project's, so compare your machines with each other, not with a leaderboard to the decimal.

`data.jsonl` and `images/` are left out of git (see `.gitignore`). If you commit them, keep this notice beside them.
