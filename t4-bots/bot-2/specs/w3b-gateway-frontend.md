你是 Orca 中被派出的 worker (pi agent)。目标仓库: /Volumes/ROG ESD-S1C Media/pro-sub2api, 基线分支 pro-main (e32decb55, Wave 1 七路已全部签收合入)。NOEXP 商用定制版 sub2api (Go backend + 前端)。

任务: Wave 2 WS-3B —— 网关/风控拆解过度抽象 + 全渠道代理咽喉收口 + 前端无损瘦身 + 上游最新 5 项缺陷修复 (目标净减 -95k+ LOC)。

唯一写权限 (不得越界): backend/internal/service/{openai,gateway,antigravity,gemini,grok,claude,content_moderation}*.go、backend/internal/securityaudit/**、frontend/src/**。

收敛与瘦身:
1. openai*.go (84k) + gateway*.go (20k) 去多层透传包装, 收敛为扁平 4 阶段 GatewayPipeline (削减 ~60k LOC)。严禁大面积拆毁或重命名上游核心网关文件 (openai_gateway_*.go、gemini_*.go、antigravity_gateway_*.go 等) 与前端业务组件路径 —— 仅在既有文件拓扑内消除重复样板与冗余包装, 保证未来 git merge upstream Wei-Shaw/sub2api 低冲突。
2. 移除 openai_gateway_request_body.go 对 MoeForge/moego/ojson 的引用 (回归确定性 sjson/字节补丁); 4 个 openai_ws_*_test.go 的 gorilla/websocket 切至 coder/websocket。
3. 非 OpenAI 渠道 (antigravity/gemini/grok/claude) 遗留的 account.ProxyID != nil && account.Proxy != nil 软回退统一收口至 Account.ResolveBoundProxyURL() (全平台绑定代理 100% fail-closed, 禁宿主机直连)。
4. 双风控 (content_moderation*.go + securityaudit/) 收敛至 AhoCorasickShield 前置硬拦截 + 白名单审计快路径 + 可选外部钩子 (削减 ~8k LOC)。
5. 前端瘦身 -25k+ LOC: 只清理重复图表/弹窗封装与冗余工具层 (统一 useSharedClock); 严禁删除任何商业视图/页面 (模型广场含视频按秒/生图按张/音频/搜索、批量生图、订阅、支付、兑换码/优惠码、/admin/plugins、管理后台与用户端全部业务视图 100% 保留); 严守港澳内地直连与全球双定位文案豁免 (terms.html、llms.txt、/api/v1/client/* 契约)。pnpm build + vitest 全绿。

上游最新缺陷修复 (今日刚曝出, 必须并入):
6. [P0 进程防崩] 除 #9284 已修的 1 处外, 其余 13 处异步 bufio.Scanner SSE reader goroutine 裸奔无 recover(): antigravity_gateway_compat_stream.go、antigravity_gateway_streaming.go、antigravity_gateway_upstream.go、gateway_anthropic_passthrough.go、gateway_upstream_response.go、openai_gateway_anthropic_native_pump.go、openai_gateway_chat_completions.go、openai_gateway_messages.go、openai_gateway_messages_anthropic_native.go 等 —— 统一补 sse_reader_panic.go 恢复保护 + 单测 (单请求 panic 不得绕过 Gin Recovery 炸进程)。
7. [P0 防 0 元白嫖漏账] Gemini 原生流上游提前断流/超时 (客户端在线已收正文、上游已扣费) 时丢弃已观测 usage → 0 元白嫖且无使用记录: 修 gemini_messages_compat_service.go 与 gemini_stream_client_abort.go 保留已观测 usage 并落账 (与 WS-3D 的角落 1 属性测试协同)。
8. [P1 视频计费公示] PlazaModelPricingTable.vue 的 billingModeLabel/perUnitSuffix 补 BILLING_MODE_VIDEO 分支 (按秒计费视频模型不得误标"按次"), 配齐 zh/en dashboard.ts 与 PlazaModelPricingTable.spec.ts。
9. [P1 防静默升档烧成本] gemini_compat_thinking.go 的 geminiThinkingLevelFor 对 medium 用硬编码旧白名单导致 Gemini 3.1+/4 被强升 high: 改为仅 major==3 && minor==0 && !isFlash 时升 high; 补 Rapid PBT 覆盖任意主次版本号单调性。
10. [P1 Responses 兼容] 自定义 base_url 的兼容 Responses 上游不剥离 reasoning.content[] (仅官方 OpenAI 端点剥离); /v1/responses 流无终帧断连时把该账号送入错误策略 (temp_unschedulable_rules), 防坏上游滞留调度池。

刚性红线: 100% 保存 sub2api 商业逻辑 ($5 充值/退款/拒付/返利、Stripe/Alipay/WeChatPay/Airwallex/易支付、订阅、兑换/优惠码、渠道与通道定价、Standard 0.6x/Fast 1.2x、长上下文/ServiceTier 倍率、混合计费不丢账单); 四层选号与风控语义不变。

规则: 新增/重构源文件顶部附 3–6 行简体中文头注释; 仓库无 GitHub remote, 不开 PR, 本地分支 + commit 交付; 不合并其他 worker 分支; 非零测试退出 = 任务失败; 开发期间不改 go.mod/go.sum。

交付门禁: make test-unit 100% 绿; integration 编译绿; pnpm build + vitest 全绿; 相关 race 组绿; git diff --stat 核验边界; 附删前/删后 LOC 统计。worker_done 时报告 branch + commit SHA + 证据。

Placement: this machine (local), the project pro-sub2api lives here on this Mac.
