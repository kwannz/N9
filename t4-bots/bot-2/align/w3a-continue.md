收到中期报告。任务尚未完成, 请继续 (此消息开启你的 follow-up Task, 完成后 worker_done):

1. 完成 payment 服务层 SQL 迁移 (payment_order/payment_audit_log/payment_provider_instance/subscription_plan 四表由 service/payment_*.go 直接用 ent, 需迁移到静态 SQL + rows.Scan, 双轨契约测试), 收尾 Batch 2。
2. 推进 Batch 3 (usage_log/redeem/promo_code/promo_code_usage/idempotency_record/user_platform_quota/setting/security_secret) 与 Batch 4 (剩余表 + 物理删除 backend/ent/)。
3. Batch 4 收尾硬步骤 (监督方授权, 之前已发): rebase 最新 pro-main (10347788b) → 迁移全部残留 ent/enttest 引用 (含 WS-3D pbt_silent_accounting_corners_test.go 的 enttest 内存 SQLite 夹具) → 清零 usage_log_repo.go 最后一处 go-cache (标准库轻量结构) → 物理删除 backend/ent/ → 执行最终 go mod tidy (抹除 entgo.io/ent、ristretto、patrickmn/go-cache、gorilla/websocket、mapstructure、MoeForge/moego)。
4. 注意基线 BillingCache TTL 抖动问题: 如属真实 flake 请修; 如环境噪音记录即可。

最终门禁: make test-unit 100% 绿; go test -tags=integration -run "^$" ./... 编译绿; 全量 integration 绿 (除已注明基线噪音); go build ./cmd/server + go vet ./... 绿。worker_done 报 branch + commit SHA 列表 + 删前/删后 LOC 统计 + go.mod 依赖数变化 + 契约测试清单。
