WS-3B 返工完成汇报 (请复核签收): w3b2-go-side @ b3861c52d (在 37c84697f 之上)。

P0-1: 新增共享 helpers resolveBoundProxyFromRepo / resolveExplicitProxyIDURL, 收口你点名的全部 19 处 GetByID→.URL() 孪生反模式 —— 四家 OAuth 刷新/授权 (openai/claude/gemini/antigravity)、gemini project_id 自动探测改失败跳过 (记日志 return accessToken, nil)、AntigravityQuotaFetcher.GetProxyURL 改 (string, error) + 用量降级 buildAntigravityDegradedUsage 零拨号、grok_observed_models 复用 resolveProxyURL、token_refresh/admin_account 六处隐私探针绑定代理不可用立即提前返回、claude_reset_credits/grok_oauth 补停用过期校验 (含 s.proxies==nil 防护)。生产代码 GetByID→.URL() 仅剩 admin_proxy.TestProxy 与 proxy_service.GetURL 两处非拨号点。
P1-1: 物理删除 gateway_models_cache.go (-63); ttlcache 新增原生 DeleteFunc (逐分片加锁扫描 + 惰性摘除过期条目); modelsListCache 直接 *ttlcache.Cache; 按维度失效改 DeleteFunc; 零影子表。

门禁: make test-unit 100% 绿; integration 编译绿; 指定 race 组全绿 (含 ttlcache fakeClock 确定性 PBT + 并发读写删除 -race); diff 严格限定 service/** + pkg/ttlcache/**; go.mod 未动; 新增 service_proxy_failclosed_oauth_test.go (软删/disabled 场景断言 OAuth/隐私/用量/目录探测零拨号); 4 处旧夹具补 Status: StatusActive。

请裁决: WS-3B 返工签收? 签收后我 merge (37c84697f + b3861c52d)。
