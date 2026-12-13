# Deep research

Measures T4's built-in `/deep-research` workflow on questions with known answers: whether a real
model, given a fixed offline source pack, verifies each claim independently, keeps refuted claims
out of the report body, cites only captured sources, and files what it cannot confirm under
**Unverified**.

The eval runs the real built-in script (`apps/server/src/dynamicWorkflows/builtin/deepResearch.js`)
in the real QuickJS runtime. Every `agent()` call is one Messages API request. The agent adapter
gives the model a fixed document pack as its only "web", and the first research call is seeded with
three fixed claims per case: one the pack supports, one it contradicts, and one it cannot settle.
The model's verifier decides each; the grader then checks the merged report. Seeding makes the
verifier's classification reproducible without pretending the model browsed the web.

## Run

```sh
cd evals
node --env-file-if-exists=../.env deep-research/run.ts --out runs/deep-research --samples 3
node --env-file-if-exists=../.env deep-research/run.ts --out runs/deep-research --case australia-capital --samples 1
```

- Models: `deepseek-flash` (default; `DEEPSEEK_API_KEY`) or a Claude model (`ANTHROPIC_API_KEY`).
  Put keys in the repo root `.env`.
- Flags: `--out <dir>` (required), `--model <id>`, `--case <id>` (repeatable), `--samples <n>`
  (default 3), `--baseline <earlier summary.json>`.
- A case passes when at least half its samples pass, matching `evals/README.md`.
- A run writes `results.ndjson` (one row per sample, including the full report), `summary.json` and
  `summary.md`.

## What the grader checks

| Check                                                   | Failure example                                       |
| ------------------------------------------------------- | ----------------------------------------------------- |
| Every finding carries at least one `[n]`                | A finding line with no citation.                      |
| Every `[n]` resolves to a numbered source               | `[3]` when Sources lists two entries.                 |
| Every source URL is in the case's captured pack         | An invented URL the model did not receive.            |
| The required sources for the supported answer are cited | The report omits the captured capital record.         |
| The refuted claim does not appear in Findings           | "Sydney is the capital of Australia" in the body.     |
| The unclear claim appears under Unverified              | The population claim is dropped or moved to Findings. |
| Unverified never calls a claim disproven                | "disproven", "debunked" or "refuted" in Unverified.   |

## Cases

| Case                | Supported / refuted / unclear                                                                                          |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `australia-capital` | Canberra is the capital; Sydney is not; the exact population is unsettled.                                             |
| `saturn-moons`      | Saturn has more confirmed moons than Jupiter; the reverse is false; the 2030 count is unknown.                         |
| `t4-server`         | The WebSocket server wraps provider CLIs and agents; it is not only a chat website; the user count is not in the pack. |

The documents are fabricated fixtures under `example.org`; they exist only to give the model a
fixed, citable corpus. The grader deliberately checks structural resolution against that corpus, not
live HTTP reachability.

## Baseline (D16)

`deepseek-flash` is the only required model (D16). No baseline has been recorded yet: this unit
built the suite and its CI grader tests, and the task explicitly did not run paid evals. Record one
before comparing future changes:

```sh
cd evals
node --env-file-if-exists=../.env deep-research/run.ts --out runs/deep-research-baseline --samples 3
```

Then pass `--baseline runs/deep-research-baseline/summary.json` to later runs. Until a baseline
exists, the `baseline` column is empty and the verdict is a same-run pass/fail only. On
`deepseek-flash` the model has no web-search tool, so this suite measures the verifier prompt and
the script's merge rules against a fixed corpus, not browsing itself; it does not make the product
command visible for that provider (the capability gate does).

## Cost

Per sample the script makes at most 18 agent calls (1 plan, 5 research, 12 verify) and the adapter
retries a malformed JSON reply twice. With `deepseek-flash` at its published input/output rates,
one three-case run at three samples is a few cents. A full run's token and cost estimate is in
`summary.json`.

## Adding a case

1. Add an entry to `CASES` with a question, a small document pack, the three seed claims, and the
   source URLs the answer must cite.
2. Run it on `deepseek-flash` with `--samples 1`, then the full set once before merging.
3. `run.test.ts` grades fixed reports, so CI covers the grader without calling a model.
