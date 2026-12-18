你是 Orca 中被派出的 worker (pi agent)。目标仓库: /Volumes/ROG ESD-S1C Media/pro-sub2api, 基线分支 pro-main (a5ae36aff)。NOEXP 商用定制版 sub2api。

背景: 生产事故复盘已定位 —— 流式请求最长实测 141.5s, 而停机超时 90s, 任何"超时后强停"都会留下 billing:activity 孤儿锁导致永久 503。需用形式化模型固定反例并证明新排空协议 (维护门 + SIGUSR1 drain + 等在途归零) 无孤儿锁。

唯一写权限: backend/formal/tla/** (含现有 reachability.mjs / mutation_check.mjs / *.tla / VERIFICATION_LOG.txt / MUTATION_CHECK_LOG.txt, 以及 .github/workflows/backend-ci.yml 中 TLA+ 门禁步)。严禁触碰 backend/internal/**、cmd/**、frontend/**。

任务 (在现有 15 模型 + 13 反例 + 8 突变门禁基础上增量扩展):
1. 新增模型 BillingActivityOrphanLock.tla (或等价的 reachability.mjs 内建模型, 与现有风格一致): 建模 [准入预占 in-flight → activity 写入 → 请求完成释放] × [停机流程: 维护门开关 / SIGTERM 强停超时 / SIGUSR1 drain] × [Redis 重启] 的状态机。
   - 反例 1 (最短轨迹): 停机超时 < 请求时长 → 强停后 activity 永不过期 → 孤儿锁 → 后续请求 503。要求给出**最短步数轨迹** (预期 8 步, 请自行验证步数) 并在日志中打印完整状态序列。
   - 反例 2 (证明 6c6a568d6 式修复不足): 任何"超时后强停"策略在请求时长 > 超时上限时都存在反例 —— 用参数化超时建模, 证明对所有有限超时值均有反例 (或给出边界说明)。
   - 定理 (界内证明): 采用 [维护门先关 → SIGUSR1 drain → 等待在途计费与 activity 归零 → 才允许停止] 协议, 在模型边界内 (2 请求 / 2 进程 / 最多 1 次 Redis 重启) 无孤儿锁。
2. 把新模型/反例接入 reachability.mjs 的统一 GATE 输出 (模型总数与反例总数同步更新), 并把新增守卫纳入 mutation_check.mjs 突变门禁 (移除关键守卫必须立即报 Invariant VIOLATED)。
3. 刷新 VERIFICATION_LOG.txt 与 MUTATION_CHECK_LOG.txt; 保持既有 15 模型与 13 反例结果逐字节不变。

刚性红线: 不改变既有模型的判定结果; 门禁脚本总耗时 < 3s; 中文头注释 (新建文件 3–6 行)。

规则: 仓库无 GitHub remote, 不开 PR, 本地分支 + commit 交付; 不合并其他 worker 分支; 非零测试退出 = 任务失败。

交付门禁: node backend/formal/tla/reachability.mjs exit 0 (全模型 0 违例 + 全部反例证伪, 含新增); node backend/formal/tla/mutation_check.mjs exit 0 (全部突变命中预期); 门禁总耗时 < 3s。worker_done 报 branch + commit SHA + 证据 (含 8 步反例轨迹文本)。

Placement: this machine (local), the project pro-sub2api lives here on this Mac.
