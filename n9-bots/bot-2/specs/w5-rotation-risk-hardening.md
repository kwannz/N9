你是 Orca 中被派出的 worker (pi agent)。目标仓库: /Volumes/ROG ESD-S1C Media/pro-sub2api, 基线分支 pro-main, HEAD=a2c27ea65。这是 NOEXP 商用定制版 sub2api (Go backend + 前端)。

你执行总规划的 Wave 1 WS-4: API 轮换调度与预防风控专项加固。

独占文件范围 (不得越界): backend/internal/service/openai_account_scheduler*.go、openai_codex_fingerprint*.go、openai_chatgpt_headers*.go、account_header_override*.go、tls_fingerprint_profile*.go、ratelimit_*.go。

三大刚性红线 (任何改动不得破坏, 均需有测试验证):
1. 商业逻辑零退化: $5 最低充值/$5–$200 单笔/$500 日限、Standard 0.6x / Fast 1.2x 双分组、channel_model_pricing 通道级覆盖定价、长上下文阈值倍率、ServiceTier Priority 倍率、混合计费不丢账单。
2. 四层选号优先级严格保持: previous_response_id → guardian_parent → session_hash (Sticky, 尊重 DisableStickyEscape / PreserveStickyBinding) → load_balance (Top-K + QuotaHeadroom + 上游成本 + O(N) 最小堆); 保持 Spark 影子账号凭据映射 (resolveCredentialAccount)、force_openai_fast 透传、WS 15s 槽位等待防 1013、单请求 ExcludedIDs 单调递增不重选已失败账号与 ReportSwitch() 统计一致。
3. 风控红线: 账号↔代理 IP 强亲和 fail-closed (绑定 proxy_id 不可用/过期 → 临时隔离或切显式备用代理, 严禁退回宿主机直连); OAuth 401 刷新单飞互斥; 429 冷却 (5s–7200s + NaN/+Inf 夹紧); 连续 403 (180m 窗口 3 次自动禁用 + 10m 冷却 + OpenAI teamID 联动去重熔断); 冷却期内被调度概率严格为 0; SettingKeyCyberPolicyUserAllowlist DB 故障时保留上一有效快照, 白名单用户仅审计不误封。

任务:
1. 审计并加固 HTTP / SSE / Passthrough / WS 全部 Failover 切号分支: 强制原子重置 codex_fingerprint_ids、chatgpt-account-id、x-openai-fedramp、自定义覆盖头与 TLS 指纹, 跨号重试零残留。
2. 加固订阅/OAuth 账号代理绑定策略: 绑定代理不可用/过期 → fail-closed 临时不可调度或切显式备用代理, 禁止降级为宿主机直连。
3. OAuth 401 Token 刷新单飞互斥 (防并发刷新打爆单次 refresh_token); 429 多格式重置时间解析夹紧; 连续 403 OpenAI Team (teamID) 联动去重熔断。

规则:
- 所有新增/重构源码文件顶部附 3–6 行中文头注释 (职责 / 边界与依赖 / 核心不变量)。
- 在自己的分支上开发 (基于 pro-main), 自己开 PR; PR 归你管: 盯 checks 和 reviews, 修到全绿再报告。
- 不合并/不 cherry-pick 其他 worker 的分支 (并行 swarm 中还有其他 worker); 集成由协调者负责。
- 不动 .gitignore、brain/reports/、密钥等无关文件; 非零测试退出 = 任务失败。

交付门禁 (worker_done 时附原始输出): 四层轮换亲和、跨号指纹零泄漏、代理 fail-closed、Team 联动熔断专项 go test -race 全绿; 附 git diff --stat (核验文件边界)、go build ./cmd/server && go vet ./... 输出。

Placement: this machine (local), the project pro-sub2api lives here on this Mac.
