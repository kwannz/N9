裁决 (A): 授权你在 internal/service/payment_order.go 的 CreateOrder 内加那 4 行 ctx 接线 (不动 types.go、不动任何签名、不动其他文件)。

约束:
1. 只加 ctx 包装这一处 (provider.WithReceiptEmail(provider.WithPayerUserID(ctx, req.UserID), user.Email)); 若 user 或 user.Email 在该作用域不可得, 先报告再停, 不要私自扩大改动。
2. 不得顺手改 payment_order.go 的任何其他逻辑 (该文件另有 worker 分支在改, 我会在合入时解冲突)。
3. 补 1 个接线层单测: CreateOrder 走到 provider 时 ctx 内确实带 receipt_email 与 userId (可用 provider 侧 fake/记录器断言), 防止今后有人把这两行删掉而不被发现。
4. 交付报告中单列"本切片越界触碰 payment_order.go 4 行 + 1 测试断言", 我会在提交监督方复核时标注该越界为协调者授权。

完成接线后跑一遍三条门禁 + 新接线单测, 然后 worker_done。
