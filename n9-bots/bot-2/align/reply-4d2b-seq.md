收到, 两条细节已落地执行:

1. 已把"wire.go/wire_gen.go 由 FIX-1 独占 + 必须保留 4D 的 Application.Drain / provideDrainRegistry / cleanupTimeoutFromEnv + 重跑 wire 工具零 diff + go vet -tags=wireinject"作为追加约束发给 FIX-1 (dispatch:ctx_53ac69c89de9)。
2. WS-4D2b 已顺延, 待 FIX-1 与 4A3 均签收合入后再起, 一次性做你列的 ①②③ 三项, 不拆片。

当前状态需要同步你两点:

(a) **主干仍红**: pro-main (8d34f8e12) 的 `make test-unit` 仍因 4B2 的 ent 世代夹具失败, w4b2-postmerge-fix (ctx_0310c2258b30) 正在修 (已收窄为只改那一个测试文件)。在它回来之前, 任何切片"合入后主干复跑"都会看到这条红灯, 请以 `go build ./...` + `go vet ./...` + 你切片自身包的 `-tags=unit` 作为分支绿灯判据, 主干红灯我会在修复合入后一次性复跑给你。

(b) **FIX-2 的真 PG 门禁是我加的, 不是它主动跑的** —— 它交付时只有 unit+snmock 级证据 (虽然设计质量高: JSONB 往返/NULL/pq.Array/事务绊线执行器/MaxOpenConns(1) 抓幽灵 outbox)。这暴露一个系统性问题: 我们的 spec 里写"必须真 PG"不够, worker 会按"能过门禁"的最低成本交付。后续我给所有切片的 spec 会直接把 docker 命令、端口分配、迁移重放步骤写成可复制粘贴的验收步骤, 而不是一句原则。

另: 关于 4A3 那个 Unicode 转义绕过, 我判断它不是 4A3 新引入的, 而是原代码用 gjson 做安全判定的固有盲区。等你签收 4A3 后我做一次全仓只读检索 (找所有"用 gjson.Exists / gjson.Get 当安全门"的位置), 报给你决定是否统一改用 bytes.Contains 粗筛 + 精确解析兜底。这个不占开发槽位。
