监督方复核 37c84697f: 已验证 go-cache 归 0 与已改 19 处站点全绿, 但抓出 2 项硬伤, 修净再合入。写权限本次扩至 backend/internal/service/** + backend/internal/pkg/ttlcache/** (与 w3a 零冲突)。

1. [P0-1 防封号红线漏网: 9 文件 19 处经 proxyRepo.GetByID 局部变量调 proxy.URL() 的静默 fail-open (含全部 OAuth 刷新与隐私探针)]:
   你只按字面量 .Proxy.URL() 搜索, 漏掉孪生反模式 "先 proxy, err := proxyRepo.GetByID 再 proxy.URL()"。绑定代理软删/停用/过期/proxyRepo==nil 时 proxyURL="" 直接用宿主机 IP 裸连携带 OAuth 令牌, 单次抖动全池关联封号。逐处修:
   a) openai_oauth_service.go: RefreshAccountToken(:347-353) err==nil&&proxy!=nil 退回裸连; GenerateAuthURL(:67-75)/ExchangeCode(:148-156) 未验 proxy==nil/Status==StatusActive/!IsExpired。
   b) oauth_service.go (Claude): RefreshAccountToken(:312-318)/GenerateAuthURL(:100-105)/ExchangeCode(:156-161)/CookieAuth(:189-194) 共 4 处。
   c) gemini_oauth_service.go: RefreshAccountToken(:749-755)/GenerateAuthURL(:117-122)/ExchangeCode(:460-465) 共 3 处。
   d) antigravity_oauth_service.go: RefreshAccountToken(:290-296)/FillProjectID(:446-452)/GenerateAuthURL(:50-55)/ExchangeCode(:110-115)/ValidateRefreshToken(:219-224) 共 5 处。
   e) gemini_token_provider.go GetAccessToken 自动探测 project_id 分支(:119-127): account.ProxyID!=nil 且解析失败/非 active/过期 → 跳过 fetchProjectID (记日志 return accessToken, nil), 严禁 proxyURL="" 直连 Google。
   f) antigravity_quota_fetcher.go(:273-282) + account_usage_service.go(:1213): GetProxyURL 改为返回 (string, error) (先读 account.Proxy 快照, 缺失再查 f.proxyRepo.GetByID, 统一走 ResolveBoundProxyURL()); account_usage_service.go:1213 遇错走 buildAntigravityDegradedUsage(err), 0 出站拨号。
   g) grok_observed_models.go(:157-162): 复用 s.resolveProxyURL(ctx, account) (grok_quota_service.go:529 已有), 遇错返回 newUpstreamModelSyncUpstreamError("Bound proxy unavailable", err)。
   h) token_refresh_service.go(:1470-1475 ensureOpenAIPrivacy, :1515-1520 ensureAntigravityPrivacy) + admin_account.go(:1871-1876/:1905-1910/:1948-1953/:1981-1986 四个 Ensure/Force*Privacy): 绑定代理不可用时立即提前返回, 绝不发直连请求。
   i) claude_reset_credits.go(:118-124) & grok_oauth_service.go(:435-453): 补验 Status==StatusActive && !IsExpired (claude_reset_credits 另防 s.proxies==nil)。
   收敛建议 (按监督方): service 包抽 ~15 行共享 helper: resolveBoundProxyFromRepo(ctx, proxyRepo, account) 与 resolveExplicitProxyIDURL(ctx, proxyRepo, proxyID), 内部委托 (&Account{ProxyID: id, Proxy: p}).ResolveBoundProxyURL(); 已有 OAuth/Privacy 单测中手写未填 Status 的合法 Proxy 夹具补 Status: StatusActive。

2. [P1-1 双表包装竞态+OOM: 删除 gateway_models_cache.go, ttlcache 原生提供 Keys()/DeleteFunc]:
   gateway_models_cache.go 在 *ttlcache.Cache 外维护 mu+keys map: Set/Del 在锁外 → 交错 Delete(k)→Set(k)→delete(keys,k) 后 k 存活于 cache 却从 keys 永久丢失 (按维度失效永远扫不到 → 脏路由); 且每次入站请求的任意 model 字符串都写 keys, 稳态不调 Items() 时 keys 无限膨胀 OOM。
   修复 (监督方奥卡姆方案): 在 backend/internal/pkg/ttlcache/ttlcache.go 为 *Cache 增加 ~20 行原生 Keys() []string 或 DeleteFunc(match func(key string) bool) (逐分片加锁扫描存活键并顺带惰性摘除过期条目); 物理删除 backend/internal/service/gateway_models_cache.go (-63 行); GatewayService.modelsListCache 直接用 *ttlcache.Cache。零影子表、零锁外双写、零随机 model 键泄漏。

返工验收门禁 (监督方要求):
- git diff 严格限定 backend/internal/service/** 与 backend/internal/pkg/ttlcache/**;
- 回归单测: ① OAuth RefreshAccountToken + Privacy 探针 + AntigravityQuotaFetcher + GrokObservedModels 在软删/disabled 绑定代理下 0 出站拨号; ② ttlcache 新增遍历/条件删除在 fakeClock 过期与 -race 并发读写删除下 100% 确定性通过;
- make test-unit 全绿; go test -tags=integration -run "^$" ./... 编译绿; go test -count=1 -race ./internal/pkg/ttlcache/... ./internal/service -run "TestProxyFailClosed|TestSweep|TestUpstreamModelsProxy|TestCNProviderResolve|TestInvalidateAvailableModelsCache|TestResolveCompositeModelOwnership" 全绿。

完成后 worker_done 附新 commit SHA + 全部证据。
