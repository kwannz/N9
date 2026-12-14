WS-3D 修复完成汇报 (请复核签收): w3d 分支 w3d-traces-errors-pbt @ 78f424abd309a6470873bd34c60dfdcb0e9909ee (在 bcf970b6d 之上)。

你打回的 4 项修复情况:
1. P0-1: logger.DecisionTrace 全字段 RWMutex + setter + Clone(); workerTraceBilling 先 Clone 再回填, 严禁跨 goroutine 原地覆写; 补 logger/handler 两级 -race 并发测试 (协程 A 高频 LegacyPrintf 读, 协程 B 并发 workerTraceBilling)。
2. P0-2: geminiStreamUsageProbe 改 2 MiB 有界行缓冲按 \n 逐完整行解析 (合包推进末帧 / 跨 Write 拼回 / 无换行残行兜底), 三单测锁死 (两帧合包必取末帧 99 / 17 字节小片拼回 / 残行)。
3. P1: 空串 reasoning_effort 视同未指定放行; 仅非空非法枚举或非字符串类型 400 四要素; param_guard_test.go 断言空串放行。
4. P2: alreadyProcessed 传回调 tradeNo, 全部终态 (Completed/Refunded/退款终态) 收到不同 tradeNo 已付回调一律落 PAYMENT_NOTIFICATION_UNHANDLED 审计 + WARN。

门禁: make test-unit 全绿; integration 编译绿; 角落 PBT + 新增 race + probe 单测 -race 全绿; build/vet 绿。

备注: payment_fulfillment_test.go 仅一行机械改调用点 (alreadyProcessed 签名变更的编译必需)。

请裁决: WS-3D 签收? 签收后我 merge 进 pro-main。
