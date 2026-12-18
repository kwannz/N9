监督方中期抽查 5 条关键情报 (立即执行):

1. BillingCache TTL 抖动 = 基线 Redis 整秒噪音 (billing_cache_integration_test.go:57-59,105-117 用 TTL 非 PTTL + 1s 容差), 与你无关, 记录即可勿分心。

2. 【紧急】动 service/payment_*.go 之前立即 rebase 到最新 pro-main (10347788b): 你当前基于 e32decb55; WS-3D 已改 payment_fulfillment.go (+35 行异号 tradeNo 审计) 并新增依赖 enttest 的 pbt_silent_accounting_corners_test.go。现在 rebase 零冲突 (你已提交的只改了 repository/ 与 pkg/dbtx), 等改完 payment_*.go 再 rebase 必撞车。监督方正式授权: 全仓仅剩你单写手, 写权限扩至 backend/** 所有残留 ent 引用文件。

3. Batch 1 漏同步: sql_account_repo.go:90-96 的 entRepo() 只同步了 schedulerCache, 漏了 r.ent.protector = r.protector (sql_user_repo.go:67 有) —— 双轨期内入 ent.Tx 上下文写账号会凭据漏密封, 过渡期补上 (Batch 4 删 r.ent 为止)。

4. 全仓 ent 直依赖面 (除 repository/ 与 service/payment_*.go 外还有 4 块, 一并覆盖):
   a. internal/payment/ 4 文件 (load_balancer.go/wire.go/load_balancer_test.go/load_balancer_fail_closed_test.go, 直查 payment_provider_instances/payment_orders);
   b. internal/handler/ 10 生产 + 8 测试: payment_handler.go 与 admin/payment_handler.go 直接消费 *dbent.PaymentOrder/*dbent.SubscriptionPlan 等生成结构体 —— 迁移时定义 service.PaymentOrder / service.SubscriptionPlan / service.PaymentProviderInstance 领域结构体, 连根拔除 handler 对 ent 生成类型的耦合; auth_*_oauth.go/auth_oauth_pending_flow.go 主要为 ent 错误判定或事务类型;
   c. internal/service/ 其余 21 个非 payment 事务文件 (admin_group/admin_service/admin_user/app_client_bootstrap/app_client_service/auth_* 6 文件/custom_admin_key_* 3 文件/promo_service/redeem_service/subscription_service/usage_service/user_platform_quota_defaults/wire.go): entClient.Tx(ctx) + ent.NewTxContext 统一切 db.BeginTx + dbtx.WithTx;
   d. cmd/ 5 文件 (cmd/server/{main,wire,wire_gen}.go, cmd/cleanup-ingress-reject-logs/main.go, cmd/jwtgen/main.go)。

5. Batch 4 最大暗礁: 18 个 enttest (SQLite 内存库) 单测靠 sql_core.go:43-47 的 !entClientIsPostgres 回退 r.ent; sql_*_repo 用 PG 专有 SQL ($1/ILIKE/jsonb_set/ANY($1)/RETURNING), 删 ent 后 make test-unit 无外部 PG 跑不了。
   布局要求 (监督方): payment/auth 存储层抽窄接口 + 轻量内存实现供 service/handler/payment 单测与 pbt_silent_accounting_corners_test.go 使用 (零 SQLite/CGO, 严禁 t.Skip 弱化); repository/ 原 6 个 enttest 单测拆成 sql_contract_batch*_test.go (-tags=integration 真实 PG) 与 sqlmock/内存 driver.Connector (-tags=unit); 删掉 backend/ent/ 后 make test-unit 在无外部 DB 下必须 100% 真测全绿。

其余任务与门禁不变。
