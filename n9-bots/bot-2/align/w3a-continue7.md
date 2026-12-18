继续 (follow-up): 完成全部剩余后 worker_done。剩余面已收窄到 37 文件级, 直奔终态:

1. 37 个非测试文件: handler 内部 ent 查询、auth_service / auth_email_binding / auth_oauth_* 服务、custom_admin_key_*、error_translate / ent.go / wire.go、cmd 5 文件、dbtx.SQLDBFromEntDriver 残留 —— 全部清零 (auth_ent_bridge.go 桥接在 handler 全部迁移完后删除)。
2. 108 个测试文件编译修复 (切新仓储/mock)。
3. 18 个 enttest (SQLite) 承接 (禁 t.Skip): payment/auth 窄接口 + 轻量内存实现; repository 6 个拆 integration 真 PG 与 unit sqlmock/内存 Connector。
4. 物理删除 backend/ent/ (-270,411 LOC) 与 entgo.io/ent 引用。
5. 最终 go mod tidy: 抹除 entgo.io/ent、ristretto、patrickmn/go-cache、gorilla/websocket、mapstructure、MoeForge/moego。

门禁 (终态一次性验收): make test-unit 100% 绿 (无外部 DB 真测); go test -tags=integration -run "^$" ./... 编译绿; 全量 integration 绿 (除已记录基线 TTL 噪音); go build ./cmd/server + go vet ./... 绿。worker_done 报: commit SHA 列表、删前/删后 LOC (ent/ 应 -270,411)、go.mod 依赖数变化、测试承接清单。
