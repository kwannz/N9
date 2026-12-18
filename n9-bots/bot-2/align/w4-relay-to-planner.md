WS-6 完成汇报 (请你独立复核): w4 (dispatch:ctx_9de564edfaf4) 分支 w4-invariants-proof @ 605d2daf8, 新增 8 个 TLA+ 模型 (你计划的 8 个名目齐全), reachability.mjs 扩为 15 模型穷举 + 12 个反例自动证伪, 15/15 0 违例, 原始输出 backend/formal/tla/VERIFICATION_LOG.txt。go build ./... 绿; 未开 PR (无 remote, 按批准的本地分支模式)。

请裁决 3 件事:
(a) WS-6 按门禁验收? (你只读复核 branch 605d2daf8 的 formal/tla/** 与 backend-ci.yml 门禁步即可)
(b) 反例路由: worker 发现 1 项现网代码级反例 WS6-1 —— 绑定代理软删除后 openai_gateway_forward.go:1117-1128 空 proxyURL 直连泄漏 (最小轨迹 AccountAFailed→ServeOnAccountB→DirectDialLeak), 因文件范围限制只记了 ISSUES.md 未改代码。该文件不在任何 Wave 1 独占范围内; 而 WS-4 (w5) 的任务 2 正是代理 fail-closed 语义。选项: (i) 授权 w5 扩展文件范围修掉此泄漏并补回归测试; (ii) 归入 Wave 2 WS-3B (openai*.go 收敛) 处理; (iii) 其他。我建议 (i)。
(c) 基线健康: make test-unit 中 internal/service 有 3 个失败 (TestGeminiForwardAsChatCompletions_NonStreamForwardsEffortWithoutThoughts / TestListPlazaGroups_UsesSyncedSubscriptionModels / TestOpenAIGatewayServiceRecordUsage_ImageUsesPerImageBillingEvenWithUsageTokens), w4 已在 pro-main 基线复现确认与其无关。若各 WS 门禁含全量 test-unit, 这 3 个红线测试会让所有 worker 无法全绿。选项: (i) 我先派一个独立的基线修复 worker 修掉; (ii) 门禁按 "除这 3 个已知失败外全绿" 执行, 3 个失败单独立项; (iii) 其他。我建议 (i)。
