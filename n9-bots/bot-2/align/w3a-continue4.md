继续 (follow-up): 完成全部剩余后 worker_done。当前 ~79 非测试 + ~107 测试编译失败属迁移中期预期, 不必回头修中间态, 直奔终态 (但每个绿色检查点继续提交)。

剩余清单:
1. ~79 个非测试文件 ent 引用: 构造签名 *dbent.Client 全量替换为你的新仓储接口/领域结构体; user_profile_identity 迁移期双轨拆除。
2. ~107 个测试文件编译修复 (accountRepositoryEnt 方法剥离后的 unit 测试), 全部切新仓储/mock。
3. 18 个 enttest (SQLite) 承接 (禁 t.Skip): payment/auth 窄接口 + 轻量内存实现; repository 6 个拆 integration 真 PG 与 unit sqlmock/内存 Connector。
4. service/handler/payment/cmd 各层 ent 耦合清零 (handler payment 用 service.PaymentOrder/SubscriptionPlan/PaymentProviderInstance 领域结构体)。
5. 物理删除 backend/ent/ 与 entgo.io/ent 引用。
6. 最终 go mod tidy: 抹除 entgo.io/ent、ristretto、patrickmn/go-cache、gorilla/websocket、mapstructure、MoeForge/moego。

门禁 (终态一次性验收): make test-unit 100% 绿 (无外部 DB 真测); go test -tags=integration -run "^$" ./... 编译绿; 全量 integration 绿 (除已记录基线 TTL 噪音); go build ./cmd/server + go vet ./... 绿。worker_done 报: commit SHA 列表、删前/删后 LOC (ent/ 应 -270,411)、go.mod 依赖数变化、测试承接清单。
