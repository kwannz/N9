继续 (follow-up): 完成 Batch 4 剩余全部后 worker_done。

剩余清单:
1. ~91 个非测试文件 ent 引用: *RepositoryEnt 双轨回退文件删除与 dispatch 清理; announcement / affiliate / channel_monitor* / app_client / user_attribute / usage_cleanup / composite_model_route / user_profile_identity / credential_storage / ent.go / wire.go; service 层 admin/auth/app_client/custom_admin_key/subscription/wire; handler auth_*_oauth; internal/payment 2 文件; cmd 5 文件。
2. ~107 个测试文件 ent/enttest 残留清理。
3. 18 个 enttest (SQLite) 单测承接 (禁 t.Skip): payment/auth 窄接口 + 轻量内存实现 (service/handler/payment 单测 + pbt_silent_accounting_corners_test.go); repository 6 个拆 sql_contract_batch*_test.go (-tags=integration 真 PG) 与 sqlmock/内存 driver.Connector (-tags=unit)。
4. handler 的 payment_handler.go / admin/payment_handler.go 用 service.PaymentOrder / service.SubscriptionPlan / service.PaymentProviderInstance 领域结构体拔除 ent 生成类型耦合 (如未完成)。
5. 物理删除 backend/ent/ 与 entgo.io/ent 代码引用。
6. 最终 go mod tidy: 抹除 entgo.io/ent、ristretto、patrickmn/go-cache、gorilla/websocket、mapstructure、MoeForge/moego。

门禁: make test-unit 100% 绿 (无外部 DB 真测); go test -tags=integration -run "^$" ./... 编译绿; 全量 integration 绿 (除已记录基线 TTL 噪音); go build ./cmd/server + go vet ./... 绿。worker_done 报: commit SHA 列表、删前/删后 LOC 统计 (ent/ 应 -270,411)、go.mod 依赖数变化、测试承接清单。
