继续 (follow-up): 完成全部剩余后 worker_done。你已推进至仓库层近全量去 ent, 直奔终态:

剩余清单:
1. 76 个非测试文件: auth_identities 双轨 (repository/service/handler) 拆除、payment_sql ent 桥接移除、cmd 5 文件、构造签名 *dbent.Client 全量替换、error_translate。
2. 108 个测试文件编译修复 (切新仓储/mock)。
3. 18 个 enttest (SQLite) 承接 (禁 t.Skip): payment/auth 窄接口 + 轻量内存实现; repository 6 个拆 integration 真 PG 与 unit sqlmock/内存 Connector。
4. handler payment 领域结构体解耦 (service.PaymentOrder/SubscriptionPlan/PaymentProviderInstance)。
5. 物理删除 backend/ent/ (-270,411 LOC) 与 entgo.io/ent 引用。
6. 最终 go mod tidy: 抹除 entgo.io/ent、ristretto、patrickmn/go-cache、gorilla/websocket、mapstructure、MoeForge/moego。

门禁 (终态一次性验收): make test-unit 100% 绿 (无外部 DB 真测); go test -tags=integration -run "^$" ./... 编译绿; 全量 integration 绿 (除已记录基线 TTL 噪音); go build ./cmd/server + go vet ./... 绿。worker_done 报: commit SHA 列表、删前/删后 LOC (ent/ 应 -270,411)、go.mod 依赖数变化、测试承接清单。
