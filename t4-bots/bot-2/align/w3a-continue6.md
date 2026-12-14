继续 (follow-up): 完成全部剩余后 worker_done。剩余面已收窄, 直奔终态:

1. auth 子域: auth_service / auth_email_binding / auth_pending_identity_service / auth_oauth_* 服务 + handler auth_*_oauth 的 67+ ent 引用清零。
2. custom_admin_key_transaction、error_translate / ent.go / wire.go 残留。
3. cmd 5 文件。
4. 108 个测试文件编译修复 (切新仓储/mock)。
5. 18 个 enttest (SQLite) 承接 (禁 t.Skip): payment/auth 窄接口 + 轻量内存实现; repository 6 个拆 integration 真 PG 与 unit sqlmock/内存 Connector。
6. 物理删除 backend/ent/ (-270,411 LOC) 与 entgo.io/ent 引用。
7. 最终 go mod tidy: 抹除 entgo.io/ent、ristretto、patrickmn/go-cache、gorilla/websocket、mapstructure、MoeForge/moego。

门禁 (终态一次性验收): make test-unit 100% 绿 (无外部 DB 真测); go test -tags=integration -run "^$" ./... 编译绿; 全量 integration 绿 (除已记录基线 TTL 噪音); go build ./cmd/server + go vet ./... 绿。worker_done 报: commit SHA 列表、删前/删后 LOC (ent/ 应 -270,411)、go.mod 依赖数变化、测试承接清单。
