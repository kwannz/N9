# WS-5-MIN 最后收口：8 处网关转发入口单行补齐（w5min-p0-hardening @ 632bca0f4）

监督方复验：阻断项 1/3/4 PASS 勿回退；阻断项 2 仍有 8 处 `ResolveBoundProxyURL` 错误分支漏走
收口器。你在既有隔离工作树 `/Users/leon/orca/workspaces/pro-sub2api/w5min-p0-hardening`
（分支 `w5min-p0-hardening`，HEAD `632bca0f4`）内做最后 8 处单行补齐。

## 首行铁律
只允许在本隔离工作树内读写并留在当前分支；严禁 cd 主工作树、严禁 checkout/rebase/merge/push、
严禁隔离 GOCACHE（共用默认）。

## 必改 8 处（逐行精确替换，禁止顺带重构其他行）
1. `backend/internal/service/openai_gateway_messages.go:436`：`return nil, err` → `return nil, s.openAIBoundProxyFailure(ctx, c, account, err)`
2. `backend/internal/service/openai_gateway_chat_completions_anthropic_native.go:116`：`return nil, err` → `return nil, s.openAIBoundProxyFailure(ctx, c, account, err)`
3. `backend/internal/service/openai_gateway_messages_anthropic_native.go:101`：`return nil, err` → `return nil, s.openAIBoundProxyFailure(ctx, c, account, err)`
4. `backend/internal/service/openai_gateway_responses_anthropic_native.go:115`：`return nil, err` → `return nil, s.openAIBoundProxyFailure(ctx, c, account, err)`
5. `backend/internal/service/openai_ws_http_bridge.go:601`：`return nil, err` → `return nil, s.openAIBoundProxyFailure(ctx, c, account, err)`
6. `backend/internal/service/openai_ws_v2_passthrough_adapter.go:885`：`return proxyErr` → `return s.openAIBoundProxyFailure(ctx, c, account, proxyErr)`
7. `backend/internal/service/antigravity_gateway_compat.go:303`：`return nil, newBoundProxyUnavailableFailover(nil)` → `return nil, s.antigravityBoundProxyFailure(ctx, c, account, err)`
8. `backend/internal/service/antigravity_gateway_gemini.go:127`：`return nil, newBoundProxyUnavailableFailover(nil)` → `return nil, s.antigravityBoundProxyFailure(ctx, c, account, err)`

（若行号因既有改动有 ±偏移，按「错误分支漏走收口器」语义定位；若某处上下文变量名与
spec 不符，以该文件实际调用签名为准，但语义必须等价——错误分支必须走对应
BoundProxyFailure 收口器，实现 10m 临时停调 + Ops 归因 + failover + 保留
ErrBoundProxyUnavailable 身份链。）

## 测试同步
- 将上述 8 个文件加入 `backend/internal/service/proxy_bound_failover_ws5_test.go` 的
  `TestResolveBoundProxyURLSitesRouteThroughFailClosed` 列表，并把阈值从 `>= 20` 提升到 `>= 28`。

## 门禁（全绿才可提交）
- `go vet ./...`
- `go test -count=1 -race -run 'TestBoundProxy|TestResolveBoundProxy|TestProxyFailClosed|TestAntigravity|TestOpenAIWS' ./internal/service/...`

## 提交与回报
- 全绿后 `git add -A && git commit` 落盘一个新 commit（message 形如
  `fix(pro): WS-5-MIN 补齐 8 处网关入口 BoundProxyFailure 收口 + 站点阈值 28`）。
- 立即回报 commit SHA 与门禁结果。严禁自行合入 pro-main。
