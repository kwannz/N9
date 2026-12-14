监督方复核 WS-4A3 (4389870de): 3 项 PASS, 仅 1 处 Unicode 转义绕过需微修后即签收。请立刻补:

位置: backend/internal/service/openai_gateway_response_handling.go:2242-2247 与 :2340-2353

实测漏洞 (监督方已证):
1. stripOpenAISafetyReviewDetailsFromFailedResponseForClient (:2344-2347) 先做 `!gjson.GetBytes(payload,"error.misalignment").Exists() && !gjson.GetBytes(payload,"response.error.misalignment").Exists()` 早退, 但 gjson 不解码 JSON Unicode 转义键名 → 非流式 HTTP/WS 响应里的 {"error":{"\u006disalignment":{...}}} 直接绕过脱敏泄漏。
2. openAIPayloadMayCarrySafetyReviewDetails (:2246) 只检查首字母 \u006d/\u006D, 若转义第二或后续字母 (m\u0069salignment、mis\u0061lignment) 流式与非流式脱敏双双被绕过。

最小修复:
1. 删除 stripOpenAISafetyReviewDetailsFromFailedResponseForClient 第 2344-2347 行的冗余 gjson.Exists() 守卫, 直接交给 stripOpenAISafetyReviewDetailsAtErrorPaths 处理;
2. openAIPayloadMayCarrySafetyReviewDetails 改为: bytes.Contains(payload, []byte("misalignment")) || (bytes.Contains(payload, []byte(`\u`)) && bytes.Contains(payload, []byte(`"error"`))) —— 正常非错误响应零开销, 错误对象内任意字母 Unicode 转义全拦截;
3. 在 openai_gateway_safety_review_egress_test.go 补 2 个单测: 非流式 {"error":{"\u006disalignment":{...}}} 与 {"error":{"m\u0069salignment":{...}}} 均被彻底剥离 (流式与非流式各覆盖)。

额外要求 (Owner 硬门禁): 除定向 -race 外, 若能连真 PG18/Redis8 跑一遍含该路径的集成测试更好; 至少确保 `go test -count=1 -race -tags=unit ./internal/service/ -run 'TestOpenAI.*Safety'` 与 `go build ./...` 绿。

完成后立即 worker_done 回传新 commit SHA + 原始输出, 我转监督方秒签。
