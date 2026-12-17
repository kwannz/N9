任务（规划方）：逐项解决计划里的 15 项待定（U1–U15）和 N1–N5，把结论写进规划文档和计划，使后续 Codex 阶段不再被它们阻塞。不写实现代码。

工作树：/Volumes/ROG ESD-S1C Media/client（main，当前工作树，不新建分支）。
计划：/Users/leon/.orca/bots/bot/plans/client-plan.md（Open Issues & UNKNOWN 在第 782 行起）。

依据（主人要求）：通读 docs/repair-plan.md、docs/execution-manual.md、docs/execution-prompts.md 的全部内容，以这三份为核心修复与开发的依据；benchmark.md、executor-spec.md、fix-ledger.md、AGENTS.md、CLAUDE.md 和实际代码作为佐证。三份核心文档之间冲突时，按 repair-plan > execution-manual > execution-prompts 的顺序取舍，并写明理由；代码现状只用来判断"已做/未做"，不推翻文档的目标。

主人已决定（直接采用，不再讨论）：
- N4：P0 通过后合并 card1-a、card1-c 进 main。
- U3：允许删除 multitask_full_e2e.rs 里"台账已关闭数等于 86"的断言；在规划文档里写明这是规划方授权的例外，消除与 executor-spec"不得删除测试"的冲突。
- U4/N3：同意清理 84 条遗留钥匙串测试条目（在 P4 执行，之前只计数）。

每一项的做法：
1. 给出结论（一句话）+ 依据引用（文件:行号）。
2. 能由文档推导的，直接定案并修改对应规划文档，例如：U1 把 D8 拆成两条可判定的阈值；U2 给第三步、M4 文案、第九步等补卡或并入现有卡；U7、U8、U11、U13 统一说法；U14 把车道允许路径写进文档。
3. 只能靠实测的事实（U6 ISO_SB 内嵌套 sandbox-exec、U10 ego-browser 独立配置目录、U12 sshd/docker 是否可用、U15 车道执行方是否仍在写入、U5、U9），用只读命令或一次性的小实验核实，不跑基准（Codex 正在同一工作树跑 P0 基准，不要和它抢资源，也不要动 bench/results）。核实不了的写明需要主人做什么。
4. N1/N2 等需要新授权的：写清需要主人执行的一条具体操作；仍然遵守复用原则，不新增凭据。

允许修改：docs/repair-plan.md、docs/execution-manual.md、docs/execution-prompts.md、docs/benchmark.md、docs/executor-spec.md、docs/fix-ledger.md（规划方记录区），以及计划文件 client-plan.md。每处改动加一行"规划方修订 2026-12-01：<Ux>"标注。
禁止：改代码、改测试、改 AGENTS.md/CLAUDE.md、改 bench/results、提交、push、合并、清理钥匙串。

输出：
- 决策表写到 /Users/leon/.orca/bots/bot/plans/client-decisions.md：编号 | 结论 | 依据 | 改了哪些文档行 | 影响阶段 | 仍需主人做的事。
- 同步更新 client-plan.md：受影响阶段的前置、任务和验收；把已解决项从 Open Issues 移到"已决"。
- worker_done 报告：每项一行结论，加上仍需主人操作的清单（尽量少），以及 git diff --stat。
