你是 Orca 中被派出的 worker (pi agent)。目标仓库: /Volumes/ROG ESD-S1C Media/pro-sub2api, 基线分支 pro-main (0ad9a9abd, 已含 WS-3B-Part1)。NOEXP 商用定制版 sub2api (Go backend)。

任务: Wave 2 WS-3B 续做 w3b2 —— Go 侧收口与内部无损去重 (监督方裁定: 解除机械 -60k 死线, 改为 "100% 商业功能与上游核心文件拓扑不动前提下的精准去重 + 必达漏网项收口", 无损净减多少如实交付多少)。

唯一写权限 (不得越界): backend/internal/service/{openai,gateway,antigravity,gemini,grok,claude,content_moderation}*.go、backend/internal/securityaudit/**。

必达项:
1. 全渠道代理 fail-closed 真收口: 全局检索 .Proxy.URL() 发现以下文件仍写 if account.ProxyID != nil && account.Proxy != nil { proxyURL = account.Proxy.URL() } (绑定代理软删/失效时静默退回宿主机直连): gateway_forward.go:384、gateway_upstream_request.go:1032 buildCustomRelayURL、gateway_anthropic_passthrough.go、gateway_count_tokens.go、gateway_forward_as_chat_completions.go、gateway_forward_as_responses.go、gateway_systemone.go、gateway_websearch_emulation.go、antigravity_gateway_compat.go、openai_images.go、openai_embeddings.go、openai_alpha_search.go、openai_gateway_cc_pipeline.go、openai_gateway_grok*.go —— 全部统一收口到 account.ResolveBoundProxyURL() fail-closed, 并补回归单测 (软删/失效代理场景断言绝不直连)。
2. gateway_service.go 最后 1 处生产 patrickmn/go-cache 引用清零: 将 modelsListCache / userGroupRateCache 字段类型切到 *ttlcache.Cache (import backend/internal/pkg/ttlcache; 若基线尚无该包则先停此步并报告); 同时把 composite_ownership_cache_test.go 与 gateway_hotpath_optimization_test.go 的 modelsListCache 替身一并切 ttlcache (这是 w3c 遗留、监督方划归你的清零项)。
3. 内部无损去重 (保持既有文件名与对外签名不变, 严禁重命名/拆毁上游核心网关文件): 抽离 openai_*.go / gateway_*.go / content_moderation*.go + securityaudit/ 中完全重复的出站请求头组装、错误响应编码、流式辅助与重复扫描样板; 删除 0 引用死私有函数。

刚性红线: 100% 保存 sub2api 商业逻辑 (39 表、$5 充值/退款/拒付/返利、0.6x/1.2x、渠道与通道定价、混合计费不丢账单); 四层选号与风控语义不变; 保护上游 Wei-Shaw/sub2api 文件拓扑 (低冲突合流); 开发期间不改 go.mod/go.sum。

规则: 新增/重构源文件顶部附 3–6 行简体中文头注释 (职责/边界与依赖/核心不变量); 仓库无 GitHub remote, 不开 PR, 本地分支 + commit 交付; 不合并其他 worker 分支 (w3d/w3a 并行中); 提交前 git status 自查 diff 严格限于授权文件; 非零测试退出 = 任务失败。

交付门禁: make test-unit 100% 绿; integration 编译绿; 相关 race 组绿; 代理 fail-closed 回归单测绿; git diff --stat 核验边界 + 净减行数如实统计。worker_done 时报告 branch + commit SHA + 证据。

Placement: this machine (local), the project pro-sub2api lives here on this Mac.
