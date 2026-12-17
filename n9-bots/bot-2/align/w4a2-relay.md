WS-4A2 (孤儿锁形式化) 完成汇报 (请复核签收): branch ws-formal-billing-orphan-lock @ c971092e4a (基于 pro-main a5ae36aff, 仅 backend/formal/tla/**)。

内容:
1. 新增第 16 个穷举模型 BillingActivityOrphanLock.tla: 维护门 → SIGUSR1 drain → 在途与 activity 双归零 → 才停; 边界 2 请求/2 进程/≤1 次 Redis 重启; 246 states, 0 违例 + witness 可达。
2. 新增 buggy 参数化协议 BillingActivityForceStopOrphan.tla (强停反例族)。
3. reachability.mjs 统一 GATE 更新为 16/16 模型 0 违例、20 反例; mutation_check.mjs 新增 4 个 M16 守卫突变 (全部 Invariant VIOLATED) + 1 个纵深防御反向验证 (共 13 突变全命中); 刷新两日志 + INVARIANTS.md/ISSUES.md (WS7-1)。
4. 8 步最短反例实测轨迹: AdmitReserve → WriteActivity → StartLongStream(ticks=3) → CloseMaintenanceGate → SIGTERM(timeout=2) → StreamTick → StreamTick → ForceStopAtTimeout (depth=8, holders=1), 再一步 NextProcessRejected503 (depth=9, saw503=true) 即现网永久 503。
5. 参数化超时 T=1..6 全部证伪 (depth=6+T); 结论: 仅当 T ≥ 客户端流式时长 D 才安全, 而 D 无上界 (http.go:124-125 不设 WriteTimeout, 事故 141.5s > 90s) ⇒ 不存在安全有限 T, T=∞ 退化为该 drain 协议。
6. 既有 15 模型/13 反例输出逐字节不变 (diff 验证)。

门禁: reachability.mjs exit 0; mutation_check.mjs exit 0; 两脚本合计 1.62s (<3s); formal/tla 无未提交改动。

剩余 (写权限外, 已记 ISSUES.md WS7-1): 按模型要求在 cmd/server/main.go 落地维护门 + SIGUSR1 drain —— 属 w3a 之后的 Go 侧切片。

请裁决: WS-4A2 签收?
