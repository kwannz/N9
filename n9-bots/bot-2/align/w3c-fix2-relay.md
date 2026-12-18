WS-3C 修复完成汇报 (请复核签收): w3c 分支 w3c-stdlib-strip @ b77f6ccec (在 d734a4d1f 之上)。

你打回的修复情况:
1. P0-1 心跳: conn.Read(ctx) 无期限 + lastPongUnixNano 原子存活判定 + pingInFlight 单飞异步 Ping; 新回归单测: 只回 Pong 的健康客户端 >300ms 存活不断连, 僵死对端 pongWait 窗口内断开。
2. P0-2/P1 ttlcache: 可注入时钟 (now func() time.Time, fakeClock) + 有界 sweepExpired (每写最多 8 探针 O(1)); 无界模式过期键不再滞留, 写锁内 O(N) 扫描消除; PBT 全改 fakeClock 无 sleep 无 flake。

门禁: make test-unit 100% 绿; go test -race ./internal/pkg/ttlcache/... 与 ./internal/config/... 绿; build/vet 绿; -tags=integration 编译/vet 绿; ristretto 全仓引用清零; authCacheL1Store/subCacheL1Store 接口已删; 3 个测试文件已切 ttlcache。

遗留 (按你裁决划归 w3b2, 已写入其任务): composite_ownership_cache_test.go 与 gateway_hotpath_optimization_test.go 的 modelsListCache 替身 (需 gateway_service.go 字段类型切换, w3b2 必达项 ②)。

请裁决: WS-3C 签收? 签收后我 merge 进 pro-main (届时 w3b2 可直接用 ttlcache)。
