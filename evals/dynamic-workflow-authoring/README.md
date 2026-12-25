# Dynamic workflow authoring

Measures whether a model can write a runnable dynamic workflow script from the authoring guide
alone. The model sees the exact guide `n9_dynamic_workflow` returns (`guide.ts`), not code or a
worked example beyond that guide. The grader then runs the reply in the real isolated interpreter
(`packages/dynamic-workflow`) with stand-in agents and checks the run finished, the script made the
expected number of agent calls, and the returned value has the requested structure.

## Run

```sh
cd evals
node --env-file-if-exists=../.env dynamic-workflow-authoring/run.ts --out runs/dw-authoring --samples 3
node --env-file-if-exists=../.env dynamic-workflow-authoring/run.ts --out runs/dw-authoring --case audit-route-handlers --samples 1
```

- Models: `deepseek-flash` (default; `DEEPSEEK_API_KEY`) or a Claude model (`ANTHROPIC_API_KEY`).
  Put keys in the repo root `.env`.
- Flags: `--out <dir>` (required), `--model <id>`, `--case <id>` (repeatable), `--samples <n>`
  (default 3).
- A run writes `results.ndjson`, `summary.json` and `summary.md`. A case passes when at least half
  its samples pass, matching `evals/README.md`.
- Cost: one Messages request per sample. The guide is about 7 KB of input and scripts up to 4K
  output tokens, so a full three-case run is a few cents on DeepSeek.

## Cases

| Case                          | What it checks                                                    |
| ----------------------------- | ----------------------------------------------------------------- |
| `audit-route-handlers`        | Fans out over three handlers and returns a table naming each one. |
| `check-migrations-reversible` | Pipelines three files and reports each by name.                   |
| `single-file-summary`         | A small task still uses an agent instead of inline invention.     |

Cases live in `cases.ts` and describe a task, `args`, and structural expectations. They never
suggest an implementation: the point is whether the guide is enough.

## Adding a case

1. Add an entry to `CASES` with a real task shape and the smallest structural check that proves it
   was handled.
2. Run it on `deepseek-flash` with `--samples 1`, then all cases once before merging.
3. `run.test.ts` grades the guide's own example and the failure modes, so it runs in CI without
   calling a model.
