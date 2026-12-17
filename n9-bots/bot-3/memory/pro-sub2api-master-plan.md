# pro-sub2api 全局并行开发总规划与监督验收契约

> **基线仓库**：`/Volumes/ROG ESD-S1C Media/pro-sub2api`（`repoId: 59c6e161-e6ee-43bf-bab2-9def4771ee34`，分支 `pro-main`，`HEAD = a2c27ea65`）  
> **规划与监督**：`规划者和监督者`（Item #5，只读规划与阶段门禁验收，不自行起开发 worker）  
> **并行执行方**：`多并行开发者`（Item #4，以 `/swarm` / 隔离 Git worktree 模式并行开发并回传实证）

---

## 一、 实测基线与已有资产（禁止重复造轮子）

1. **当前代码体量**：
   - 后端生产 Go 代码合计 **738,917 LOC**：其中 `backend/ent/` 生成 ORM 代码 **270,411 LOC**（39 张表，占 36.6%），`backend/internal/` 非测试生产代码 **468,506 LOC**（`openai*.go` 84,062、`gateway*.go` 20,023、`account*.go` 12,496、`gemini*.go` 11,914、`content_moderation*` + `securityaudit/` 11,249、`ops*.go` 10,657、`antigravity*.go` 8,673、`payment*.go` 8,448、`grok*.go` 8,248、`channel*.go` 8,136、`admin*.go` 6,882、`billing*.go` 6,439）。
   - 前端 `frontend/src/`：**283,696 LOC**。
2. **已在 `a2c27ea65` 落盘的半成品/基线（直接复用并打通，严禁推倒重写）**：
   - `backend/internal/service/billing_fixedpoint.go`：`CompiledPriceCard`（128-bit `AttoUSD` → `LedgerUnits`，22.74 ns/op，0 allocs）已就绪，待全量接入 `BillingService` 生产热路径。
   - `backend/internal/db/sqlc/queries/accounts_hot.sql`：单 RTT `JOIN/LATERAL` 选号与代理/分组聚合 SQL 已落盘，待接入 `account_repo` 与调度器热路径。
   - 已有 `ClassifySSEEventBytes`、`ScanOpenAIEnvelope`、`AhoCorasickShield`、9 组 Rapid PBT（`phase1`–`phase3_and_4`）及 7 个 TLA+ 模型 + 2 个旧协议反例（`backend/formal/tla/reachability.mjs`）。

---

## 二、 三大业务与安全刚性红线（所有 Worker Spec 强制注入）

1. **`sub2api` 商业逻辑零退化红线**：
   - **支付与退款**：单笔最低充值硬门槛 **`$5 USD`**（`$5–$200` 单笔 / `$500` 日限，全站文案/预设/后端校验严格一致）；30 天未使用实付余额退款（严格排除 `bonus_amount` 与 `app_beta_credit`）；连续部分退款网关分位封顶 + Stripe 确定性退款幂等键；拒付（Dispute）防二次退款 + 冻结追扣 + 推广返利按比例冲红。
   - **定价与倍率**：100% 保留 Standard `0.6x` / Fast `1.2x` 双分组、`channel_model_pricing` 通道级覆盖定价、长上下文阈值倍率、ServiceTier Priority 倍率，以及 `/v1/responses` 文本+图片+搜索+音频混合计费（溢出策略下严禁静默丢弃付费账单）。
   - **双定位与客户端契约**：严禁合并或删除港澳内地直连推广文案与 `frontend/public/legal/terms.html`、`llms.txt` 全球定位文案；`/api/v1/client/*` 严格遵守 `docs/noexp-client/` 三字段错误契约。
2. **上游 API 轮换调度红线**：
   - 严格保持四层选号优先级：`previous_response_id` → `guardian_parent` → `session_hash`（Sticky Session，尊重 `DisableStickyEscape` / `PreserveStickyBinding`） → `load_balance`（Top-K + 配额余量 `QuotaHeadroom` + 上游成本因子 + `O(N)` 最小堆）。
   - 保持 Spark 影子账号至母账号凭据映射（`resolveCredentialAccount`）、`force_openai_fast` 分组透传、WS 15s 槽位等待防 `1013` 断连、单请求 `ExcludedIDs` 单调递增不重选已失败账号与 `ReportSwitch()` 统计一致。
3. **预防风控（Anti-Risk-Control）红线**：
   - **跨号 Failover 指纹与 Header 零串号**：`openai_codex_fingerprint.go`（`off`/`device`/`session`/`full` 四档收敛 + `codex_fingerprint_seed`）、`tls_fingerprint_profile`、`chatgpt-account-id` / `x-openai-fedramp`、`account_header_override` 必须与当前 attempt 的 `account.ID` 原子绑定；Failover 切号时无条件覆写/清除上一账号残留上下文。
   - **账号 ↔ 代理 IP 强亲和（Fail-Closed）**：订阅/OAuth 账号必须走绑定 `proxy_id`（或显式备用代理）；代理探测失效或过期时立即临时隔离该账号，严禁静默退回宿主机直连 IP 导致异地风控封号。
   - **令牌刷新与异常状态码熔断**：OAuth `401` 刷新必须单飞互斥（防并发持旧 `refresh_token` 触发上游令牌链雪崩吊销）；`429` 冷却（`5s–7200s` + `NaN/+Inf` 夹紧）；连续 `403`（180m 窗口 3 次自动禁用 + 10m 冷却 + OpenAI `teamID` 联动去重熔断）；冷却期内被调度概率严格为 `0`。
   - **入站风控白名单保护**：`SettingKeyCyberPolicyUserAllowlist` 在 DB 故障时保留上一有效快照，命中白名单用户走 `risk_control_log_only`（仅审计，不误封、不计违例）。

---

## 三、 无写冲突并行开发切片规划（2 个波次 · 6 大工作流）

> **并行铁律**：同一工作树同一时间仅允许一个写入方；每个切片在独立 Git worktree / 分支中推进，新增或重构源码文件顶部必须附 3–6 行中文头注释（职责 / 边界与依赖 / 核心不变量）。

### Wave 1：立即 5 路并行启动（文件边界完全正交，零合并冲突）

#### WS-1：依赖物理瘦身与标准库替换（删半先锋）
- **独占文件范围**：`backend/go.mod`、`backend/go.sum`、`backend/internal/config/**`、引用 `alitto/pond/v2` 的 3 个池化文件。
- **任务**：
  1. 执行 `go mod tidy` 物理清除零代码引用的 `zeromicro/go-zero`（连带 ~173 个传递模块）与 `pquerna/otp`；
  2. 用 ~60 行标准库有界 `chan` + `sync.WaitGroup` 优雅停机 worker pool 替换 `alitto/pond/v2`；
  3. 用 `yaml.v3` + 环境变量反射/结构体映射替换 `spf13/viper`（531 处 `SetDefault` 收敛为静态默认结构体，100% 兼容现有配置键与环境变量）。
- **交付门禁**：`go.mod` 依赖模块总数削减 `>65%`，配置加载与优雅停机测试全绿。

#### WS-2：100x 热路径全链路接通（零新增外部缓存，纯算法与 I/O 降维）
- **独占文件范围**：`backend/internal/db/sqlc/**`、`backend/internal/service/billing_service*.go`、`backend/internal/service/billing_fixedpoint.go`、`backend/internal/service/usage_*`（账单写入池）、SSE 非改写流式写出路径。
- **任务**：
  1. **计费热路径 100x**：将 `BillingService.computeTokenBreakdown` 全量切换至预编译 `CompiledPriceCard`（定价/渠道覆盖变更时预编译），彻底移出计费热路径上的浮点/`shopspring/decimal` 分配；
  2. **选号加载 100x**：将 `accounts_hot.sql`（`GetAccountWithProxyAndGroups` & `ListSchedulableAccountsByGroupAndPlatform` 单条 `JOIN/LATERAL`）接入热路径，扫描入紧凑 `AccountHot` 结构，消灭选号 4–5 次串行查询与大 JSON 反序列化；
  3. **账单落库 20x–50x**：在 `UsageRecordWorkerPool` 实现 `50ms / 256 条` 有界微批合并器（`usage_logs` 走 `pgx.CopyFrom` 二进制协议，同用户余额内存聚合扣减；队列满或停机时同步刷盘零丢账）；
  4. **SSE 流式零拷贝**：无需改写模型名/tool 的 `data:` 帧直接写 `[]byte` 到 `bufio.Writer`，消除 `[]byte -> string -> []byte` 往返分配。
- **交付门禁**：同机 `-benchmem` 前后实测对比报告（计费 `<30 ns/op, 0 allocs`；单次选号数据加载 P99 `<0.2ms`；微批吞吐 `>=20x`）。

#### WS-4：API 轮换调度与预防风控专项加固
- **独占文件范围**：`backend/internal/service/openai_account_scheduler*.go`、`backend/internal/service/openai_codex_fingerprint*.go`、`backend/internal/service/openai_chatgpt_headers*.go`、`backend/internal/service/account_header_override*.go`、`backend/internal/service/tls_fingerprint_profile*.go`、`backend/internal/service/ratelimit_*.go`。
- **任务**：
  1. 审计并加固 HTTP / SSE / Passthrough / WS 全部 Failover 切号分支：强制原子重置 `codex_fingerprint_ids`、`chatgpt-account-id`、`x-openai-fedramp`、自定义覆盖头与 TLS 指纹，确保跨号重试零残留；
  2. 加固订阅/OAuth 账号代理绑定策略：绑定代理不可用/过期时执行 fail-closed 临时不可调度或切显式备用代理，禁止降级为宿主机直连；
  3. 收紧 OAuth `401` Token 刷新单飞互斥锁（防并发刷新打爆单次 `refresh_token`），加固 `429` 多格式重置时间解析夹紧与连续 `403` OpenAI Team（`teamID`）联动去重熔断。
- **交付门禁**：四层轮换亲和、跨号指纹零泄漏、代理 fail-closed 与 Team 联动熔断专项 `-race` 测试全绿。

#### WS-5：历史 Bug 全量属性测试化（Rapid PBT 状态机扩编）
- **独占文件范围**：新建独立测试文件 `backend/internal/service/pbt_state_machines_test.go`、`backend/internal/service/pbt_rotation_and_risk_test.go`（不触碰业务实现文件，零冲突）。
- **任务**：在现有 9 组 PBT 之上，将已修复的历史 Bug 提炼为 **8 组 `pgregory.net/rapid` 全称属性与 `rapid.StateMachine` 测试**：
  1. `PBT-M1`：支付-连续部分退款-超时重试-Stripe 拒付-推广返利冲红随机交错状态机；
  2. `PBT-M2`：WS/SSE 多轮对话槽位分配、Reader Panic 恢复（`cad3805f1`/`a70cfcdc2`）与中途断连强制落账状态机；
  3. `PBT-M3`：通道定价 × Standard `0.6x` / Fast `1.2x` × 峰谷倍率 × ServiceTier × 长上下文 × MiniMax M4 effort（`ec333013a`）单调性与非负属性；
  4. `PBT-R1`：轮换冷却零穿透（`429/403/overload/temp_unschedulable` 窗口内命中率恒为 `0`）+ 单请求 Failover 无重复选号 + 同号重试预算精确（`9f8b77a34`）；
  5. `PBT-R2`：四层 Sticky 亲和命中与目标号熔断安全降级（含 `DisableStickyEscape` 锁死语义）；
  6. `PBT-K1`：任意多跳 Failover（混合 `off/device/session/full` 与 Spark 影子号）出站指纹与 Header 100% 归属当前 `account.ID`（跨号泄漏率 = `0`）；
  7. `PBT-K2`：`Retry-After` / `try again in` / `resets in` 任意畸形输入、`NaN`、`±Inf`、负数、超大值解析安全夹紧永不溢出/panic；
  8. `PBT-K3`：`CyberPolicyUserAllowlist` 在随机 DB 故障/恢复序列下快照不丢失且白名单用户永不触发本地封禁副作用。
- **交付门禁**：`go test -race -run "TestPBT_|TestPhase" ./internal/...` 100% 通过。

#### WS-6：隐式不变量形式化证明与反例库扩编（TLA+ 7 → 15 模型）
- **独占文件范围**：`backend/formal/tla/**`、`.github/workflows/backend-ci.yml`（仅 TLA+ 门禁步）。
- **任务**：在现有 7 个 TLA+ 模型基础上新增 **8 个 TLA+ 规约 + `reachability.mjs` 穷举状态空间验证 + 至少 3 个新旧协议反例自动证伪**：
  1. `WSSlotAndInflightConservation.tla`（WS 多轮异常/断连下槽位与在途预留守恒归零）；
  2. `OAuthRefreshSingleflight.tla`（并发 401 单次轮换 `refresh_token` 单飞互斥 + 无锁令牌雪崩反例）；
  3. `PricingAtFreezeAtomicity.tla`（跨峰谷切换时刻准入与结算冻结同一 `pricingAt`）；
  4. `RedisEpochCacheMonotonicity.tla`（epoch 递增防旧回源复活旧余额）；
  5. `UsageBatchDurabilityOnShutdown.tla`（微批落库停机/满队列零丢账）；
  6. `AccountRotationCooldownZeroLeak.tla`（并发熔断写入、快照同步与选号交错下冷却号零穿透 + 无版本戳覆盖写复活反例）；
  7. `FailoverFingerprintAndProxyIsolation.tla`（多跳切号指纹归属一致 + 绑定代理 fail-closed 零直连泄漏 + 未清 context 串号反例）；
  8. `TeamLinkedCircuitBreaker.tla`（同 `teamID` 连续 403 联动保护与去重无死锁）。
- **交付门禁**：`node backend/formal/tla/reachability.mjs` 15 个模型 0 违例 + >=5 个反例证伪全绿。

---

### Wave 2：删掉一半代码库 + 十条极限工程准则主战役（目标净减 `>= 365k LOC` / `-50%+`，Wave 1 合入并验收通过后 4 路零冲突并行启动）

#### WS-3A：存储层 4 批脱 Ent 并物理删除 `backend/ent/`（净减 `-270,411 LOC` · 对应准则 #1 / #2 / #4 / #7）
- **独占文件范围**：`backend/internal/repository/**`、`backend/ent/**`。
- **任务**（“整块删掉 27 万行 ORM 代码生成器，换最土但快 10–100 倍的静态预编译 SQL + `rows.Scan` 直扫结构体”）：按 4 个独立可回滚小批次将 39 张表从 Ent 迁至静态 SQL（每批双轨契约测试绿灯后再切下一批）：
  - 批次 1（最热 4 表）：`account`、`account_group`、`group`、`proxy`；
  - 批次 2（资金与鉴权 7 表）：`user`、`api_key`、`payment_order`、`payment_audit_log`、`payment_provider_instance`、`subscription_plan`、`user_subscription`；
  - 批次 3（计费与营销 8 表）：`usage_log`、`redeem_code`、`promo_code`、`promo_code_usage`、`idempotency_record`、`user_platform_quota`、`setting`、`security_secret`；
  - 批次 4（剩余运维辅助表）：全部迁完后物理删除 `backend/ent/`（270,411 行）与 `entgo.io/ent` 依赖。

#### WS-3B：网关与风控去内部重复样板 + 全渠道代理咽喉收口 + 上游 `Wei-Shaw/sub2api` 最新 P0/P1 商业修复合入（对应准则 #1 / #2 / #5 + 上游兼容铁律）
- **独占文件范围**：`backend/internal/service/{openai,gateway,antigravity,gemini,grok,claude,content_moderation,sse_reader_panic}*.go`、`backend/internal/securityaudit/**`、`frontend/src/**`。
- **【刚性禁令：100% 保存商业逻辑与上游文件拓扑】**：
  - **严禁删除任何商业功能、商业路由或前端任何业务视图**（支付/订阅/兑换码/优惠码/返利/渠道/模型广场/批量生图/视频/音频/插件/运维报表等必须 100% 完好保留，严守港澳内地与全球双定位豁免）；
  - **严禁大面积重命名或拆毁上游 `Wei-Shaw/sub2api` 核心文件名**，仅在既有文件拓扑内抽离重复辅助函数、死分支与冗余内部封装，确保后续 `git merge upstream` 低冲突兼容！
- **任务**：
  1. 在不破坏上游文件拓扑与对外签名的前提下，抽离 `openai*.go`、`gateway*.go`、`content_moderation*.go`、`frontend/src/` 内部重复样板代码（顺手移除 `openai_gateway_request_body.go` 的 `MoeForge/moego/ojson` 引用并将 4 个 `openai_ws_*_test.go` 切至 `coder/websocket`）；
  2. **Principal Engineer 全渠道代理咽喉收口**：将非 OpenAI 渠道（`antigravity*.go`、`gemini*.go`、`grok*.go`、`claude`）遗留的 `if account.ProxyID != nil && account.Proxy != nil` 软回退统一收口至 `Account.ResolveBoundProxyURL()`，全平台绑定代理 100% fail-closed；
  3. **同步吸收上游 `Wei-Shaw/sub2api`（`v0.2.28` 之后刚曝出）的 6 项商业/漏账/崩溃缺陷修复**：
     - **上游 `PR #9300`（`Issue #9280` 续，P0 进程防崩）**：为其余 13 处裸奔的异步 `bufio.Scanner` SSE reader goroutines（`antigravity_gateway_*`、`gateway_anthropic_passthrough.go`、`gateway_upstream_response.go`、`openai_gateway_chat_completions.go`、`openai_gateway_messages*.go`）统一补齐 `sse_reader_panic.go` panic 恢复，杜绝单请求 panic 炸毁整机进程；
     - **上游 `PR #9309`（`Issue #9270 / #9273`，P0 防 0 元白嫖漏账）**：Gemini 流式响应上游提前断流/超时但已观测到 `usage` 时必须按实计费落账（配合 `WS-3D` `gemini_v1beta_handler.go`），杜绝“已输出正文却 0 元无记录”；
     - **上游 `PR #9302`（`Issue #9288`，P1 商业定价展示准确）**：修复 `frontend/src/components/modelPlaza/PlazaModelPricingTable.vue` 漏处理 `BILLING_MODE_VIDEO` 将**按秒计费视频模型误标为“按次”**的商业公示 Bug（含中英 i18n 与 Vitest 单测）；
     - **上游 `PR #9304`（`Issue #9303`，P1 防静默升档烧成本）**：修复 `gemini_compat_thinking.go` `geminiThinkingLevelFor` 硬编码 `medium` 白名单，改为仅 `major==3 && minor==0 && !isFlash` 升 `high`，确保 Gemini 3.1+ / Gemini 4 保留 `medium` 不白烧 Token；
     - **上游 `PR #9301`（`Issue #9290`）& `PR #9276`**：自定义 Responses `base_url` 保留 `reasoning.content[]` 防 400；Responses 流无终帧结束时送入账号错误策略（`temp_unschedulable_rules`）防坏号滞留候选池。

#### WS-3C：二期黑盒第三方库剥离与纯标准库重写（对应准则 #1 / #8）
- **独占文件范围**：`backend/go.mod`、`backend/go.sum`、`backend/internal/pkg/ttlcache/**`（新建 ~120 行 stdlib 分片 TTL Map），以及仅涉及以下 5 个库替换的局部调用点（`api_key_auth_cache_impl.go`、`api_key_service.go`、`subscription_service.go`、`user_group_rate_resolver.go`、`ops_ws_handler.go` + 4 个 WS 测试、`internal/config/viper/viper.go`、`openai_gateway_request_body.go` 的 `ojson` 分支）。
- **任务**（在 WS-1 已剥离 `go-zero`/`otp`/`pond/v2`/`spf13/viper` `-87` 模块基础上，再清 5 个黑盒库）：
  1. 用 ~120 行确定性标准库分片 `sync.RWMutex` + 惰性 TTL Map 同时替换 **`dgraph-io/ristretto`**（彻底消灭 TinyLFU 异步 `Set()` 并发静默丢键隐患与后台 goroutine）与 **`patrickmn/go-cache`**；
  2. 将 `ops_ws_handler.go` 及 4 个测试统一至仓库既有 `coder/websocket`，物理移除重复 WS 库 **`gorilla/websocket`**；
  3. 用 ~100 行标准库 `reflect` 解码器替换 `internal/config/viper/viper.go` 仅存的 **`mitchellh/mapstructure`**；
  4. 移除 `openai_gateway_request_body.go` 单点引入的外部 alpha 依赖 **`MoeForge/moego v0.1.0-alpha.1`**，统一回归确定性字节切片补丁路径。

#### WS-3D：凌晨 3 点 P0 五分钟定因日志 + 零文档防呆报错 + 线上 5 大静默算错角落死测（对应准则 #3 / #6 / #9 / #10）
- **独占文件范围**：`backend/internal/pkg/logger/**`、`backend/internal/pkg/apidiag/**`、`backend/internal/handler/` 入站参数校验与错误构造辅助函数、`backend/internal/service/pbt_silent_accounting_corners_test.go`（新建）。
- **任务**：
  1. **准则 #6（凌晨 3 点 P0 5 分钟定因）**：清理选号/转发/计费/落库路径上丢失上下文的 `logger.LegacyPrintf` 裸字符串，统一收敛为结构化 `zap` 单行 `DecisionTrace`（必含 `request_id`、`user_id`、`api_key_id`、`group_id`、`account_id`、`proxy_id`、`selection_layer`、`failover_hop`、`upstream_req_id`、`billing_mode`、`actual_cost`、`reject_code`），凭单条 `request_id` 即可还原完整链路；
  2. **准则 #10（假设调用方不看文档，第一步直接暴露错误用法）**：在 **100% 保持** OpenAI (`error.{message,type,param,code}`)、Anthropic 与 `/api/v1/client/*` 三字段错误结构兼容的前提下，于 Handler 入站第一步做零歧义校验——把笼统的 `"Invalid request"` 升级为明确指出**非法字段 `param`、收到值、合法枚举/区间与修复提示**（覆盖：跨端点混传 `/v1/responses` 与 `/v1/chat/completions` 专属字段、纯生图模型误传不兼容参数、非法 `reasoning_effort`、低于 `$5 USD` 充值请求等）；
  3. **准则 #3 & #9（线上最易偷偷算错的 5 个角落 + 并发/抖动/极端输入死测）**：在 `pbt_silent_accounting_corners_test.go` 用 Rapid 状态机 + 并发竞态重点猎杀并锁死 5 个静默算错角落：
     - **角落 1**：SSE/WS/Gemini 原生流（含 `gemini_v1beta_handler.go` 上游 `PR #9309` 提前断流/超时但已观测到 `usage`）中途断连或半截 `response.failed` 时，已发生 `input_tokens`/`output_tokens`/生图张数按实计费不归零（消灭 `Issue #9270 / #9273` 0 元白嫖无记录漏洞）；
     - **角落 2**：跨峰谷整点切换或并发改价时，准入预留与终态结算冻结同一价卡/倍率，零余额漂移；同时校验第三方支付过期后迟到已付回调（`Issue #9257` 同类场景）必落审计/对账保护绝不静默吞钱无痕；
     - **角落 3**：`/v1/responses` 文本 + 生图 + `web_search`（`item.done` 与 `response.completed` 双事件重复携带同一 `call_id`）混合流幂等计费，不漏张数、不双扣搜索费；
     - **角落 4**：多跳 Failover 跨不同倍率账号/Spark 影子号/Priority 请求被上游静默降级回显 `service_tier: default` 时，严格按最终成交跳与回显档位计费，绝不按请求侧高档位误扣；
     - **角落 5**：微批落库满队列背压 + `SIGTERM` 优雅停机 + 重复 `(request_id, api_key_id)` 并发冲撞下，账单落库与余额扣减严格 1:1 守恒（零双扣、零漏账）。

---

### Wave 3：生产实战 P0/P1 稳定性与安全加固战役（2026-12-09 按精确 git diff 差集重组为 3 路零冲突并行 + 最小 7 文件 post-`w3a` 尾包）

- **已合入 `pro-main`（`5ea27eb8e`）**：
  - `WS-4C`（`a5ae36aff`）：前端跨境大额支付防风控引导（`stripeGuidance.ts` + 243 PBT）+ `HomeView`/`CustomPageView` `iframe` 去 `allow-same-origin`。
  - `WS-4A2`（`0282b5320`）：`TLA+` 第 16 模型 `BillingActivityOrphanLock.tla`（246 状态 0 违例）+ 8 步孤儿锁最短反例 + `∀T` 有限强停反例族（16/16 模型、20 反例、13 突变全绿）。
  - `WS-4A1`（`a61a8208f`）：迁移 `262` 删除无用 GIN 索引 + `internal/migrationcontract` 全局 41 处 `ON CONFLICT` 静态契约测试 + compose `stop_grace_period: 120s`。
  - `WS-4B1`（`5ea27eb8e`）：前端 `verifyCodeSend.ts` 唯一语义入口（收敛 6 类发码点 + `∀400..599` 规约）+ 3 处真实误判修复（`PendingOAuthCreateAccountForm`/`StripePaymentInline`/`RedeemView`）+ TOTP 倒计时去重。

- **与 `w3a` 精确零冲突、立即可并行的 3 条 Go 切片（基于 `5ea27eb8e`）**：
  1. **`WS-4A3`（`w4a3-ops-ws-grok-safety`）**：`ops_repo.go`（`buildOpsSystemLogsWhere` 裸列 B-tree 索引恢复）、`pkg/openai/constants.go`（`gpt-6-astra` 拦截 `none`/`minimal`）+ `openai_ws_*`（每轮 effort 拦截 + `ctxkey.Model` + 断连/pipelining 落账 + SSRF）+ `openai_gateway_response_handling.go`（3 处共享 OAuth 安全审查详情剥离绕过堵漏）+ `handler/service/grok_audio.go`（drain ctx 主动优雅关闭 Grok realtime WS 长会话）。
  2. **`WS-4B2`（`w4b2-stripe-param-guard`）**：`payment/provider/stripe*.go`（净化 `receipt_email` + `metadata.{userId,orderId}` + 1,000+ PBT + Webhook 无 Oracle/归档保护）、`handler/param_guard*.go`（源库行为对齐回调：仅拒非字符串语法错，恢复未知 effort 透传与 `/v1/responses` 放行）、`handler/ops_error_logger*.go`（归类校验）。
  3. **`WS-4B3`（`w4b3-alert-backup`）**：`service/ops_alert_evaluator_service*.go`（低流量门槛 `request_count >= 20 || error_count >= 5` + `0–7 req/min` 回归 + LLM 延迟 P95 `45s`/P99 `75s` + 单点可用 `<=1 && reset_credits_available==0 && 周耗>=50%` 预警）、`service/backup_{archive,service,retention}*.go`（NUL/体积上限/后量子 `age` 头/时间窗口保留；不动 `repository/backup_pg_dumper.go`）。

- **真正与 `w3a` 重叠的最小尾包 `WS-4D-post-w3a`（仅 7 文件，`w3a` 合入后立起）**：
  1. `cmd/server/{main.go,wire.go,wire_gen.go}`（`SIGUSR1` 排空 + 挂载 `4A3` Grok WS 关闭钩子 + `SERVER_SHUTDOWN_TIMEOUT_SECONDS` `90s` `[5,300]` 防溢出 PBT + `provideCleanup` `20s` 顺序排空）。
  2. `internal/repository/idempotency_repo.go`（`TryReclaim` `expires_at <= now` + `ExtendProcessingLock` 单调推进 + 并发 PBT）。
  3. `internal/service/payment_order.go` + `internal/handler/payment_handler.go`（`checkDailyLimit` `decimal` 计入未过期 `PENDING` + PBT；移除 `payment_handler.go:289` 抢跑拦截内聚回 `payment_order.go`）。
  4. `migrations/261_*.sql` + `internal/service/payment_fulfillment.go`（单列 `(order_id)` 双部分唯一索引 + `ON CONFLICT (order_id)` 原子成对落地 + `migrationcontract` 绿）。

- **强制监控门禁（2026-12-09 新增）**：
  - 任何单切片变更超 50 文件必须按「生产代码+单测绿」切首个可合入里程碑，禁止把真实外部环境集成测试调优长期捆绑阻塞主干合入。
  - Orca 定时巡检自动化 `e0d90d18-cd3c-48da-b40d-c64f7bc10160` 每 20 分钟通过只读前置脚本 `scripts/watchdog-precheck.sh` 巡检：任一 dev worktree 超 35 分钟无新 commit、脏文件 ≥80、或主工作树偏离 `pro-main`/出现已跟踪脏改动即自动唤醒介入；同一切片停滞超 60 分钟将 Item #5 置为 `needs-you` 升级通知主人。

---

### Wave 4：7 个未上线平台串行逐个彻底瘦身（Owner 拍板方案 A，于 `WS-3A` + Wave 3 全绿合入 `pro-main` 后串行执行）

- **批准删除清单（共 7 个未上线平台，按独立性从强到弱串行逐个删除，严禁并行改共享 `switch` 文件）**：
  1. `ollama_cloud`
  2. `opencode_go`
  3. `cn_provider`（含国产余额/额度巡检服务与路由）
  4. `deepseek` / `kimi` / `zhipu` / `minimax`（国产 OpenAI 兼容上游分支、常量、测试与前端文案）
- **明确保留平台（红线，严禁误触）**：`openai`、`anthropic`（Claude）、`gemini`、`vertex`、`antigravity`、`grok` / `xai`、`kiro`、`typesafe`、`command_code`、`cline`、`composite`。
- **强制执行契约（每删 1 个平台必过全部 4 门）**：
  1. **删前基线冻结**：锁定保留平台的 `/v1/models`、路由调度、`0.6x`/`1.2x` 计费、准入与退款屏障、后台账号/分组接口回归基线；
  2. **端到端干净清零**：每个平台同步移除后端 `service`/`handler`/`repository`/`wire`、前端页面/组件/i18n 与对应测试，跑通 `go build ./... && go vet ./...`、`make test-unit`、`go test -tags=integration -run "^$" ./...` 与前端 `vue-tsc` / `pnpm build` / `vitest`；
  3. **数据兼容 fail-closed**：不删库表与历史迁移；读到已下线平台残留记录一律按不可调度（fail-closed）安全跳过，严禁 panic；
  4. **上游合流文档落盘**：在 `docs/removed-platforms.md` 记录全部删除文件、路由与共享分支点，方便后续合并上游 `Wei-Shaw/sub2api` 时对照。

---

## 四、 规划者全程监督与阶段验收协议

1. **禁止大爆炸合入**：`多并行开发者` 先启动 **Wave 1（WS-1 / WS-2 / WS-4 / WS-5 / WS-6）** 并行执行；Wave 1 全部经本监督者验收通过并合入基线后，再启动 **Wave 2（WS-3A / WS-3B / WS-3C / WS-3D 四路正交并行）**。
2. **强制回传的 5 项实证（缺一不可，无实证退回重做）**：
   - `git diff --stat`（核验文件边界无越界、净减行数真实、双定位与商业契约未受损）；
   - `go build ./cmd/server && go vet ./...` 原始通过输出；
   - `go test -race` 目标包与全量 Rapid PBT 原始通过输出；
   - 同机 `-benchmem` 优化前后对比数据；
   - `node backend/formal/tla/reachability.mjs` 全模型 0 违例与反例证伪输出。
3. **独立复核（Adversarial Supervision）**：每收到一批完成汇报，`规划者和监督者` 将独立只读审查实际 Git Diff、商业/轮换/风控边界与测试真实性（严查跳过测试、弱化断言、mock 假测或硬编码跑分），发现任何隐患立即精准打回修复。
