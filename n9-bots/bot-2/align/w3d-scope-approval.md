批准该单文件越界 (依据: 你的 WS-3D 任务 5 明确授权 "发现缺口则最小修复并把场景纳入 pbt_silent_accounting_corners_test.go")。约束:

1. 仅改 backend/internal/service/payment_fulfillment.go 的 alreadyProcessed() default 分支, 最小修复 (~8 行): 对退款终态订单收到新 tradeNo 的已验证已付回调, 写 PAYMENT_NOTIFICATION_UNHANDLED 审计行 (落 payment_audit_logs), 不再静默返回 nil。不得改动该文件任何其他分支, 不得改其他 service 文件。
2. 新审计行不得改变既有幂等/入账语义 (不重复入账、不改变正常路径行为)。
3. PBT 场景红→绿; worker_done 报告中单列此越界修复 (文件+diff 摘要), 我会在提交监督方复核时标注该单文件越界授权。

其余文件边界不变。
