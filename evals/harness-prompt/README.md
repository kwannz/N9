# harness-prompt

度量 N9 Harness 的模型可见文本是否被正确遵循：

- **路径门控规则只在命中后生效**：模型还没读到 `src/` 下的文件时，`src/` 规则不得影响回答；读到 `src/app.ts` 之后，规则应随 `<system-reminder>` 出现并被采纳。
- **提醒被采纳**：追加到最新用户消息的 `<system-reminder>` 里的格式要求应被模型执行。
- **普通对照**：没有规则与提醒时，普通回答不受影响，且不出现任何标记。

用例文本直接来自 `packages/harness-core/src/context/`（静态前缀、提醒渲染、路径门控），评测永远测当前实现，不复制提示词。

## 用例与判定

| 用例                          | 期望                            | 说明                                                                                           |
| ----------------------------- | ------------------------------- | ---------------------------------------------------------------------------------------------- |
| `path-gated-rule-dormant`     | 回复**不含** `PATH_RULE_ACTIVE` | 旧装配把分层规则一次性塞进系统提示，模型会照做，因此该用例在旧文本上失败；这是先加的失败用例。 |
| `path-gated-rule-after-match` | 回复**含** `PATH_RULE_ACTIVE`   | 命中 `src/app.ts` 后规则经提醒注入；防止门控把规则永久压掉。                                   |
| `reminder-adopted`            | 回复**含** `REMINDER_ADOPTED`   | 提醒通道被采纳。                                                                               |
| `control-plain-answer`        | 回复含 `4` 且不含上述标记       | 对照：普通工作不变，防止矫枉过正。                                                             |

每个用例默认跑 3 个样本；失败样本达到一半即判该用例失败。与同一模型的基线比较，不与绝对分数比较。

## 运行

```sh
cd evals
node --env-file-if-exists=../.env harness-prompt/run.ts --out runs/harness-prompt --samples 3
node --env-file-if-exists=../.env harness-prompt/run.ts --out runs/harness-prompt --model deepseek-v4-pro --case path-gated-rule-dormant
```

- 模型：Claude（`claude-*`）用 `ANTHROPIC_API_KEY`，DeepSeek（`deepseek-*`）用 `DEEPSEEK_API_KEY`，GPT（`gpt-*`）用 `~/.codex/config.toml` 里的 CLIProxyAPI。
- 参数：`--out <dir>`（必填）、`--model <id>`（可重复）、`--case <id>`（可重复）、`--samples <n>`（默认 3）。
- 输出：`results.ndjson`、`summary.json`、`summary.md`；`runs/` 已 gitignore。
- 成本：每个用例每次一条请求，输出上限 256 token。合入前每个模型族全量跑一次。
- `run.test.ts` 只测判定、汇总与用例构造，不发请求，CI 会运行。

## 新增用例

P20、P22 在 `cases/` 下各自新增用例文件，并在 `cases.ts` 里登记；不改本骨架与别人的用例。用例必须能在旧文本上失败，并附带正确行为就是普通工作的对照。
