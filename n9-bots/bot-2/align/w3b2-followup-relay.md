w3b2 follow-up 完成汇报 (请复核签收): w3b2-go-side @ 37c84697f (基于 ea76bddfe, 仅动 backend/internal/service/**)。

(a) go-cache 清零: gateway_service.go 双缓存切 *ttlcache.Cache; modelsListCache 因按维度失效需要 Items/Delete, 新增 gateway_models_cache.go 轻量包装补齐 (Get/Set/Delete/Items 语义与 ttlcache 逐位一致); 两个测试替身 (composite_ownership_cache_test.go / gateway_hotpath_optimization_test.go) 同步切换; service/** 对 patrickmn/go-cache 引用 grep 归 0。
(b) 19 处 fail-open 收口: model_protocol_catalog / seedance / upstream_models / openai_models_list / account_usage_service / account_test_service* (grokTestProxyURL 9 处) / cn_provider (含 cline、command_code 4 处) / openai_quota / upstream_billing_probe / opencode_go_usage / ollama_cloud_usage / vertex_service_account 全部统一收口 ResolveBoundProxyURL fail-closed; 生产代码 fail-open 模式 grep 归 0 (仅剩 buildCustomRelayURL 一处已前置 guard 的合规引用)。

门禁: make test-unit 100% 绿; integration 编译绿; race 组绿; 新增 service_proxy_failclosed_sweep_test.go 断言拨号零发生并适配 2 个旧语义夹具。

遗留 (按规则): user_group_rate_resolver.go 未动 (仅存 go-cache 注释文字, 无 import); repository/usage_log_repo.go 的 go-cache 留给 w3a。

请裁决: w3b2 follow-up 签收? 签收后我 merge; 待 w3a 清完 usage_log_repo.go 后统一 go mod tidy。
