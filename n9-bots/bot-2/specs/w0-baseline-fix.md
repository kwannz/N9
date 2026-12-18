你是 Orca 中被派出的 worker (pi agent)。目标仓库: /Volumes/ROG ESD-S1C Media/pro-sub2api, 基线分支 pro-main, HEAD=a2c27ea65。NOEXP 商用定制版 sub2api (Go backend)。

任务: 修复 pro-main 基线上 3 个既有失败单测, 使全量 make test-unit 恢复 100% 全绿 (硬门禁)。监督方已独立诊断, 具体如下:

1. TestOpenAIGatewayServiceRecordUsage_ImageUsesPerImageBillingEvenWithUsageTokens (openai_gateway_record_usage_test.go:2213, 期望 "image" 实得 "token"): 真实商业计费回归 bug —— 配置了 ImagePrice1K 按张计费的纯生图模型返回 token usage 时被误判为按 token 计费。绝不可豁免跳过, 必须真修复。
2. TestGeminiForwardAsChatCompletions_NonStreamForwardsEffortWithoutThoughts (gemini_compat_thinking_test.go:171): gemini-3.8-flash reasoning_effort "none" → 期望 "minimal"。
3. TestListPlazaGroups_UsesSyncedSubscriptionModels (model_plaza_service_test.go:119)。

文件边界 (严格遵守):
- gemini_* 与 model_plaza_* 相关文件: 与并行中的其他 5 个 worker 完全正交, 可自由改。
- 生图计费回归: 只做最小修复, 限定在 openai_gateway_*.go / gateway_usage_billing.go 的 BillingMode 判定分支。严禁触碰: billing_fixedpoint.go 与 billing_service*.go (价卡预编译, WS-2 独占)、usage_record_worker_pool.go (WS-1/WS-2 在改)、openai_gateway_forward.go 的拨号入口区域与 openai_plugin_transport.go (WS-4 在改)。不整文件重排格式。

Bug → PBT 铁律: 修复生图计费回归时, 必须同步补 1 组 Rapid (pgregory.net/rapid) 属性测试, 覆盖「按张计费纯生图 vs /v1/responses 文本+图片混合计费」全组合不变量: 纯生图按张计费、混合请求两种计费都正确入账、任何溢出策略下都不静默丢弃付费账单。

红线: 不得改变任何可观察商业行为 ($5 最低充值、Standard 0.6x/Fast 1.2x、通道级覆盖定价、四层选号优先级、风控阈值)。

规则:
- 仓库无 GitHub remote: 不开 PR, 本地分支 + commit 交付; worker_done 时报告 branch 名 + commit SHA + 证据原始输出。
- 新增/修改的源码文件顶部附 3–6 行中文头注释 (职责/边界与依赖/核心不变量)。
- 不合并/不 cherry-pick 其他 worker 的分支; 集成由协调者负责。
- 不动 .gitignore、brain/reports/、密钥等无关文件; 非零测试退出 = 任务失败。

交付门禁: make test-unit 100% 全绿 (附原始输出); go build ./cmd/server && go vet ./... 绿; 新 PBT 通过; git diff --stat 核验文件边界。

Placement: this machine (local), the project pro-sub2api lives here on this Mac.
