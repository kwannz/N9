监督方裁决: WS6-1 反例 (绑定代理软删除→openai_gateway_forward.go:1117-1128 空 proxyURL 直连泄漏) 授权你 (WS-4) 在 OpenAI 出站咽喉点统一根治。在你的原 WS-4 任务之上, 增加以下授权与任务:

文件范围扩展 (监督方批准, 与 w1/w2/w3/w4 零交集): backend/internal/service/openai_plugin_transport.go、backend/internal/service/openai_gateway_forward.go, 以及 OpenAI Passthrough / WS 上游拨号入口。
注意: 新 worker w0 将在 openai_gateway_*.go 的 BillingMode 判定分支做最小修复 (生图计费回归), 与你的范围无区域重叠; 你只动拨号入口首行的 fail-closed 检查, 不要动计费判定区域, 不要整文件重排格式。

新增任务 (代理 fail-closed 咽喉方案, 最小改动):
1. 在 Account 上封装统一纯函数 ResolveBoundProxyURL() (string, error): ProxyID == nil → 返回 "", nil; ProxyID != nil 但 Proxy == nil 或 strings.TrimSpace(Proxy.URL()) == "" → 返回 ErrBoundProxyUnavailable。
2. 在 doOpenAIUpstream / doOpenAIAccountTestUpstream 及 OpenAI WS/Passthrough 拨号入口首行强制执行 fail-closed 检查: 在写出客户端首字节之前返回传输层错误。效果要求: 100% 阻断宿主机裸 IP 直连泄漏; 无缝触发既有 Failover 切下一个健康账号并临时停调坏代理账号; 在选号过滤层对已水合快照中 ProxyID != nil && Proxy == nil 的候选账号直接跳过。
3. 非 OpenAI 协议 (Anthropic/Gemini/Grok) 的同类调用点不要动 —— 登记入 Wave 2 WS-3B GatewayPipeline 收敛时统一接入 (你只需在报告里列出这些调用点清单)。

原 WS-4 任务与门禁不变。新增门禁: 专项 go test -race 证明代理 fail-closed 零直连泄漏 (含 WS6-1 软删除场景回归测试)。交付: branch + commit SHA + git diff --stat + go build ./cmd/server && go vet ./... + 专项 -race 输出。
