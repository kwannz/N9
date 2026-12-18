监督方复核 WS-3C (d734a4d1f): viper reflect 替换质量合格, 但抓出 2 个 P0 + 1 个 P1, 修净再签收; 并授权你一并清零 5 个测试文件替身。

1. [P0-1 健康监控连接 60s 必断] backend/internal/handler/admin/ops_ws_handler.go:484-511:
   根因: 管理后台客户端只收 qps_update 并自动回 Pong 控制帧, 从不发应用层数据帧; coder/websocket 的 conn.Read(rctx) 内部消费 Pong 触发 OnPongReceived 写入 pongCh, 根本不会从 Read 返回 → case readDeadline = <-pongCh 永远不可达, 60s DeadlineExceeded 100% 触发; 且 coder/websocket 契约: Read 的 ctx 超时取消即永久关闭底层连接 → 健康客户端每 60s 必断。另 556 行主推流 select 内同步 conn.Ping(pctx) 会卡住 2s 推流。
   修复: 读协程直接 conn.Read(ctx) (严禁 WithDeadline); 用 lastPongUnixNano atomic.Int64 (建连初始化 now, OnPongReceived 原子更新) 维护心跳存活; pingTicker 分支先查 time.Since(time.Unix(0, lastPongUnixNano.Load())) > qpsWSPongWait 则 cancel() 断连; pingInFlight atomic.Bool 单飞起轻量协程 conn.Ping(pctx) (超时 qpsWSPongWait, 失败 cancel()), 零阻塞 2s QPS 推流。
   必补回归单测: 心跳参数参数化 (测试设 pingInterval=30ms, pongWait=120ms), 验证 "只回 Pong 零数据帧" 的健康客户端持续存活 >300ms 不断连, 不回 Pong 的僵死对端在 pongWait 窗口内准确断开。

2. [P0-2 无界模式慢性 OOM] backend/internal/pkg/ttlcache (ttlcache.go:38-47 & 143-158): cap==0 时无后台清理且写入期零顺带清理, 一次性临时键过期后永久滞留 → 慢性 OOM。与 P1 一并按下面方案根治。

3. [P1 写锁内 O(N) 扫描 + -race flake] evictOneLocked 写锁内遍历整条分片链表逐节点 time.Now() (65536 未过期时每次驱逐 4096 次系统调用); 监督方实跑 -race: TestTTLCachePBT_CapacityBoundAndEvictionDeterministic FAIL ("k93" 终态不一致, 真实时钟毫秒抖动; LazyTTLExpiry 在 Rapid 循环内 time.Sleep 拖 5.5s)。
   KISS 统一根治 (P0-2 + P1):
   a) Cache 增加 now func() time.Time (默认 time.Now, 包内测试注入 fakeClock 虚拟可控时钟, 彻底消灭 time.Sleep 与真实时钟抖动 flake);
   b) setExpiry 更新已有键时 s.keys.MoveToBack(el); 每次写入仅取 1 次 now := c.now(); 无论 cap==0 还是 cap>0, 先用分片游标 s.sweep *list.Element 有界探测最多 8 个节点 (队首+游标步进, O(1) 常数锁耗时) 顺带摘除过期条目; 若 cap>0 && s.keys.Len() >= s.cap 仍满则直接摘除 s.keys.Front();
   c) 补 PBT: 无界模式持续写入过期新键后驻留条目数有界不泄漏。

测试替身清零 (监督方正式授权):
- 4 个 openai_ws_*_test.go 的 gorilla → w3b 已改完, 你勿碰; usage_log_repo.go → 3A; gateway_service.go → 3B。
- 你本次提交中把以下 5 个测试文件直接切至 ttlcache: auth_cache_invalidation_outbox_test.go、subscription_assign_idempotency_test.go、billing_inflight_reservation_test.go、composite_ownership_cache_test.go、gateway_hotpath_optimization_test.go; 并顺手删除仅为兼容 ristretto 测试替身而造的 authCacheL1Store / subCacheL1Store 冗余接口 (直接用 *ttlcache.Cache)。

门禁重验: go test -count=1 -race ./internal/pkg/ttlcache/... 与 ./internal/config/... 全绿 (fakeClock, 无 flake); make test-unit 100% 绿; integration 编译绿; 心跳单测通过; 附新 commit SHA。
