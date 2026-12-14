工作树纪律 (首要约束): 只允许在你启动时的隔离工作树内读写并留在当前分支; 严禁 cd 到主仓库目录, 严禁 git checkout 新建/切换分支, 严禁在主工作树内 git add/commit/stash/merge。共用默认 GOCACHE。

你是 Orca 中被派出的 worker (pi agent)。仓库在你启动时的工作树, 基线分支 pro-main。NOEXP 商用定制版 sub2api (Go backend)。

任务: Wave 3 WS-4B2 —— Stripe receipt_email 净化 + param_guard 源库行为对齐 + ops_error_logger 归类。

独占文件范围 (不得越界):
- backend/internal/payment/provider/stripe*.go
- backend/internal/handler/param_guard*.go
- backend/internal/handler/ops_error_logger*.go
严禁触碰: repository/**, cmd/server/**, payment_order*/payment_fulfillment*/payment_handler.go, ops_alert*, backup*, openai*/grok*

交付目标:
1. payment/provider/stripe.go 的 CreatePayment: 注入严格净化后的 receipt_email (与前端 sanitizeReceiptEmail 同口径: trim、长度上限、RFC 简化校验、非法一律不下发不报错) 与 metadata.{userId,orderId}; 补 Rapid PBT 1000+ 轮覆盖任意输入下"非法邮箱绝不下发、合法邮箱原样净化为小写去空格、metadata 必定存在"; 核验 Webhook 验签无 400/503 Oracle (签名错误与签名缺失返回一致) 与归档通道保护。
2. handler/param_guard.go (源库行为对齐回调, 关键): 当前实现对未知 reasoning_effort 字符串报 400, 但源库 openai_reasoning_effort_policy.go 刻意对未识别字符串原样透传给上游 (仅非字符串类型如数字/对象非法, 或命中分组 deny 映射时拒绝)。修复: 仅在字段为非字符串类型时返回四要素 400; 未知字符串放行。同时 /v1/responses 携带 previous_response_id / prompt / conversation 的合法无 input 续写形态不得被误伤 (仅在既无 input 也无这三者且存在 messages 时才判跨端点混传)。空串/纯空白仍视同未指定放行。同步更新 param_guard_test.go。
3. handler/ops_error_logger.go: 核验 gpt-6-astra effort 校验失败与业务参数拦截归类 error_phase=request 且 is_business_limited=true, 补回归单测。

刚性红线: 不改对外错误 JSON schema (OpenAI/Anthropic//api/v1/client/* 三字段契约); 不引入新依赖; 中文头注释 3-6 行。

规则: 仓库无 GitHub remote, 不开 PR, 本地分支+commit 交付; 不合并其他 worker 分支; 提交前自查 diff 严格限于独占范围; 非零测试退出 = 任务失败。

交付门禁: go vet 范围内包; go test -count=1 -race -tags=unit ./internal/payment/provider/...; go test -count=1 -race -tags=unit -run 'TestParamGuard|TestValidateOpenAI|TestOpsErrorLogger' ./internal/handler/...; git diff --stat 核验边界。worker_done 报 branch + commit SHA + 证据。
