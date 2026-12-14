# `pro-sub2api` 历史 17 个已合入切片全量遗留与 `sub2api` 源库语义一致性复核报告（2026-12-09）

> 审计范围：`/Volumes/ROG ESD-S1C Media/pro-sub2api` `a2c27ea65..5ea27eb8e`（17 切片、292 文件、`+20,980 / -6,543` 行；`middleware/` 与 `payment/` 本区间 0 改动）
> 结论：除已知 2 处（`payment_handler.go:289`、`param_guard.go:28`）外，额外检出 **3 项 P0**（真实生产回归/崩溃/空体）、**6 项 P1**、**5 项 P2**。

## 一、P0（必须修复才允许上线）

1. **`content_moderation` 替换 `AhoCorasickShield` 导致 4 项行为漂移 + 性能倒退 + 删原测试**
   - 位置：`backend/internal/service/content_moderation.go:564,1906,1928,1955`、`aho_corasick_shield.go:22,72-81`；删除 `content_moderation_keyword_matcher.go` 及 `_test.go`（`357e70efb`）。
   - 缺陷：仅折叠 ASCII 导致 Unicode 大写漏拦；`TrimSpace` 破坏 `" ban "` 词边界误杀 `"banana"` 并改变命中词大小写；命中优先级从配置列表最小索引漂移为文本最先结束词；性能从 CSR 扁平数组倒退回逐字节 `map[byte]int`。
   - 修复：恢复 `content_moderation_keyword_matcher.go` 及 `_test.go`，解除 `content_moderation.go` 对 `AhoCorasickShield` 的替换。

2. **`ResolveBoundProxyURL()` 在 29 处转发入口早退，短路 `WS-4` Failover/停调 + Gemini 吐 HTTP 200 空体 + OpenAI 泄漏 `headerGuard`**
   - 位置：OpenAI/Grok 15 处（`openai_gateway_forward.go:1119-1122` 等）+ Gemini/Antigravity/Claude/其余 14 处（`antigravity_gateway_gemini.go:123-127`、`gemini_messages_compat_service.go:571,1144`、`gateway_forward.go:384-387` 等）。
   - 缺陷：绕过 `handleOpenAIUpstreamTransportError`（既不临时停调坏代理号，也不切健康号）；`handler/gemini_v1beta_handler.go:848-891` 无 `ensureForwardErrorResponse`，收到裸 `ErrBoundProxyUnavailable` 直接返回 **HTTP 200 + 0 字节**；`openai_gateway_forward.go:1119-1122` 在启动 `headerGuard` 后早退未调用 `headerGuard.close()` 泄漏 timer/goroutine。
   - 修复：OpenAI/Grok 路径解析失败先关 `headerGuard` 再走 `handleOpenAIUpstreamTransportError`（或统一由 `doOpenAIUpstream` 处理）；Antigravity/Gemini/Claude 转发入口遇 `ErrBoundProxyUnavailable` 返回 `&UpstreamFailoverError{StatusCode: http.StatusBadGateway, ...}`。

3. **2 处异步 `bufio.Scanner` SSE reader goroutine 遗漏 panic 恢复**
   - 位置：`backend/internal/service/openai_gateway_grok_sse_filter.go:57`（`filterGrokResponsesBillingPings`）、`backend/internal/service/openai_gateway_grok_tool_protocol.go:130`（`transformResponsesClientToolStream`）。
   - 修复：外层包裹 `runGuardedSSEReader(..., func(err error) { _ = destination.CloseWithError(err) }, ...)`。

## 二、P1（源库行为漂移 / 半成品 / 热路径隐患）

4. **`verifyCodeSend.ts` 将 `429 VERIFY_CODE_TOO_FREQUENT` 反转为绿色“验证码已发送”成功 toast**（`frontend/src/utils/verifyCodeSend.ts:22,103-108,131-135`）：后端无 `Retry-After` 头且未发信，覆盖原 `Totp.errors.spec.ts` 断言。修复：`already_sent` 改为独立提示“验证码刚已发送，请稍候”（非绿色成功 toast），并在后端补发真实剩余冷却 `Retry-After`。
5. **`clampRateLimit429CooldownSeconds` 将管理员可配 429 冷却下限从 `1s` 收紧到 `5s`**（`backend/internal/service/ratelimit_service.go:1547-1565`）：与 `clampRetryAfterDuration` 下限 `1s` 矛盾。修复：恢复 `< 1` 返回 `1`（仅 `<= 0` 用默认 `5s`）。
6. **`DecisionTrace` `BindRequestTrace` 嵌套调用永久泄漏 `ambientCount >= 1`（全进程热路径永久跑 `runtime.Stack`）+ 端点半成品 + 重复 `QuoteUsageCost`**（`backend/internal/pkg/logger/decision_trace.go:270-296`、`handler/decision_trace.go`、`gateway_handler.go:644`、`gemini_v1beta_handler.go:805`）。修复：保存并还原 `prev` 仅根层增减 `ambientCount`；正常锚点降为 `Debug`；移除二次 `QuoteUsageCost`；补齐缺口端点与 `api_key_id`/`group_id`。
7. **`account_hot.go:505-534` 列表热路径 `Group` 仅水合 5 字段且 `AccountGroups[i].Group == nil`**：补齐调度/计费可能读取的 `Group` 字段并回填 `AccountGroups[i].Group`，或用契约测试锁死最小消费集。
8. **`WS-2` 交付边界台账校正**：已完成固定点计费 + `accounts_hot` 单 RTT + 静态 SQL 占位符零分配，未实施 `pgx.CopyFrom` 与同用户余额内存聚合（实事求是不虚标）。
9. **`@5ea27eb8e` 遗留的 5 个 `go.mod` 依赖与 `usage_log_repo.go` `go-cache`**：已由 `WS-3A` (`f2250c8d7`) 清除。

## 三、P2（低危精度/边界与孤立代码）

10. `usage_billing.go:120` `QuantizeUsageBillingAmount`：`float64(q)*1e-8` 存在 1-ULP 误差，改为 `math.Copysign(float64(q)/1e8, v)`。
11. `viper.go:657-689` `decodeSlice` 未截断非空目标切片：改为 `reflect.MakeSlice(sliceType, dataVal.Len(), dataVal.Len())`。
12. `openai_gateway_response_handling.go:961,1058` 同步路径仍分配 string、异步路径 `raw=nil` 未走零拷贝。
13. `openai_chat_completions.go:113-123` 等诊断文案微调（400 与原 `type`/`reason` 不变）；`param_guard.go:83` / `apidiag.go:74` / `billing_service.go:2038` 为生产 0 引用孤立函数。
14. `gemini_stream_usage_probe.go:55` 写入前观测未切片；`gemini_v1beta_handler.go:875` `partial.UpstreamModel` 取未映射 `modelName`；`antigravity_gateway_gemini.go:416-419` `errSSEReaderPanic` 丢弃已收集 `streamRes`；`ProfileBalanceNotifyCard.vue:296,356` 2 处原始 `setInterval`。
