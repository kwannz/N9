继续 (follow-up): 剩余面已收窄到 ~10 非测试文件级, 完成后 worker_done。

剩余清单:
1. ~10 个非测试文件: repository ent.go / wire.go InitEnt 改 InitDB、cmd 5 文件、dbtx.SQLDBFromEntDriver、auth_service.EntClient / payment_service 残留 —— 全部清零。
2. 108 个测试文件编译修复 (切新仓储/mock)。
3. 18 个 enttest (SQLite) 承接 (禁 t.Skip): payment/auth 窄接口 + 轻量内存实现; repository 6 个拆 integration 真 PG 与 unit sqlmock/内存 Connector。
4. 物理删除 backend/ent/ (-270,411 LOC) 与 entgo.io/ent 引用。
5. 最终 go mod tidy: 抹除 entgo.io/ent、ristretto、patrickmn/go-cache、gorilla/websocket、mapstructure、MoeForge/moego。

门禁 (终态一次性验收): make test-unit 100% 绿 (无外部 DB 真测); go test -tags=integration -run "^$" ./... 编译绿; 全量 integration 绿 (除已记录基线 TTL 噪音); go build ./cmd/server + go vet ./... 绿。worker_done 报: commit SHA 列表、删前/删后 LOC (ent/ 应 -270,411)、go.mod 依赖数变化、测试承接清单。
