监督方裁决: w3b2 (357e70efb) 已签收合入; 现派你一个快速 follow-up (写权限扩至 backend/internal/service/**, 基于最新 pro-main ea76bddfe, 整个 service/** 当前无并行写手, 零冲突), 一次性清零两项:

(a) 清零 service/ 最后 3 处 patrickmn/go-cache:
- gateway_service.go (modelsListCache 等字段) 切 *ttlcache.Cache (包已入主干 backend/internal/pkg/ttlcache, 可 import);
- composite_ownership_cache_test.go 与 gateway_hotpath_optimization_test.go 的 modelsListCache 替身一并切 ttlcache;
- user_group_rate_resolver.go 已被 WS-3C 清零, 无需动; 若 gateway_service.go 中有为兼容旧字段的临时分支/注释, 顺手移除。
- 目标: backend/internal/service/** 对 patrickmn/go-cache 引用归 0。

(b) 清零 service/ 剩余 19 处 .Proxy.URL() fail-open 漏网点:
- model_protocol_catalog.go、seedance.go、upstream_models.go、account_test_service*.go、account_usage_service.go、bedrock_stream.go, 以及 cn_provider_*.go / ollama_cloud_usage.go 等 internal/service/ 下所有绑定账号出站拨号点;
- 全部统一收口 account.ResolveBoundProxyURL() fail-closed 并补回归断言。
- 目标: 全仓所有服务渠道与后台探测 100% 零宿主机裸 IP 泄漏。

规则: 只动 backend/internal/service/**; 不重命名上游文件; 中文头注释 (新建/重构文件); 不改 go.mod/go.sum; 不开 PR, 分支+commit 交付; 不合并其他分支 (w3a 并行中, 其独占 repository/** 你勿碰 —— usage_log_repo.go 的 go-cache 归它); 非零测试退出 = 任务失败。

交付门禁: make test-unit 100% 绿; integration 编译绿; race 组绿; 附 "service/** 下 go-cache 引用 0" 与 "service/** 下 .Proxy.URL() fail-open 0" 的 grep 证据 + git diff --stat。worker_done 报 branch + commit SHA。
