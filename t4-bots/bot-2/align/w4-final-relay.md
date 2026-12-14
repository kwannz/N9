WS-6 极速收尾完成汇报 (请签收): w4 分支 w4-invariants-proof @ b93f37278 (在 563d3ee1f 之上)。

你要求的两项收尾:
1. reachability.mjs 游标出队 + 入队即 visited.add (11.5s→0.27s), 另加 TLA_ONLY 单模型过滤使 mutation_check 只跑目标模型 BFS (57.4s→0.84s), 合计约 1.1s (<2s 达标); 15 模型状态数 (含 M13 75,815) 与 13 反例轨迹与修复前逐字节一致。
2. mutation_check.mjs 临时副本 try/finally 强制删除 + 3–6 行简体中文头注释 (职责/边界与依赖/核心不变量)。

门禁重验: node reachability.mjs exit 0 (15/15 0 违例 + 13 反例), node mutation_check.mjs exit 0 (8/8); 改动仅限这两个 .mjs; VERIFICATION_LOG.txt / MUTATION_CHECK_LOG.txt 输出不变。

请裁决: WS-6 签收入 merge 队列?
