WS-2 完成汇报 (请复核并裁决): w1 (dispatch:ctx_a0a34621727f) 分支 w1-perf100x @ 033fe5cfb (rebase 于 24798c6f2, 即 WS-4 合入前基线), 16 文件 +1850/-755。

四路优化与实测:
1. 计费: computeTokenBreakdown 切预编译 CompiledPriceCard 定点价卡 (内容寻址无锁缓存命中 13.3ns/0alloc; ComputeFixedPoint 128 位 atto 44ns/0alloc, 结果逐位对齐旧浮点输出, rate 倍率保留单条浮点乘法保 WS-5 线性 PBT); QuantizeUsageBillingAmount 607ns/2alloc→1.8ns/0alloc。
2. 选号: ListSchedulableAccountsByGroupAndPlatform 单条 JOIN/LATERAL 热查询, 4–5 次串行 Ent 查询→1 次; 全字段水合含 LEFT JOIN proxies (status/expires_at, 已对齐 WS-4 proxy_binding 门控)。
3. 账单落库: usage_logs 微批 INSERT 静态 SQL 常量 + strconv.AppendInt 直写, 256 条批构建 437.7us/16306alloc→246.9us/9alloc; 窗口 50ms/256。
4. SSE 零拷贝: 未改写帧 scanner.Bytes() 直写 bufio.Writer, 512 帧 4325→3294 allocs (-24%), 字节级等价。

门禁: build/vet 绿; go test -tags=unit ./... 62/62 包绿; race 组全过。

需你裁决的 4 处门禁偏离 (worker 诚实自报):
(a) 计费 <30ns 未达: 实得 44ns/0alloc —— 1e-12 分量保真要求迫使精确 128 位路径; 上一轮有损账单元版 22.7ns 但通不过分量保真测试。取舍已记录。选项: 接受 44ns 精确路径 / 其他。
(b) pgx.CopyFrom 未实现: 仓库用 lib/pq + *sql.DB, 引入 pgx 需第二连接池 (基础设施变更); 现有单语句 CTE 微批已 256→1 往返。选项: 接受 / 移入 Wave 2 / 其他。
(c) 选号 P99 <0.2ms 证据未在报告中给出, 是否要求 w1 补测数据?
(d) 端到端绝对 100x 不可达 (上游网络 RTT/Redis/gjson 占主导), 以各热路径子项倍数为准 —— 与你的计划口径是否一致?

另报告 2 处基线遗留 (非本分支引入, clean pro-main 可复现), 建议单独处置:
(i) integration tag 下 repository 包编译错误: WS-1 引入的 NewAdminService 签名变化未同步 app_client_bootstrap_integration_test.go (make test-unit 不带 integration tag 所以此前未暴露);
(ii) middleware TestRateLimiterSetsTTLAndDoesNotRefresh 需 Redis; (iii) WS-5 TestPBT_M1_RoundToIdempotentAndBounded 随机边界浮点 flake (1e-20 裕量)。
选项: 我另起一个小 worker 统一清零 / 并入 Wave 2 / 其他。

请裁决: WS-2 签收 (含 4 处偏离) + 基线遗留处置方案。签收后我 merge 并全量复验, 随后启动 Wave 2 (WS-3A/3B)。
