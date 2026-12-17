# 本次任务：执行规划方计划中的阶段 {{PHASE}}

用户已在 2026-12-01 批准 client-plan.md 的全部阶段（P0–P17）自动执行。你是这一阶段的执行方（Codex）。
计划全文：/Users/leon/.orca/bots/bot/plans/client-plan.md。本文件末尾附了"所有阶段共用"一节和本阶段原文。

开始前按顺序读：
1. AGENTS.md（硬规则；与任何文档冲突时以它为准）。
2. docs/executor-spec.md 的 X0（下面已附原文）。
3. docs/execution-prompts.md 的 P0、E0，以及本阶段"依据"里点名的卡。
4. docs/execution-manual.md 中本阶段引用的章节。

## 本轮附加约束（与计划写法不同时，以这里为准）

1. 工作树：`/Volumes/ROG ESD-S1C Media/client`（分支 main）。你是这棵工作树此刻唯一的写入方。`.worktrees/` 下的任何工作树只能读其中的证据文件，不得修改。
2. main 工作树里 `docs/execution-prompts.md`、`docs/executor-spec.md`、`docs/fix-ledger.md` 有用户未提交的改动。这三个文件不得修改、不得 `git add`、不得提交。原本要追加到 fix-ledger"执行方记录"的内容，改写到 `bench/results/{{PHASE}}-ledger-notes.md`，并提交它。
3. 测试与基准隔离：{{ISOLATION}}
4. 钥匙串：服务名 `ai.noexp.workspace` 的条目在 2026-12-01T05:38Z 计为 0。不得创建、删除或读取任何钥匙串条目内容。计数只用计划 STD 第 5 步的命令，整个阶段最多两次。
5. 人工验收：网关凭据只用应用已保存的配置，拿不到就记为"未测：应用未保存网关凭据"。`NOEXP_ACCEPT_SSH_HOST` 未设置，SSH 人工验收记为"未测：缺 NOEXP_ACCEPT_SSH_HOST"。电脑操作不得抢占前台窗口（不加 --restore-window），窗口不可达时记为未测并写出复现步骤。验收结束后停止你启动的全部进程。
6. 提交：每项一次提交，只 `git add` 本项改动的文件，不用 `git add -A`。提交说明第一行写 `{{PHASE}}.<项号> <一句话>`，正文写出处编号与基准必过项结果，结尾一行 `Co-Authored-By: GPT-6 Astra (Codex) <noreply@openai.com>`。不 tag、不 push、不 `reset --hard`、不 `branch -D`、不改写已有提交、不删 `bench/results` 下已有文件、不改基准阈值。
7. 基准：结果用 `--label={{PHASE}}-<n>` 命名。STD 第 3 步的 `$PREV` 是上一阶段的基准 JSON：`{{PREV_JSON}}`。必过项出现新增的不通过，就不算完成。
8. 回报：把 executor-spec §7 格式的完整回报写到 `bench/results/{{PHASE}}-report.md` 并提交。随后按你的 worker 前言发送 worker_done：`--report-path` 指向该文件，`--body` 三句话；任何一项未完成就用 `--outcome failed`，并写明哪一项、卡在哪里。
9. 同一项连续 3 次尝试过不了检查：停止这一项，用 `git restore` 撤掉它的改动，回报"未完成"，继续下一项；后续项依赖它时停止整个阶段。不扩大范围；发现的其他问题写进第 2 条的 ledger-notes 文件。

## docs/executor-spec.md X0 原文

{{X0}}

## 计划"所有阶段共用"一节原文

{{COMMON}}

## 本阶段原文（client-plan.md）

{{PHASE_BLOCK}}
