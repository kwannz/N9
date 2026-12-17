继续 (follow-up): 剩余 Batch 3 六表 + Batch 4 全部。完成后 worker_done。

Batch 3 剩余: redeem_code / promo_code / user_platform_quota / setting / security_secret / idempotency 六表仓库层迁至静态 SQL + rows.Scan, 双轨契约测试。

Batch 4 全部 (按监督方情报执行):
1. 清 87 个非测试 + 107 个测试文件的 ent/enttest 残留:
   a. internal/handler/ 的 payment_handler.go 与 admin/payment_handler.go: 定义 service.PaymentOrder / service.SubscriptionPlan / service.PaymentProviderInstance 领域结构体, 拔除 handler 对 ent 生成类型的耦合; auth_*_oauth.go / auth_oauth_pending_flow.go 的 ent 错误判定/事务类型同步切;
   b. internal/service/ 其余 21 个事务文件 (admin_*/app_client_*/auth_*/custom_admin_key_*/promo_service/redeem_service/subscription_service/usage_service/user_platform_quota_defaults/wire.go): entClient.Tx + ent.NewTxContext 统一切 db.BeginTx + dbtx.WithTx;
   c. internal/payment/ 4 文件 (load_balancer/wire/两测试): 切新 SQL 仓储;
   d. cmd/ 5 文件 (server/{main,wire,wire_gen}, cleanup-ingress-reject-logs/main.go, jwtgen/main.go)。
2. 18 个 enttest (SQLite) 单测承接 (禁 t.Skip 弱化): payment/auth 存储层抽窄接口 + 轻量内存实现供 service/handler/payment 单测与 pbt_silent_accounting_corners_test.go 使用 (零 SQLite/CGO, 保留商业/并发属性断言); repository/ 6 个 enttest 拆 sql_contract_batch*_test.go (-tags=integration 真 PG) 与 sqlmock/内存 driver.Connector (-tags=unit)。
3. 物理删除 backend/ent/ 与 entgo.io/ent 代码引用。
4. 执行最终 go mod tidy (监督方授权): 抹除 entgo.io/ent、ristretto、patrickmn/go-cache、gorilla/websocket、mapstructure、MoeForge/moego。
5. usage_log_repo.go 的 go-cache 你已清零, 确认。

门禁: make test-unit 100% 绿 (无外部 DB 下真测); go test -tags=integration -run "^$" ./... 编译绿; 全量 integration 绿 (除已记录基线 TTL 噪音); go build ./cmd/server + go vet ./... 绿。worker_done 报: commit SHA 列表、删前/删后 LOC 统计 (ent/ 应 -270,411)、go.mod 依赖数变化、契约/承接测试清单。
