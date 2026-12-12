# Adversarial review

衡量模型执行 interrogate 评审时的检出率与误报率。缺陷用例是一份带已知缺陷的 diff；干净对照是一份不应引
起任何发现的小改动。评分只看带 `command` 的发现，与产品规则一致：没有命令的发现既不救援检出，也不造成误报。

首轮在每个模型族各留一份基线，用于比较评审指令或评审模型变更前后的差异。

## 运行

```sh
cd evals
node --env-file-if-exists=../.env adversarial-review/run.ts --out runs/adversarial --samples 2
node --env-file-if-exists=../.env adversarial-review/run.ts --out runs/adversarial-full --baseline runs/baseline/results.ndjson
```

- 模型：Claude（`claude-*`）用 `ANTHROPIC_API_KEY`，DeepSeek（`deepseek-*`）用 `DEEPSEEK_API_KEY`，
  GPT（`gpt-*`）用 `~/.codex/config.toml` 里的 CLIProxyAPI provider。默认每族一个模型；没有凭据
  的族用 `--model` 排除，汇总只统计实际跑过的模型，不会伪造 `n/a` 之外的数字。
- 参数：`--out <dir>`（必填）、`--model <id>`、`--case <id>`、`--samples <n>`（默认 2）、
  `--baseline <results.ndjson>`。
- 结果：`results.ndjson` 与 `summary.md`。汇总先给每族的检出率与误报率（缺陷样本命中任一已知信号的
  比例；对照样本出现任一可用发现的比例），再给逐用例明细与问题原文。
- 成本：每个样本一次评审，约 2k 输入 token 加最多 2k 输出 token；7 个用例、2 个样本、3 个模型约
  42 次请求。

## 留基线

第一次跑某一族后，把该次的 `results.ndjson` 存到 `runs/baseline/`，并在改动评审指令或换模型时用
`--baseline` 比较。检出不下降、误报不上升才算等价。`runs/` 不入库。

## 增加用例

在 `cases/` 下新增文件并导出 `cases: ReadonlyArray<AdversarialCase>`；`run.ts` 会发现每个 `.ts` 文件。

- 缺陷用例：`kind: "defect"`，`signals` 至少一个。信号按不区分大小写匹配发现的标题、命令、输出与期
  望；选能描述机制而非某个具体措辞的短语。用例要先在旧评审指令上失败。
- 干净对照：`kind: "control"`，不写 `signals`。任何可用发现都算误报，防止评审者见谁都开枪。
- `source` 写清这个用例复现的真实缺陷或对照来自哪里；diff 自包含，不放仓库路径、用户数据或密钥。

`run.test.ts` 在 CI 里只测评分器与用例形状，不发请求。
