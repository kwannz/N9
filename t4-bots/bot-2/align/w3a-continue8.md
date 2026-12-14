继续 (follow-up): handler 编译暂断属迁移中期预期, 续完并直奔终态, 完成后 worker_done。

剩余清单:
1. handler 剩余 ~400 行 ent 查询: ensurePendingOAuthIdentityForUser / ensurePendingWeChat* / chooseWeChat* / applyPendingOAuthBindingTx / transition 等, 及 auth_email / oidc / dingtalk / linuxdo / wechat 兼容查询 —— 全部切 SQL 直扫/领域结构体。
2. auth_service / auth_email_binding / auth_oauth_* 服务、custom_admin_key_*、error_translate / ent.go / wire.go、cmd 5 文件、dbtx.SQLDBFromEntDriver 残留清零 (auth_ent_bridge.go 在全部迁移完后删除)。
3. 108 个测试文件编译修复 (切新仓储/mock)。
4. 18 个 enttest (SQLite) 承接 (禁 t.Skip): payment/auth 窄接口 + 轻量内存实现; repository 6 个拆 integration 真 PG 与 unit sqlmock/内存 Connector。
5. 物理删除 backend/ent/ (-270,411 LOC) 与 entgo.io/ent 引用。
6. 最终 go mod tidy: 抹除 entgo.io/ent、ristretto、patrickmn/go-cache、gorilla/websocket、mapstructure、MoeForge/moego。

门禁 (终态一次性验收): make test-unit 100% 绿 (无外部 DB 真测); go test -tags=integration -run "^$" ./... 编译绿; 全量 integration 绿 (除已记录基线 TTL 噪音); go build ./cmd/server + go vet ./... 绿。worker_done 报: commit SHA 列表、删前/删后 LOC (ent/ 应 -270,411)、go.mod 依赖数变化、测试承接清单。
