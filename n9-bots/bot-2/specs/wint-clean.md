# WS-INT-CLEAN 集成测试清零 + payment 空指针 P0（新 worktree wint-clean，基于 pro-main @ fd7837252）

你在新建隔离工作树（`new-child`，分支/名 `wint-clean`，基 `pro-main`）内完成以下工作。

## 首行铁律
只允许在本隔离工作树内读写并留在当前分支；严禁 cd 主工作树、严禁 `git checkout` 切分支、
严禁 `rebase`/`push`、严禁设置隔离 `GOCACHE`（共用默认）。

## 独占文件边界（与其他并行切片零重叠）
- 生产文件（仅 1 个）：`backend/internal/payment/model.go`（及 `backend/internal/payment/*_test.go`）
- 测试文件（7 个）：
  - `backend/internal/service/payment_config_providers_test.go`
  - `backend/internal/service/payment_resume_lookup_test.go`
  - `backend/internal/service/payment_resume_service_test.go`
  - `backend/internal/service/pbt_silent_accounting_corners_integration_test.go`
  - `backend/internal/service/payment_refund_hardening_test.go`
  - `backend/internal/service/payment_load_balancer_daily_usage_integration_test.go`
  - `backend/internal/repository/idempotency_repo_expiry_guard_integration_test.go`

## 任务
1. **[生产 P0 空指针 Panic 修复]** `payment/model.go:130-132`（`SQLStore.GetInstanceByID`）：无行时返回 `sql.ErrNoRows` 而非 `(nil, nil)`（堵死 `load_balancer.go:404-408` `GetInstanceConfig` 解引用 `inst.Config` 的 panic），补回归单测。
2. **[清零 internal/service 全部 4 个 WS-3A 遗留破损集成测试]**：
   - `payment_config_providers_test.go`（含 `:419` `:652` 等）：为测试中字面量构造的 `PaymentConfigService` 补注 `db: serviceIntegrationDB` 并做好测试实例隔离；
   - `payment_resume_lookup_test.go`：补注 `db: client`、`:113` `provider_snapshot` 列、`:181` `order.OutTradeNo` 回填及用例数据隔离；
   - `payment_resume_service_test.go:576`：修复反引号 SQL 误嵌 Go 标识符 `payment.TypeAlipay`、补注 `db` 并消除共享库 `t.Parallel()` 污染；
   - `pbt_silent_accounting_corners_integration_test.go`：硬编码 `pbt@example.com` 与 `"pbt_otn_" + status` 改为每次迭代唯一后缀，消除共享 PG18 唯一索引冲突。
3. **[顺手收口 3 处测试卫生]** ① `payment_refund_hardening_test.go:484-491` 移除手工建旧复合索引 `idx_payment_audit_logs_order_action_uniq`（直接依赖迁移 261）；② `payment_load_balancer_daily_usage_integration_test.go` 补今日 `PAID+PENDING` 多单累加与 `slog` 0 WARN 断言；③ `idempotency_repo_expiry_guard_integration_test.go` `:105/:123/:233` 补 `cleanupIdempotencyRecord`，并发子协程 `require` 改 error channel 回传主协程断言。

## 验收与提交
- 门禁（全绿才可提交）：`CI=true go test -count=1 -race ./internal/payment/...`；`CI=true go test -count=1 -tags=integration ./internal/repository/...`；`CI=true go test -count=1 -tags=integration -skip "TestOpenAIWSHTTPBridgeSharedItemsCountedOnceForLargeFrame" ./internal/service/...` —— 要求 **0 FAIL、0 SKIP**，附真 PG18 完整通过输出。
- 第 1 项（生产 P0）修复完成且 payment 包测试绿后**立即 `git add -A && git commit` 落盘第一个里程碑提交**，其余为后续提交。
- 提交后立即报告 commit SHA 与门禁结果，严禁自行合入 pro-main。
