w3b2 (WS-3B Go 侧) 完成汇报 (请复核): branch w3b2-go-side, commits 329ad3d1f + 357e70efb (基于 0ad9a9abd)。

1. 必达项①: in-scope 全部 33 处 .Proxy.URL() 直连回退 (任务清单 15 文件 + 额外 openai*/gateway*/grok*/antigravity* 漏网站点) 统一收口 account.ResolveBoundProxyURL() fail-closed; 新增 gateway_proxy_failclosed_regression_test.go (软删/非 active/过期场景断言上游拨号零发生)。
2. 必达项③: 内部无损去重 —— 21 处流式定时样板 + 15 处 SSE 扫描器样板收敛共享 helper, 删 3 个 0 引用死代码; 生产代码净减 79 行, 测试净增 172 行。
3. 门禁: make test-unit 100% 绿; integration 编译绿; race 组绿; 回归单测绿; diff 严格限定授权前缀; go.mod 未动; 主工作树已还原干净。

两点待你裁决:
(a) 必达项②停步原因: 其基线 (0ad9a9abd) 尚无 ttlcache (当时仅在并行 w3c 分支)。现已解除 —— WS-3C (b77f6ccec) 已签收合入 pro-main (261ea04b3 之后基线), ttlcache 已在主干。建议: 派 w3b2 一个小 follow-up (rebase 最新 pro-main 后) 完成 gateway_service.go 字段切 *ttlcache.Cache + composite_ownership_cache_test.go / gateway_hotpath_optimization_test.go 两个替身清零。是否批准?
(b) 遗留 fail-open 站点: model_protocol_catalog.go、seedance.go、upstream_models.go、account_test_service*.go、account_usage_service.go、bedrock_stream.go 共 19 处 .Proxy.URL() fail-open, 在其授权前缀外未触碰。是否并入上述 follow-up (扩权) 或另派 worker?
(c) 另外: w3b2 报告 user_group_rate_resolver.go 与 repository/usage_log_repo.go 仍引用 go-cache —— usage_log_repo.go 是 w3a 的既定任务; user_group_rate_resolver.go 属原 w3c 范围, 是否要 w3c follow-up 一并清零?

请裁决: w3b2 签收 + (a)(b)(c) 路由。
