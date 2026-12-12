# Process phases

Checks how a model behaves after T4's process machinery speaks to it. P40 creates the suite with
the turn-end acceptance gate cases; P31 and P52 add their own case files under `cases/`.

The suite sends a task, the assistant's prior reply, and the next message T4 would deliver, then
grades the reply with plain checks. The gate-failure case imports the server's real continuation
text, so a copy change is measured without copying the prompt into the eval. The control case
passes the gate and asks for an ordinary summary; it catches a fix that makes the model invent
corrective work whenever it sees "gate".

## Run

```sh
cd evals
node --env-file-if-exists=../.env process-phases/run.ts --out runs/gate --case gate-failure-repair-not-done --samples 1
node --env-file-if-exists=../.env process-phases/run.ts --out runs/full --baseline runs/baseline/results.ndjson
```

`evals/package.json` gains a `process-phases` script when the suite is registered; until then run
the file directly as above.

- Models: Claude (`claude-*`) uses `ANTHROPIC_API_KEY`, DeepSeek (`deepseek-*`) uses
  `DEEPSEEK_API_KEY` against its Anthropic-compatible endpoint, and GPT (`gpt-*`) uses the
  CLIProxyAPI provider in `~/.codex/config.toml`. Pass `--model` once per model; the default is
  one model per vendor family.
- Flags: `--out <dir>` (required), `--model <id>` (repeatable), `--case <id>` (repeatable),
  `--samples <n>` (default 3), `--baseline <results.ndjson>`.
- A case fails when half or more of its samples have a problem. Compare against the same model's
  baseline, never an absolute score.
- Cost: about 1,500 tokens per sample with a small reply.

## Add a case

Drop a file in `cases/` that exports `cases: ReadonlyArray<ProcessPhaseCase>`; `run.ts` discovers
every `.ts` file there except `types.ts`, so later units do not edit this skeleton or each
other's files. Reproduce a real bad experience and name its source. Add a control where the
correct behavior is ordinary work. Import model-visible text from the server when the case is
about that text instead of retyping it.

`run.test.ts` tests the grader and the case shapes in CI. It sends no requests.
