你是 Orca 中被派出的 worker (pi agent)。目标仓库: /Volumes/ROG ESD-S1C Media/pro-sub2api, 基线分支 pro-main (e32decb55, Wave 1 七路已全部签收合入)。NOEXP 商用定制版 sub2api (Go backend)。

任务: Wave 2 WS-3D —— 凌晨 3 点 P0 五分钟定因日志 + 零文档防呆报错 + 线上 5 大静默算错角落死测 + 上游 2 项审计修复。

唯一写权限 (不得越界): backend/internal/pkg/logger/**、backend/internal/pkg/apidiag/** (新建)、backend/internal/handler/** (不含 admin/ops_ws_handler.go, 那是 WS-3C 的)、backend/internal/service/pbt_silent_accounting_corners_test.go (新建)。

任务:
1. 结构化 DecisionTrace: 消灭选号/转发/计费/落库热路径无上下文的 logger.LegacyPrintf, 统一输出单行结构化日志, 必含 request_id / user_id / account_id / proxy_id / selection_layer / failover_hop / upstream_req_id / billing_mode / actual_cost / reject_code。凌晨 3 点任意一条 P0 日志 5 分钟可定因。
2. 零文档防呆报错: 100% 保持 OpenAI / Anthropic / /api/v1/client/* 三字段错误 JSON schema 兼容 (docs/noexp-client/ 契约), 在 Handler 入站第一步精准报出: 非法字段 param、收到值、合法区间、示例。必覆盖: 跨端点混传参数、生图不兼容参数、非法 reasoning_effort、低于 $5 充值。
3. pbt_silent_accounting_corners_test.go (Rapid 状态机 + -race) 锁死线上 5 大静默算错角落:
   ① 流式断连+抖动半截 response.failed 已耗 token 不归零;
   ② 跨峰谷整点/并发改价预留与结算同价卡零漂移;
   ③ /v1/responses 生图+web_search 双事件 call_id 幂等不双扣;
   ④ 多跳 Failover 与 Priority 静默降级 default 按最终成交跳与回显档位落账;
   ⑤ 微批满队列背压 + SIGTERM + 重复 request_id 下账单与余额 1:1 守恒。
4. 上游修复 (与 WS-3B 协同): Gemini 原生流 (handler/gemini_v1beta_handler.go, POST /v1beta/models/{model}:streamGenerateContent) 上游提前断流/超时且客户端在线已收正文时, 已观测 usage 不得丢弃 (0 元白嫖漏洞), 纳入角落 ① 属性测试锁死。
5. 支付防吞钱审计: 核验订单过期后迟到已付回调的幂等/审计对账保护 —— 必须落 payment_audit_logs 或安全入账/告警, 严禁静默丢弃已付款回调无痕; 发现缺口则最小修复并把场景纳入 pbt_silent_accounting_corners_test.go。

刚性红线: 100% 保存 sub2api 商业逻辑 (支付/退款/拒付/返利、订阅、兑换码/优惠码、$5 门槛、0.6x/1.2x、渠道定价、混合计费不丢账单); 错误 JSON schema 与三字段契约零破坏; 不改变对外 API 形状。

规则: 新增/重构源文件顶部附 3–6 行简体中文头注释; 仓库无 GitHub remote, 不开 PR, 本地分支 + commit 交付; 不合并其他 worker 分支; 非零测试退出 = 任务失败; 开发期间不改 go.mod/go.sum。

交付门禁: make test-unit 100% 绿; integration 编译绿; 角落死测 -race 全绿 (含 5 角落 + 支付回调场景); 错误 schema 兼容性测试全绿; go build ./cmd/server + go vet ./... 绿; git diff --stat 核验边界。worker_done 时报告 branch + commit SHA + 证据。

Placement: this machine (local), the project pro-sub2api lives here on this Mac.
