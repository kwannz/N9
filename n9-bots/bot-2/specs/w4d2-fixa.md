# WS-4D2 返修 A（w4d2-payment-idem @ 11d796679）

监督方复核结论：FAIL（打回返修：3 P0 + 2 P1 + load_balancer 1 行 P0）。你在既有工作树
`/Users/leon/orca/workspaces/pro-sub2api/w4d2-payment-idem`（分支 `w4d2-payment-idem`，HEAD `11d796679`）内定点返修。

## 允许修改的文件（独占边界，禁止触碰任何其他生产代码）
- `backend/internal/repository/idempotency_repo.go`（143-147 与 180-190 行附近）
- `backend/internal/repository/system_operation_lock_service.go`（153-157 行附近）
- `backend/migrations/261_harden_payment_audit_logs_partial_unique_indexes.sql`
- `backend/internal/service/payment_refund.go`（48-55 行附近）
- `backend/internal/service/load_balancer.go`（201 行附近，在 payment/service 包内，若不在则按真实路径定位）
- 以上改动对应的新增/修改测试文件（含 `payment_fulfillment_audit_conflict_integration_test.go`）

## 修复内容（6 项）
1. **[P0-1] `TryReclaim` 活锁守卫**：`idempotency_repo.go:143-147` 现 SQL `AND (expires_at <= $6 OR locked_until IS NULL OR locked_until <= $6)` 在 `locked_until > now` 且 `expires_at <= now` 时绕过租约强抢锁（双 worker 脑裂）。改为：任何状态下 `locked_until IS NOT NULL AND locked_until > $6` 绝不可被抢占，`locked_until` 守卫必须为强制 `AND (locked_until IS NULL OR locked_until <= $6)`，严禁与 `expires_at <= $6` 并列 `OR`。同步反转 `TestIdempotencyRepo_TryReclaim_ExpiredTTLWithLiveLockIsReclaimable`：活锁未过期时断言 `taken == false`。
2. **[P0-2] `succeeded` 终态不可重夺**：`MarkSucceeded`（`idempotency_repo.go:221`）置 `locked_until = NULL, expires_at = now + ttl`，当前 `OR locked_until IS NULL` 让未过期 succeeded 记录被重夺。修复：`failed_retryable`/`processing` 允许在 `(locked_until IS NULL OR locked_until <= $6)` 重夺；`succeeded`（及其余终态）必须同时满足 `expires_at <= $6 AND (locked_until IS NULL OR locked_until <= $6)`。同步核对 `SystemOperationLockService.Release(succeeded=true)`（`system_operation_lock_service.go:153-157`）：释放全局锁时 `expires_at` 置为 `now`（或走专用释放）保证全局锁可立即重入。真 PG18 补「未过期活锁永不可抢占」「未过期 succeeded 永不可抢占」单测/PBT。
3. **[P0-3] 迁移 261 去重 CTE**：`261_harden_payment_audit_logs_partial_unique_indexes.sql:14-23` 在 `CREATE UNIQUE INDEX` 前增加幂等去重 CTE（参考 `131_affiliate_rebate_hardening.sql:30-38`）：① 返佣按 `PARTITION BY order_id ORDER BY CASE WHEN action='AFFILIATE_REBATE_APPLIED' THEN 0 ELSE 1 END, id ASC` 仅删 `rn > 1`（必须优先保留 APPLIED 防破坏返利追回）；② `SUBSCRIPTION_ASSIGNED` 按 `PARTITION BY order_id ORDER BY id ASC` 仅删 `rn > 1`。在 `payment_fulfillment_audit_conflict_integration_test.go` 补真 PG18 测试：预插同单 `APPLIED+SKIPPED` 与双 `SUBSCRIPTION_ASSIGNED` → 重放 261 → 断言保留 APPLIED 与首条订阅 → 二次重放幂等无错。
4. **[P1-1] `getOrderProviderInstance`**：`payment_refund.go:48-55` 仍把 `sql.ErrNoRows` 吞成 `(nil, nil)`（导致 confirmPayment 在绑定实例已删时静默放行）。移除 L50-52，直接返回 `sql.ErrNoRows`，并补验证单测。
5. **[P1-2] `ExtendProcessingLock` 单调续租**：`idempotency_repo.go:180-190` 改为 `SET locked_until = GREATEST(COALESCE(locked_until, $2), $2), expires_at = GREATEST(expires_at, $3)`（保单调不回退，不因 1ms NTP 抖动误杀续租协程），补并发 PBT + NTP/等值边界测试。
6. **[P0 独立 1 行] `load_balancer.go:201` 缺 `pq.Array(ids)`**：`lib/pq` 对裸 `ANY($N)` 报错被静默降级为 usageMap 空 → 全站支付渠道日限额形同虚设。改为 `[]any{pq.Array(ids), todayStart}` 并补真 PG18 集成测试：`attachDailyUsage` 返回真实已用额度，超过 `DailyLimit` 必须拦截。（全仓已复扫：仅此一处遗漏；w3afix2 已修 user_attribute_repo.go:271。）

## 硬性纪律
- 严禁 `git checkout`/`git rebase`/`git merge`/`git push`/改 `go.mod` 依赖/新增依赖。
- 严禁 cd 到主仓库 `/Volumes/ROG ESD-S1C Media/pro-sub2api` 或任何其他 worktree。
- 共用默认 `GOCACHE`：严禁设置 `GOCACHE=/tmp/.../gocache-*` 等隔离缓存。
- 每处修复「先红后绿」补测试。

## 验收与提交（尽早落盘里程碑）
- 门禁：`go build ./...` 绿；`go vet ./...` 绿；`-tags=unit` 相关包全绿；`-race` 相关 PBT 绿；真 PG18 补测绿。
- P0-1/P0-2/P0-3/P1-1/第 6 项完成且 unit 门禁绿后**立即 `git add -A && git commit` 落盘第一个里程碑提交**（commit message 形如 `fix(w4d2-返修A): TryReclaim 租约守卫 + 261 去重 + pq.Array ...`），P1-2 与 PG18 补跑作为后续提交。绝不允许零提交状态下继续堆改动。
- 提交后立即报告：commit SHA、门禁结果、PG18 实证结果。严禁自行合入 pro-main。
