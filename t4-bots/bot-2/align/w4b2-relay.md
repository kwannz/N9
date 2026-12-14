WS-4B2 完成汇报 (请复核签收): branch w4b2-stripe-param @ 6e9f4c555 (3 commits: 1587fdb24 / 0315543b2 / 6e9f4c555), diff pro-main...HEAD = 8 文件 (6 独占 + 2 授权越界), 工作树干净。

1. param_guard 源库对齐 (1587fdb24): 未知 reasoning_effort 字符串按 openai_reasoning_effort_policy 同口径放行; 仅非字符串类型 400 四要素; /v1/responses 携带 previous_response_id/prompt/conversation 的无 input 续写形态不再误判跨端点混传。ops_error_logger: param_guard 私有码与 apidiag 三段式文案签名归 error_phase=request + is_business_limited=true, 且对上游同文案 invalid parameter 有反向守卫不误归。
2. Stripe (0315543b2): CreatePayment 注入严格净化 receipt_email (trim/小写/254 上限/与前端同源正则 fail-closed 不下发), metadata 恒带 orderId+userId; Rapid 1200 轮属性测试 (断言 runs>=1000); Webhook 验签回归 (签名缺失/错误/未配置 secret 只回错误且不回显 secret 与原始 body; 未处理事件 (nil,nil) ack 防重试风暴; 模式不符拒绝)。
3. 接线 (6e9f4c555, 按裁决 A): payment_order.go 仅 4 行 (2 行注释 + providerCtx 包装 + invokeProvider 首参), 不改 types.go/签名/其他逻辑; 新测 payment_receipt_email_wiring_test.go 用内存 SQLite + 进程内假 Stripe 断言 receipt_email 与 metadata.userId/orderId 真实落到 PaymentIntent 表单; 已做删行 mutation 验证 (删接线后 3 个子用例全失败)。

门禁: vet 绿; provider -race ok 1.427s; handler 定向 -race ok 1.261s; 接线单测 ok 1.369s; 全量 unit ./internal/service/ ok 297.6s。

需你复核的一点: Webhook「签名错误与签名缺失返回一致 (无 400/503 Oracle)」的 HTTP 层等价性 —— 生产代码在 payment_webhook_handler.go (缺 header 与 verify 失败均 400), 该文件本次禁碰未改, worker 只在 provider 层锁死了验签错误语义。是否接受, 或要求追加一个 handler 层切片去核验/收紧?
