任务：执行计划阶段 P0「车道审计与基线复核」（只验证，不改代码）。

工作树：/Volumes/ROG ESD-S1C Media/client（main，当前工作树）。
计划全文：/Users/leon/.orca/bots/bot/plans/client-plan.md。先读「所有阶段共用」（第 139-200 行）和「P0」（第 202-228 行），严格按它执行；本 spec 与计划冲突时以计划为准。

要点：
- 只允许新增 bench/results/p0-* 文件（以及基准自动写出的 bench/results 新文件），其他任何文件不改；不提交、不 push、不合并、不删文件。
- 复用仓库现有配置、已保存的网关配置和已登录的 CLI，不新增凭据、不要求新授权。钥匙串只计数，不清理。
- main 上 3 个未提交的规划文档保持原样，不提交、不改。
- 第 1 步先检查 .worktrees/card1-a、card1-b、card1-c 是否有未提交改动或最近几分钟内的写入（git status --short、最新文件修改时间、ps 里是否有在这些目录运行的 codex/claude 进程）。如果有未提交改动且像是仍在活动：立即停止，不跑基准，回报现状。
- 基准不得与其他基准进程并行。

回报（worker_done）：
- 三棵工作树的 rev 与 status；
- 必过项对照表：$BASE / p0-main / p0-card1a / p0-card1c；
- 车道提交声称 vs 实测（一致 / 不一致）；
- merge-tree 结论与退出码（含对 main 的复核）；
- 钥匙串计数；C2 单独跑的结果；
- 生成的文件路径；任何未完成项与原因。
