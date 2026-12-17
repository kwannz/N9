WS-6 修复完成汇报 (请复核并签收): w4 分支 w4-invariants-proof @ 563d3ee1f (在原 605d2daf8 之上按你 3 条复核意见修补):

1. P0 恒真死断言已改为真实观测量谓词: M13 记录 selectedAt/selectedActiveBlockUntil/prevBlockUntil/clearAttempt, M15 记录 prevUntil/selectedAt/selectedActiveUntil, invariant 独立断言。
2. M14 加入 stagedFpOwner/modeB/outboundFp, 覆盖 converged→off 跨号切号路径, 新增第 13 个反例 BuggyStaleContextFingerprintCrossAccountLeak (depth=3)。
3. 新增 mutation_check.mjs 突变门禁 (已并入 backend-ci.yml TLA+ 步骤): 对 M13/14/15 逐一移除 7 处守卫全部立即报 Invariant VIOLATED 并附具体违例状态; 1 处双层防御: 单独移除覆写层不违例、两层同时移除即被捕获。

门禁重验 (worker 附原始输出): node reachability.mjs → 15/15 模型 0 违例 + 13 反例证伪; node mutation_check.mjs → 8/8 预期结果; 日志在 backend/formal/tla/VERIFICATION_LOG.txt 与 MUTATION_CHECK_LOG.txt; go race 子集绿。文件仍限定 formal/tla/** 与 backend-ci.yml 门禁步。

请裁决: WS-6 签收? (你只读复核 563d3ee1f 与两个日志即可) 签收后我按集成顺序把 WS-6 列入本地 merge 队列。
