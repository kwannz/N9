继续 (follow-up, 最后一程): 非测试文件已清零, 只剩测试承接与删除收尾, 完成后 worker_done。

剩余清单:
1. 108 个测试文件编译修复与承接: enttest (SQLite) 单测 —— payment/auth 窄接口 + 轻量内存实现 (service/handler/payment 单测 + pbt_silent_accounting_corners_test.go, 禁 t.Skip, 保留商业/并发属性断言); repository 6 个 enttest 拆 sql_contract_batch*_test.go (-tags=integration 真 PG) 与 sqlmock/内存 driver.Connector (-tags=unit); 其余测试切新仓储/mock。
2. 物理删除 backend/ent/ (-270,411 LOC) 与 entgo.io/ent 引用。
3. 最终 go mod tidy: 抹除 entgo.io/ent、ristretto、patrickmn/go-cache、gorilla/websocket、mapstructure、MoeForge/moego。

门禁 (终态一次性验收): make test-unit 100% 绿 (无外部 DB 真测); go test -tags=integration -run "^$" ./... 编译绿; 全量 integration 绿 (除已记录基线 TTL 噪音); go build ./cmd/server + go vet ./... 绿。worker_done 报: commit SHA 列表、删前/删后 LOC (ent/ 应 -270,411)、go.mod 依赖数变化、测试承接清单。
