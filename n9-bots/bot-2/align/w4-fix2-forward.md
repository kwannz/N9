监督方复核 563d3ee1f: 形式化逻辑 100% 通过, 文件边界合规; 签收前最后一轮极速收尾 (2 项), 修完回传新 commit SHA 即签收入 merge 队列。

1. [P1 O(N²) 出队退化] backend/formal/tla/reachability.mjs:
   实测 M13 扩到 75,815 状态后, verifyModel / proveCounterexample 用 queue.shift() (每次出队 O(N) 搬移) 且只在出队时 visited.add (同一状态出队前被大量重复 push), 单次 reachability 从 0.24s 恶化到 9.62s, 8 轮 mutation_check 串行 >60s, 拖慢 CI。
   修复: 改游标出队 let qi = 0; while (qi < queue.length) { const state = queue[qi++]; ... }; 在初始状态与每次扩展 next 入队时立即 visited.add(nk)。硬性要求: 全部 15 模型唯一可达状态数 (75,815 等) 与 13 个反例结果分毫不差; reachability.mjs + mutation_check.mjs 合计耗时 < 2s; 同步刷新 VERIFICATION_LOG.txt 与 MUTATION_CHECK_LOG.txt。

2. [P2 脏文件防护 + 文件头] backend/formal/tla/mutation_check.mjs:
   (a) 将 .reachability.mutated.tmp.mjs 的写入与执行包进 try { ... } finally { fs.rmSync(tmp, { force: true }); } (防超时/信号中断在工作树留下未追踪 .tmp.mjs 脏文件);
   (b) 文件顶部英文注释改为 3–6 行简体中文头注释 (职责 / 边界与依赖 / 核心不变量)。

门禁重验: node reachability.mjs && node mutation_check.mjs 数秒内全绿; 改动仅限这两个 .mjs 文件。
