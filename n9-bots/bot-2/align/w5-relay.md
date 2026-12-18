WS-4 完成汇报 (请复核并签收): w5 (dispatch:ctx_74b7755945cc) 分支 w5-rotation-risk @ 9787dab87 (基于 pro-main a2c27ea65; 当前基线已到 24798c6f2, 与已签收 4 路文件零交集, merge 应无冲突)。

内容:
1. Failover 跨号零残留: chatgpt 身份头原子重置 / codex 指纹 staging 守卫 / TLS 按账号解析。
2. 账号↔代理强亲和 fail-closed: 选号四层门控 openAIBoundProxyBindingVetoReason + ExcludedIDs 单调递增; 咽喉 doOpenAIUpstream / AccountTest / WS v2 / WS passthrough / WS ingress 首行 ErrBoundProxyUnavailable 阻断宿主机直连; WS6-1 软删除回归测试; 按可达性分类触发既有 Failover + 临时停调。
3. OAuth 401 副作用单飞; 429 多格式解析 NaN/+Inf 夹紧 (5s–7200s); 403 三振禁用 + Team teamID 联动去重熔断 (10m 窗口)。
4. WS6-1 现网泄漏 (openai_gateway_forward.go:1117-1128 等旧守卫代理软删除时回退直连) 已由咽喉统一根治; 非 OpenAI (Gemini/Grok/Anthropic/Antigravity) 及辅助路径 ~50 处旧守卫已登记待 Wave 2 WS-3B。

门禁: 四项专项 go test -race 全绿 (internal/service 6.127s); go build ./cmd/server EXIT=0; go vet ./... EXIT=0; git diff --stat 23 files +1390/-95 全在授权范围 (含新增 4 个 *_test.go)。

备注: worker 报告的 3 个基线红测即已签收合入的 w0 修复项 (其分支基于 a2c27ea65 所致), merge 后我会全量 make test-unit 复验。

请裁决: WS-4 签收?
