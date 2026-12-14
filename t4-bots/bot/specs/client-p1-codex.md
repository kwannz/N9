任务：执行计划阶段 P1「合并车道、解绑台账断言、接线测试用密钥后端」。主人已批准合并（N4）、删除台账=86 断言（U3）。

工作树：/Volumes/ROG ESD-S1C Media/client（main，当前工作树）。main 现在 HEAD 是 5b61eaf（规划文档提交）。
计划：/Users/leon/.orca/bots/bot/plans/client-plan.md。先读「所有阶段共用」和「P1」段（第 247 行起到 P2 之前），严格按 P1 的第 0 步到最后一步执行，验收命令、停止条件以计划为准；决策见 /Users/leon/.orca/bots/bot/plans/client-decisions.md。

要点：
- 本地提交允许（合并提交 + 计划列出的修改）；不 push、不 tag、不 rebase、不 reset --hard、不 branch -D、不删 bench/results 已有文件、不改 AGENTS.md/CLAUDE.md 和规划文档。
- 复用现有配置和已登录 CLI，不新增凭据。网关验收直接调 API，只复用本机已有密钥，找不到记未测；SSH 验收记“未测：主人暂缓”。
- 基准：开跑前 `mkdir /tmp/noexp-bench.lock` 拿锁（失败说明有别的基准在跑，等它释放），结束后 rmdir。基准不含 J 组（见计划 P1）。
- 遇到计划没覆盖的决定，用 ask 问协调方，不要自己扩大范围。

回报（worker_done）：新提交列表（git log --oneline -12）、STD 各步结果、P1 记分卡路径与必过项对照（期望只剩 D8 相关不通过）、钥匙串计数、未完成项与原因。
