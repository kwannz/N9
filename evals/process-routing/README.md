# Process routing

Checks whether a model routes a task to the right process value. The suite sends only the task and
N9's real routing prompt, then grades the reply against a fixed enum. Trivial-work controls must stay
`direct`, so a change that over-routes everything is visible.

## Run

```sh
cd evals
node --env-file-if-exists=../.env process-routing/run.ts --out runs/routing --samples 3
node --env-file-if-exists=../.env process-routing/run.ts --out runs/routing-full --baseline runs/baseline/results.ndjson
```

- Models: Claude (`claude-*`) uses `ANTHROPIC_API_KEY`, DeepSeek (`deepseek-*`) uses
  `DEEPSEEK_API_KEY`, and GPT (`gpt-*`) uses the CLIProxyAPI provider in `~/.codex/config.toml`.
  Pass `--model` once per model; the default is one model per vendor family.
- Flags: `--out <dir>` (required), `--model <id>`, `--case <id>`, `--samples <n>` (default 3),
  `--baseline <results.ndjson>`.
- The classifier gets a second attempt when its first reply is outside the enum, matching the
  server's `routeTask`. A case fails when half or more of its samples fail.
- Cost: about 300 tokens per sample.

## Add a case

Drop a file in `cases/` exporting `cases: ReadonlyArray<RouteCase>`; `run.ts` discovers every `.ts`
file there except `types.ts`. Name the source of the experience and keep `accept` to values the
server's router actually produces. Add a `direct` control for ordinary small work.

`run.test.ts` tests the grader and case shapes in CI. It sends no requests.
