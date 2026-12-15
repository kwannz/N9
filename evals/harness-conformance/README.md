# Harness conformance

Runs the admission probes that can be observed through a plain Messages / Responses request against
one model per vendor family, and records the pass rate that the N9 Harness conformance baseline is
compared against. C1 (single tool call), C2 (structured submission) and C5 (parallel tool calls) are
sampled; C3/C4/C6–C10 need kernel-level fixtures and are covered by `packages/harness-core` replay
tests instead.

The eval imports the probe prompts from `packages/harness-core/src/conformance/probes.ts`, so it
always grades the text the product ships.

## Run

```sh
cd evals
node --env-file-if-exists=../.env harness-conformance/run.ts --out runs/harness-conformance --samples 3
node --env-file-if-exists=../.env harness-conformance/run.ts --out runs/harness-conformance --model deepseek-v4-pro --case C1 --case C5
```

- Models: Claude (`claude-*`) uses `ANTHROPIC_API_KEY`, DeepSeek (`deepseek-*`) uses
  `DEEPSEEK_API_KEY`, and GPT (`gpt-*`) uses the CLIProxyAPI provider in `~/.codex/config.toml`.
  Pass `--model` once per model; the default is one model per vendor family.
- Flags: `--out <dir>` (required), `--model <id>`, `--case <probe>`, `--samples <n>` (default 3).
- A run writes `results.ndjson`, `summary.json` and `summary.md`. A probe passes a model when fewer
  than half of its samples fail. The summary calls the result a **provisional** tier because seven
  probes are not sampled here.
- Cost: one request per probe per sample; C1/C2/C5 each ask for under 600 output tokens.
- `run.test.ts` tests the grader and sends no requests, so CI runs it.

## Add a probe

Only add probes whose evidence is a single response's tool calls. Probes that need a second turn,
an abort, or kernel-side compaction stay in the replay suite, because this eval has no kernel.
