WS-5-MIN 精简规格 (监督方已砍掉全部 P2 与非阻断 P1, 仅保留让项目零崩溃/零安全漏洞的最短路径)。基于最新 pro-main (d0d41c960, 已含 4A3)。

独占文件范围:
- backend/internal/service/{content_moderation.go, content_moderation_keyword_matcher.go, content_moderation_keyword_matcher_test.go, aho_corasick_shield.go} (恢复 CSR 匹配器 / 删除 shield 或保留无冲突用途)
- backend/internal/service/{openai_gateway_forward.go, openai_plugin_transport.go, gateway_forward.go, gateway_upstream_request.go, gateway_anthropic_passthrough.go, gateway_count_tokens.go, gateway_forward_as_chat_completions.go, gateway_forward_as_responses.go, gateway_systemone.go, gateway_websearch_emulation.go, antigravity_gateway_gemini.go, antigravity_gateway_compat.go, gemini_messages_compat_service.go, openai_images.go, openai_embeddings.go, openai_alpha_search.go, openai_gateway_cc_pipeline.go, openai_gateway_grok*.go} (29 处代理短路修复)
- backend/internal/service/{openai_gateway_grok_sse_filter.go, openai_gateway_grok_tool_protocol.go} (2 处 SSE panic)
- backend/internal/pkg/logger/decision_trace.go (ambientCount 泄漏)
- backend/internal/config/config.go + config 相关测试 (池默认 + Validate 上界)
- backend/internal/service/billing_service.go (fallbackWarnSeen 有界 cap=2048)
- backend/internal/service/concurrency_service.go (refreshActiveSlotsOnce 分块 Pipeline)
- deploy/docker-compose*.yml (Redis --maxmemory/volatile-lru/--save "")
严禁触碰: cmd/server/**, backend/internal/handler/** , repository/**, payment_*

必做 (5 组):
1. [P0 安全] 恢复 content_moderation_keyword_matcher.go (从 a2c27ea65 恢复 CSR 匹配器 + 测试), 解除 content_moderation.go:564,1906,1928,1955 对 AhoCorasickShield 的替换。原替换引入三类缺陷: Unicode 大写漏拦、TrimSpace 破坏 " ban " 边界误杀、命中优先级漂移。修复后必须证明这三类行为与 a2c27ea65 一致 (补针对性测试)。
2. [P0 可用性] 29 处 ResolveBoundProxyURL() 早退短路导致 Failover 失效:
   - OpenAI/Grok 15 处 (openai_gateway_forward.go:1119-1122 等): 解析失败先 headerGuard.close() (若有) 再走 s.handleOpenAIUpstreamTransportError(...) 或统一交咽喉 doOpenAIUpstream, 恢复"坏代理号临时停调 + 切健康号";
   - Antigravity/Gemini/Claude/其余 14 处 (antigravity_gateway_gemini.go:123, gemini_messages_compat_service.go:571,1144, gateway_forward.go:384 等): 遇 ErrBoundProxyUnavailable 返回 &UpstreamFailoverError{StatusCode: 502}, 并补 gemini_v1beta 回归单测证明坏代理绝不吐 HTTP 200 空体。
3. [P0 防崩] 2 处异步 SSE reader 补 runGuardedSSEReader: openai_gateway_grok_sse_filter.go:57 filterGrokResponsesBillingPings、openai_gateway_grok_tool_protocol.go:130 transformResponsesClientToolStream。
4. [P1 热路径] logger/decision_trace.go:270-296 BindRequestTrace 保存还原 prev, 仅根层增减 ambientCount (修嵌套调用永久泄漏导致全进程热路径跑 runtime.Stack); 正常锚点降 Debug。
5. [防炸开关 6 项] config.go PG 默认 64/32 + DSN 注入 connect_timeout=5s/statement_timeout=15000ms/lock_timeout=5000ms/idle_in_transaction_session_timeout=30000ms; Redis 默认 256/32 + PoolTimeout=2s + ConnMaxIdleTime=5m; Validate() 补全量时长/字节/并发字段显式上界防 int64/int32 溢出 (附 PBT); Scheduling.DbFallbackMaxQPS=50/DbFallbackTimeoutSeconds=3; deploy compose Redis --maxmemory + --maxmemory-policy volatile-lru + --save ""; billing_service.fallbackWarnSeen 改有界 cap=2048 (堵客户端 model DoS OOM); ConcurrencyService.refreshActiveSlotsOnce 大批量改 256~500 分块 Pipeline。
   注: OpenAI 上游超时默认保留对长思考模型的宽裕 (response_header_timeout 默认 180~300s, 可配 [10s,600s]), 不许误杀长 reasoning。

商业红线 (一条都不许动): $5 最低充值 / $500 日限 / Standard 0.6x / Fast 1.2x / USD>=200 / CNY>=1400 / allow_direct_on_error=false / 1:1 到账 / fail-closed 计费准入 / activity 不过期 / run_id 代际。

Owner 硬门禁 (可复制粘贴执行, 别只写原则):
1. docker run -d --rm --name pg18-w5min -e POSTGRES_PASSWORD=postgres -p 55435:5432 postgres:18-alpine
2. docker run -d --rm --name redis8-w5min -p 56381:6379 redis:8-alpine
3. 指向该容器重放 backend/migrations/ 全量迁移
4. go test -count=1 -tags=integration ./internal/repository/... ./internal/service/... (涉及你改动的路径)
5. 关键断言必须在真库上验证: 软删行不可见、JSONB 往返、$500 日限额并发不突破、退款屏障、坏代理请求真实 502 且切号成功
6. docker stop pg18-w5min redis8-w5min
附真实命令与原始输出。纯 mock 不构成放行依据。

规则: 仓库无 GitHub remote, 不开 PR, 本地分支+commit 交付; 不合并其他 worker 分支; 提交前自查 diff 严格限于独占范围; 中文头注释 3-6 行; 非零测试退出 = 任务失败。
交付门禁: make test-unit 全绿 (除已知主干红灯 payment_receipt_email_wiring_test.go, 另有 worker 修); go vet ./...; 真 PG18+Redis8 integration 全绿; git diff --stat 核验边界。worker_done 报 branch + commit SHA + 逐项 → 测试名映射 + 真 PG 输出。
