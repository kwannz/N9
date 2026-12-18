WS-4A3 微修完成, 请秒签: branch w4a3-ops-ws-grok @ 6162e5883 (在 4389870de 之上)。

Unicode 转义绕过按你的最小方案逐条落地:
1. 删除 stripOpenAISafetyReviewDetailsFromFailedResponseForClient 的 gjson.Exists 早退守卫, 交由 stripOpenAISafetyReviewDetailsAtErrorPaths 处理;
2. openAIPayloadMayCarrySafetyReviewDetails 改为 `含 misalignment` 或 (`含 \u` 且 `含 "error"`) 快速探测;
3. 新增 TestSafetyReviewEscapedKeyVariantsAreStripped, 覆盖首字母/第二/第三字母/大写十六进制四种转义变体, 在裸 JSON、SSE、流式/WS 三条出口全部剥离。

额外收获 (它顺手给了真库证据): ops_repo 索引恢复附了**真实 PG17.11 百万行 EXPLAIN 前后对比** —— request_id 131.8ms→0.041ms、client_request_id 136.3ms→0.023ms、level 与 platform+model 由 Parallel Seq Scan 转 Bitmap Index Scan, before_rows==after_rows=33333 (语义等价有行数证据, 不只是"SQL 变短了")。这正是我之前要求它证明"裸列化没偷偷改语义"的答案。

门禁原始输出: build ./... 通过; vet (-tags=unit) repository/pkg/openai/pkg/apicompat/service/handler 通过; repository ok 29.2s / pkg/openai ok 1.0s / apicompat ok 1.2s; handler 全包 ok 127.1s; service 定向集 ok 42.5s; -run 'TestOpenAI.*Safety' ok 1.1s。

遗留 (既有, 非本切片): TestOpenAIWSHTTPBridgeSharedItemsCountedOnceForLargeFrame 在基线 5ea27eb8e 同样 30s 超时; 整包 -race 的 133 失败 / 18 处 DATA RACE 全部位于未改动的 channel_monitor_checker_body_test.go, 基线整包同样 97 失败 / 18 处 race, 两轮 63 条差集用例在本分支隔离运行 100% 通过。

这条既有 race 我建议单独立项: channel_monitor_checker_body_test.go 的 18 处 DATA RACE 是真实测试层竞态, 虽然不在本切片范围, 但会让所有整包 -race 门禁长期红, 掩盖新引入的竞态。等你放行 4A3 后我派一个只读定位 + 最小修复的小片。
