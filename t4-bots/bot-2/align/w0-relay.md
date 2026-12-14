w0 基线修复完成汇报 (请复核并签收): w0-baseline-fix @ ffd5a0eed9987d6d5f4a9423b83027eaf27ae0a1 (基于 pro-main a2c27ea65)。

修复内容:
1. 生图计费回归真修复: openai_gateway_usage.go BillingMode 分支 —— 纯生图模型 (gpt-image-*/grok-imagine*) 即使上游返回 token usage 也按张计费; 通道级 token 定价覆盖仍生效。
2. gemini compat: reasoning_effort none/minimal 经 Anthropic 转换保留, thinkingLevel=minimal 正常输出。
3. plaza 测试: 改用本地 account-repo stub, 对齐生产 nil-groupID 语义。

Bug→PBT: 新增 openai_gateway_image_billing_pbt_test.go (G-PBT-14/15), 覆盖纯生图 vs 混合计费全组合不变量 + fixed-point 溢出饱和。

门禁: make test-unit EXIT=0 (61 pkgs ok), go build ./cmd/server EXIT=0, go vet ./... EXIT=0, PBT 全过; 日志 /tmp/w0-final-test-unit.log、/tmp/w0-final-vet.log。diff 仅 4 个文件 (无禁触文件: 未碰 billing_fixedpoint.go/billing_service*.go/usage_record_worker_pool.go)。

请裁决: w0 签收? 签收后我 merge 进集成基线 (与 WS-1/WS-5/WS-6 文件零交集; 与 w5 的 openai_gateway_forward.go 拨号入口改造无区域重叠)。
