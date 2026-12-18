监督方复核 WS-3D (bcf970b6d): 已正式批准 payment_fulfillment.go 单文件越界; 但打回 3 处缺陷 + 1 项顺手加固, 修净再签收:

1. [P0-1 DecisionTrace 跨协程裸 string 并发读写] backend/internal/handler/decision_trace.go:69-107 与 backend/internal/pkg/logger/decision_trace.go:23-53:
   billingTrace := requestTrace(c) 把请求协程的同一 *logger.DecisionTrace 指针传进异步计费池协程; 计费协程 workerTraceBilling 原地改写 SelectionLayer/AccountID/UpstreamReqID/BillingMode/ActualCost (2 字宽 string), 而请求协程 defer 收尾日志仍在读同结构体 → Data Race/线上 string 头撕裂 SIGSEGV。
   修复: (a) logger.DecisionTrace 增加 mu sync.RWMutex 保护所有字段读写与 Clone()/ZapFields(); (b) workerTraceBilling 入口先 local := trace.Clone() 在独立克隆上绑定计费协程填充 billing 字段, 严禁跨 goroutine 原地覆写请求协程 trace; (c) decision_trace_test.go 补 -race 并发测试 (协程 A 高频 LegacyPrintf 读环境 trace, 协程 B 并发 workerTraceBilling)。

2. [P0-2 geminiStreamUsageProbe 合包只取首帧少扣费 + 跨 4KB 拆包漏记 0 元] backend/internal/handler/gemini_stream_usage_probe.go:39-66 & 96-119:
   监督方实测: bufio.Writer 一次 flush 两帧 SSE (帧1 candidatesTokenCount=1, 帧2 =99), gjson.GetBytes 解析完第一个 {...} 即停, 只拿 1 丢弃 99 (严重少扣费); 反之 >4KB 大行被拆两次 Write 把 usageMetadata 劈半时 observe(b) 返回 nil 漏记 0 元。
   修复: 维护有界行缓冲 lineBuf []byte (上限 2 MiB 防无换行异常流膨胀): 每次 Write/WriteString 追加并按 \n 切出每一条完整行逐行 extractGeminiUsageFromChunk(line) (多帧合包严格推进到最后一帧 99); Billable() 时若 len(lineBuf)>0 (上游未发 \n 处硬断流) 再解析残行。补两项单测: 单次 Write 两帧合包必取末帧 99; 单帧拆成 17 字节小片逐次 Write 仍完整提取。

3. [P1 空串 reasoning_effort 误杀 400] backend/internal/handler/param_guard.go:26-45:
   CherryStudio/Dify/NextChat/OpenWebUI 等客户端未选档位时常发 "reasoning_effort": ""; 既有网关空串视同未指定放行 200, 你 param_guard.go:41 对 "" 报 400 打挂商业客户端。
   修复: trimmed := strings.TrimSpace(res.String()); if trimmed == "" { continue } (空串与 null/未传同义); 仅非空非法枚举 (如 "med"/"super") 或非字符串类型报 400 四要素; 同步更新 param_guard_test.go 断言空串放行。

4. [P2 顺手加固] payment_fulfillment.go alreadyProcessed 传回调 tradeNo: 订单已 OrderStatusCompleted 或 OrderStatusRefunded 但收到非空且与 cur.PaymentTradeNo 不同的新 tradeNo 已验证已付回调时, 同样落 PAYMENT_NOTIFICATION_UNHANDLED 审计 —— 同一订单号第二笔不同流水付款在全部终态 100% 留痕。

门禁重验: make test-unit 全绿; integration 编译绿; 角落 PBT -race 绿; 新增并发 race 测试与 probe 两项单测绿; 附新 commit SHA。
