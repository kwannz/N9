监督方复核 WS-4 (9787dab87): 架构与咽喉设计清晰, 但抓出 1 个 P0 + 2 个 P1, 修完再签收。请按以下修复, 完成后重新 worker_done (附新 commit SHA + 门禁原始输出)。

1. [P0 Linux amd64 溢出反夹成 1s] backend/internal/service/ratelimit_service.go (共 4 处):
   (a) parseRetryAfterResetTime: time.Duration(seconds * float64(time.Second)) —— 上游返回大有限数 (如 Retry-After: 1e18) 时, Mac arm64 浮点转 int64 饱和到 MaxInt64 (本机假绿夹 7200s), 但生产 Linux amd64 (DMIT/CI) 的 CVTTSD2SI 溢出回卷为 math.MinInt64 (负数), 命中 d < 1s 分支把超大冷却反夹成 1 秒。
   (b) parseOpenAIRateLimitResetTime (float64 resets_in_seconds): 同样的 amd64 负数回卷漏洞, 且未拦截 <= 0 (注释写夹 [5s,7200s] 实际 minD=1s)。
   (c) parseOpenAIRateLimitResetTime (string resets_in_seconds): time.Duration(sec) * time.Second —— sec=10_000_000_000 (合法 int64) 时 arm64/amd64 双架构 int64 乘法溢出变负数, 被反夹 1s; sec<=0 未拦截。
   (d) parseOpenAIRateLimitResetTime (float64 resets_at): 仅防 NaN/Inf, 未拦截超出合理 Unix 秒范围的有限大浮点 (如 1e20 在 amd64 上 int64() 溢出 MinInt64)。
   修复: 在乘以 time.Second 之前先在秒级比较截断 —— seconds <= 0 拒绝或走最小冷却; seconds >= float64(maxRateLimit429CooldownSeconds) 直接返回 7200*time.Second, 绝不做大数乘 1e9; sec 先比较 sec<=0 / sec>=maxRateLimit429CooldownSeconds 再转 time.Duration; resetsAt 校验 (0, 253402300799]。
   并在 ratelimit_429_parse_clamp_test.go 补 1 个 Rapid 属性测试: 任意输入 "1e10"/"1e18"/"1e308"/math.MaxInt64/负数/NaN/±Inf, 断言大数必夹到 7200s, 绝不回卷为 1s/5s。

2. [P1 403 Team 联动误杀 APIKey 账号] 同文件 fanOutOpenAI403TeamLinked:
   对照 402 deactivated_workspace 联动熔断与 ratelimit_service_openai_team_linked_test.go (#4 apikey / TestTeamLinkedError_APIKeyTriggerDoesNotFanout), 该函数未校验 !trigger.IsOpenAIOAuthLike(), 遍历 accounts 时也只过滤 IsShadow() 没过滤 !acc.IsOpenAIOAuthLike(), 会把携带相同 chatgpt_account_id 的 APIKey 账号一并永久 SetError 禁用。
   修复: trigger 入口与 targets 循环补齐 !IsOpenAIOAuthLike() (或 Type != AccountTypeOAuth, 与 402 Team fan-out 口径严格一致); 在 ratelimit_service_openai_team_linked_test.go 用现有 newTeamLinkedFixture() 验证 403 三振联动时 #4 (apikey) 与 #7 (already error) 不被误标。

3. [P1 咽喉未拦停用/过期代理] backend/internal/service/openai_plugin_transport.go:253-261:
   选号层 openAIBoundProxyBindingVetoReason 拦了 !Proxy.IsActive() 与 Proxy.IsExpired(now), 但 ResolveBoundProxyURL() 只查 a.Proxy == nil || URL == ""。绕过选号器的账号测试路径 (doOpenAIAccountTestUpstream) 或选号后代理刚好过期/停用的在途重试, 仍会走停用/过期代理拨号。
   修复: ResolveBoundProxyURL() 同步校验 !a.Proxy.IsActive() || a.Proxy.IsExpired(time.Now()) → 返回 ErrBoundProxyUnavailable, 选号层与咽喉层 100% 语义同源; 同步检查现有测试桩的 &Proxy{...} 是否都已带 Status: StatusActive, 保证全量单测兼容。

门禁重验: 四项专项 go test -race 全绿 + 新 Rapid 属性测试 + go build/vet; 文件范围不变。
