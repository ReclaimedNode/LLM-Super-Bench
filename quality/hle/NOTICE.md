# Humanity's Last Exam: notice

**HLE** is graded by a second model, so `bun run quality --suite hle` runs only when you name a judge with
`--judge "<machine name>"` or `--judge-url <url> --judge-model <id>` (key, if any, in `JUDGE_API_KEY`). Nothing else in
this tool asks a judge, and `quality:fetch all` and `scripts/head-to-head.sh` leave HLE out.

The questions are a gated dataset: sign in to Hugging Face, accept the terms at <https://huggingface.co/datasets/cais/hle>,
make a read token at <https://huggingface.co/settings/tokens>, then

```bash
HF_TOKEN=hf_yourtoken bun run quality:fetch hle
```

That saves the rows into `data.jsonl` (left out of git), with `SOURCE.txt`. The download service cuts very large cells
(some pictures) to keep a page small; such a row is asked for again on its own, and a row still cut is kept, marked
`_truncated`, and left out when the test runs, because it is not the question as written. `SOURCE.txt` gives the count.

- What it is: about 2,500 expert-written questions with one exact answer or a multiple-choice letter, some with a picture.
  The set changes over time (the authors publish a list of rolling changes), so the count is not fixed.
- Paper: Phan et al., *Humanity's Last Exam*, 2025, <https://arxiv.org/abs/2501.14249>
- Code: <https://github.com/centerforaisafety/hle> (MIT). The system prompt and the judge prompt in `src/quality/hle.ts` are
  copied from it; the judge prompt's last line asks for plain lines instead of the JSON schema the original passes.
- Licence: MIT

Artificial Analysis reports HLE-Diamond, a 1,000-question subset that is not published. This runs the published set;
`--limit` asks an even spread of it, and `--text-only` leaves out the questions with a picture. Results record the
judge (`judge` in the results file) and the judge's reading of each answer. NOT GRADED counts questions the judge
did not answer; they count as not right. Say which judge you used whenever you publish a score.
