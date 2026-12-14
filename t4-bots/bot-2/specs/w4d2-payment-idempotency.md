工作树纪律 (首要约束): 只允许在你启动时的隔离工作树内读写并留在当前分支; 严禁 cd 到主仓库目录, 严禁 git checkout 新建/切换分支, 严禁在主工作树内 git add/commit/stash/merge。共用默认 GOCACHE。

你是 Orca 中被派出的 worker (pi agent)。仓库在你启动时的工作树, 基线 pro-main (=8d34f8e12)。NOEXP 商用定制版 sub2api (Go)。

任务: WS-4D2 —— 支付与幂等 P0 收口 (这是上线前最后一批商业正确性缺口)。

独占文件范围 (不得越界):
- backend/internal/repository/idempotency_repo.go + idempotency_repo*_test.go
- backend/internal/service/payment_order.go + payment_order*_test.go
- backend/internal/handler/payment_handler.go + payment_handler*_test.go
- backend/internal/service/payment_fulfillment.go + payment_fulfillment*_test.go
- backend/internal/service/payment_refund.go + payment_refund*_test.go
- backend/internal/service/payment_order_lifecycle.go + payment_sql.go (+ 其测试)
- backend/internal/service/phase2_fixedpoint_and_refund_test.go
- backend/migrations/261_harden_payment_audit_logs_partial_unique_indexes.sql (新建)
严禁触碰: cmd/server/**, repository 下其他文件, 其他 handler/service 文件, backend/internal/service/payment_receipt_email_wiring_test.go (另有 worker 在修)

交付目标 (每条必须"失败转绿"回归测试):
1. [P0 幂等] idempotency_repo.go TryReclaim 补 `expires_at <= now` 守卫 (过期记录不得被误判为独占); ExtendProcessingLock 必须单调推进 (新租约 > 旧租约, 回退则拒绝); 补并发 PBT 状态机测试。
2. [P0 日限额] payment_order.go checkDailyLimit 改 `decimal` 净限额口径 (禁 float64 累加), 并把未过期 `PENDING` 订单计入当日额度; 补属性测试证明"并发建多笔待支付单无法突破 $500 日限额"(原缺陷正是漏了 PENDING, 并发下可无限突破)。$500 与 $5 门槛语义不变。
3. [P0 源库对齐] 移除 payment_handler.go:289 的 belowMinRechargeDiagnostic 抢跑拦截, 把四要素诊断内聚回 payment_order.go: 恢复 PAYMENT_DISABLED 优先判断顺序、返回 `INVALID_AMOUNT` 错误码、`WithMetadata({min,max})`、并使用动态 `cfg.MinAmount`(而非写死 5.0)。前端依赖 code==INVALID_AMOUNT 与 metadata.min/max, 不得改变。
4. [P0 迁移 261 成对] 新建 261: DROP 旧的复合 (order_id, action) 唯一索引, 建两条单列 (order_id) 部分唯一索引:
   idx_payment_audit_logs_affiliate_rebate_order_uniq (WHERE action IN ('AFFILIATE_REBATE_APPLIED','AFFILIATE_REBATE_SKIPPED'))
   idx_payment_audit_logs_subscription_assigned_order_uniq (WHERE action = 'SUBSCRIPTION_ASSIGNED')
   同时改 payment_fulfillment.go 的 ON CONFLICT (order_id, action) WHERE ... → ON CONFLICT (order_id) WHERE ..., 并同步 phase2_fixedpoint_and_refund_test.go 的断言。
   **必须与 Go 改动同一提交原子落地**: 单落迁移会 42P10, 单落 Go 会找不到仲裁者。`internal/migrationcontract` 必须绿。
5. [P0 事务] payment_refund.go:1515 审计日志改走 `dbtx.WithTx(ctx, tx)` 内部写, 严禁脱离退款事务提前提交 (否则退款回滚但审计已落 = 账实不符)。
6. [P1] payment_order.go:183-187 SELECT ... FOR UPDATE 补 `AND deleted_at IS NULL`, 遇 sql.ErrNoRows 返回明确错误; :240-246 更新 recharge_code 后回填 order.RechargeCode; payment_refund.go:632,660 与 payment_fulfillment.go:727 统一走 s.paySQL(); payment_refund.go:48-50 保留 sql.ErrNoRows 语义。
7. [P2 但顺手] payment_order_lifecycle.go:334 LIKE 前缀匹配转义 `\_` 或改 starts_with; payment_sql.go:181-208 LIMIT 2 校验第二行恢复 NotSingular 语义。

Owner 硬门禁 (提审必附): 必须在本机隔离 `postgres:18-alpine` + `redis:8-alpine` 上重放全量迁移并实跑 `go test -count=1 -tags=integration` 覆盖本切片路径 (真实 NULL 列 / 真实软删行 / 真实 ON CONFLICT 并发冲撞 / 真实 PENDING 订单 / 真实密文 Protector), 附真实命令与输出。**纯 mock 单测不构成放行依据** (前面 13 个 P0 就是这么漏的)。docker 用法: `docker run -d --rm -e POSTGRES_PASSWORD=postgres -p 55432:5432 postgres:18-alpine` + `redis:8-alpine` 同理。

刚性红线: 商业语义不变 ($5 最低充值 / $500 日限 / 0.6x / 1.2x / 1:1 到账 / 退款屏障); 不改前端依赖的错误码与 metadata; 不引入新依赖; 中文头注释 3-6 行。

规则: 仓库无 GitHub remote, 不开 PR, 本地分支+commit 交付; 不合并其他 worker 分支; 提交前自查 diff 严格限于独占范围; 非零测试退出 = 任务失败。

交付门禁: make test-unit 全绿 (含你改动); go vet ./...; 真 PG18+Redis8 integration 全绿 (附原始输出); migrationcontract 绿; git diff --stat 核验边界。worker_done 报 branch + commit SHA + 逐条 P0 → 测试名映射 + 真 PG 命令输出。
