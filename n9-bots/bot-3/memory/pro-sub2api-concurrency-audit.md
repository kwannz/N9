# `pro-sub2api` 高用户量 / 高并发生产数值配置与容量参数专项审计报告（2026-12-09）

> 审计基线：`/Volumes/ROG ESD-S1C Media/pro-sub2api` @ `pro-main (5ea27eb8e)`（只读审计）
> 结论：**15 项 P0**、**16 项 P1**、**7 项 P2**；同时锚定 **7 类不可触碰的 `sub2api` 商业/协议红线**。

## 一、P0 高并发必现 / 高危缺陷（优先代码收口 + Env/Compose 对齐）

1. **PG 连接池失配与无超时**：`config.go:2364-2367` 默认 `MaxOpen=256/MaxIdle=128` > PG 默认 `max_connections=100`；Compose App `50/10` 被 `UsageRecordWorkerPool(128..512)` + `OpsErrorLogger(32)` + 无节流 `DbFallbackMaxQPS(0)` 打爆；DSN 缺失 `connect_timeout=5s` / `statement_timeout=15000ms` / `lock_timeout=5000ms` / `idle_in_transaction_session_timeout=30000ms`（`config.go:1686-1716`、`ent.go:114-129`、`db_pool.go:3-7`）。
2. **Redis 内存无上限 & 连接池失配**：`deploy/docker-compose*.yml` 缺 `--maxmemory` + `--maxmemory-policy volatile-lru` 且用激进 `--save 60 1`（改为 `--save ""` + 纯 AOF `everysec`）；代码 `PoolSize=1024, MinIdle=128`（Compose `1024/10`）、无 `PoolTimeout`/`ConnMaxIdleTime`/超时上界（`config.go:2378-2382,3312-3329`、`redis.go:33-44`）→ 代码默认收口 `256/32`, `PoolTimeout=2s`, `ConnMaxIdleTime=5m`，钳位 `[16,2048]` / `[1s,30s]`。
3. **停机排空与 Cleanup 并发关下游丢账**（`WS-4D1` 覆盖中）：`main.go:187` 仅 `5s`；`wire.go:429-481` 并发关闭 WorkerPool / Combiner / BillingCache / QuotaFlusher → 分层顺序排空。
4. **OpenAI 上游响应头/首包无限等待**：`openai_response_header_timeout=0`、`openai_first_output_timeout_seconds=0`、通用 `response_header_timeout=600s`（`config.go:2568-2571`、`http_upstream.go:1046-1050`）→ 注意核对 `sub2api` 源库语义与长思考推理时间，默认收口须谨慎并可配（例如 `response_header_timeout` 钳位 `[10s,600s]`，避免误杀长 reasoning 模型）。
5. **`UsageRecordWorkerPool` vs `UsageBillingLaneCombiner` 超时倒挂与无界堆积**：`task_timeout=5s < postUsageBillingTimeout=15s(回退30s)`，`LaneCombiner.pending` 无界且 `Apply()` 忽略 `ctx.Done()`，`overflow="sync"` 回流请求协程（`usage_record_worker_pool.go:17-32`、`usage_billing_lane.go:15-17,55,105,218,240,266`）。
6. **`BillingCacheService` 写池过小 + 窗口重置无界起协程 + 静默丢弃 + 订阅无 `singleflight`**：`workers=10, buffer=1000` 偏小；`evaluateRateLimits` 跨窗口直接 `go func()` 击穿 DB；`QueueUpdateAPIKeyRateLimitUsage` 满队静默丢弃；`GetSubscriptionStatus` 缺 `singleflight`（`billing_cache_service.go:77-81,476-502,719-741,760-769`）。
7. **`ConcurrencyService` 单协程串行心跳**：`refreshActiveSlotsOnce` 对 `activeSlots` 串行逐条发 2 次 Redis RTT，5000 并发耗时超 30s 心跳周期导致 60s 活体租约误过期（`concurrency_service.go:237-240,396-439`）→ 改分块 Pipeline（256~500/批）。
8. **调度 DB 回退无节流**：`Scheduling.DbFallbackMaxQPS=0` & `DbFallbackTimeoutSeconds=0`（`config.go:2717-2720`）→ 默认 `50 QPS` / `3s`。
9. **客户端可控无界 `sync.Map` DoS OOM + 无界 `ttlcache.New`**：`billing_service.fallbackWarnSeen` 以客户端 `model` 作键永不清理（`billing_service.go:337,1781`）→ 改有界 `cap=2048`；全仓 `ttlcache.New` 改 `NewWithCap`；`httpclient/pool.go`、`req_client_pool.go`、`http_upstream.go` 改 O(1) LRU 上限。
10. **大响应体 & SSE 缓冲脱离内存预算 + 无界 `io.ReadAll`**：`max_line_size=500MiB`、`upstream_response_read_max_bytes=128MiB`（`config.example.yaml:289` 错写 `8MiB`）；8 处外部 HTTP `io.ReadAll` 缺 `io.LimitReader`（`backup_s3_store.go:44` 等）。
11. **`config.Validate()` 缺上界校验防 `time.Duration` 溢出与 `int32(h2c.*)` 截断**：`config.go:2925-2930,3312-3329,3655-3764`、`server/http.go:144-145`。
12. **H2C `MaxConcurrentStreams=50` + Caddy `keepalive_idle_conns=256`**：反代高并发排长队（`config.go:2188`、`deploy/Caddyfile:50`）→ H2C 默认 `250`（钳位 `[50,4096]`）、Caddy `1024~2048`。
13. **`RedeemService` 锁无 owner token 原子释放**：`redeemLockDuration=10s`，直接 `DEL` 可误删后继者锁（`redeem_service.go:33-34`、`redeem_cache.go:15`）→ 改为 `SET NX PX <token>` + Lua CAS Delete。

## 二、P1 核心项摘要

- **Redis 热路径**：多处大 Pipeline 无分块（`concurrency_cache.go` / `rpm_cache.go` / `billing_cache.go`）统一按 256~500 分块；`CleanupStaleProcessSlots` 改批量；`billing_inflight_cache` 维护 `_total` 降 `HVALS` 为 O(1)；RPM / `RateLimiter.Allow` 合并单次 Lua 省 1 RTT。
- **HTTP / OpenAIWS**：`http_upstream.go` 全局锁内 O(N) 淘汰改 O(1) LRU，TLS 指纹路径补 `TLSHandshakeTimeout=15s`；`openai_ws_pool` 后台 Ping 并发度 `10` 改自适应并清理空账号池；Ingress WS 续期合批。
- **异步管线**：生产建议开启 `DATABASE_USER_PLATFORM_QUOTA_FLUSHER_ENABLED=true`；`EmailQueueService` 扩 `workers=8, queue=2048` + 停机排空；`OpsErrorLogger` 写协程上限收口 `4~8` 并纳入 `provideCleanup`；`UsageCleanup` 批间节流、`IdempotencyCleanup` 提速；`ContentModeration` 队列加字节预算并按需启 worker；`billing:inflight` 消除每请求续期协程与 `200000->1050000` 静默覆写；统一 `ConcurrencySlotTTL=15m`；OAuth GET 路由补限流；收口 `StickySessionWaitTimeout` / `FallbackMaxWaiting`。

## 三、严禁触碰的 `sub2api` 商业/协议红线
- `$5 USD` 最低充值硬下限（`INVALID_AMOUNT` + `metadata.{min,max}`）
- 单笔/日限额（`$500`）与大额切卡阈值（`USD>=200` / `CNY>=1400`）fail-closed 强校验，严禁移出事务或改弱一致缓存
- `0.6x`/`1.2x` 分组倍率、`minimum_balance_reserve=0.000001`、计费去重键 `(request_id, api_key_id)` 与锁顺序 `user_subscriptions → users → api_keys → accounts`
- 30 天未消费实付退款（排除赠金与 `app_beta_credit`）、返佣追回、Stripe 确定性退款幂等键
- `allow_direct_on_error=false` 代理 fail-closed、OpenAI 4 层调度优先级、Codex 指纹隔离、403 三连禁用 + Team 联动、`/api/v1/client/*` 3 字段契约。
