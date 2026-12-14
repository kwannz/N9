# pro-sub2api 规划与监督档案

- **仓库路径**：`/Volumes/ROG ESD-S1C Media/pro-sub2api`（`repoId: 59c6e161-e6ee-43bf-bab2-9def4771ee34`，分支 `pro-main`，基线 `a2c27ea65`）
- **协作分工（2026-12-07 Owner 指令）**：
  - `规划者和监督者`（本 Bot，Item #5）：只做只读代码审计、输出无写冲突的分阶段并行规划与形式化验收门槛，并对每一阶段产出进行独立监督审查（绝不自行启动 Orca workers）。
  - `多并行开发者`（Peer Bot，Item #4）：按规划者的切片以 `/swarm` / 并行 workers 模式落地编码、测试与基准跑分，完成后汇报给规划者验收。
- **核心商业与风控不可破红线**：
  1. 地区双定位豁免：首页/`/pricing/` 面向港澳与内地直连推广，`frontend/public/legal/terms.html` 与 `llms.txt` 面向全球用户，严禁合并或删除任一侧。
  2. 支付与余额：单笔最低充值 `$5 USD`（`$5–$200` 单笔 / `$500` 日限），30 天未使用实付余额退款（排除 `bonus_amount` 与 `app_beta_credit`），Stripe 确定性退款幂等键，拒付冻结与推广返利按比例冲红。
  3. 定价与协议契约：Standard `0.6x` / Fast `1.2x` 双分组、`channel_model_pricing` 通道定价、长上下文与 Priority 倍率，`/api/v1/client/*` 三字段错误契约（`docs/noexp-client/` 唯一事实源）。
  4. API 轮换与防风控：四层选号（`previous_response_id` → `guardian_parent` → `session_hash` → `load_balance`），Codex 指纹四档收敛与跨号 Failover 零串号，订阅号绑定代理 IP fail-closed 防直连泄漏，OAuth 刷新单飞锁，429/403 Team 联动熔断，风控白名单 `CyberPolicyUserAllowlist` 故障保持与仅审计不误封。
  5. **商业全量保全与上游 `Wei-Shaw/sub2api` 合流兼容铁律（2026-12-08 Owner 指令）**：
     - **严禁借瘦身之名删除任何商业功能/表/路由/前端业务视图**：39 张数据表（含 ~20 张 NOEXP 商业表）、Stripe/Alipay/WeChatPay/Airwallex/易支付、订阅套餐、兑换码/优惠码、推广返利、渠道与通道级模型定价、模型广场（文本/生图按张/视频按秒 `BILLING_MODE_VIDEO`/音频/搜索）、批量生图、`/admin/plugins`、`/api/v1/client/*` 与全部管理后台/用户端业务页面必须 100% 保留。
     - **持续跟踪并保持上游 `https://github.com/Wei-Shaw/sub2api/issues` 与 `https://github.com/Wei-Shaw/sub2api/pulls` 兼容**：代码删半核心减量取自物理删除生成的 `backend/ent/`（270,411 LOC）及消除函数内重复样板代码；严禁大面积重命名或拆毁上游核心网关/前端视图文件路径，确保后续 `merge upstream sub2api` 低冲突平滑演进，并主动吸收上游最新商业/漏账/稳定性 PR 并固化为 PBT。
  6. **源库逻辑零漂移、仅做代码层等价替换铁律（2026-12-08 Owner 再次强调）**：
     - 外部可观测语义（HTTP 路由、入站参数放行/透传集、业务错误码与 `metadata`、计费公式、选号顺序、OAuth 与风控状态机、DB 表结构与列语义）必须与 `sub2api` 源库 100% 一致，**只改底层代码实现，绝不改源库业务逻辑**。
     - 脱 Ent 换静态 SQL 时必须 100% 保持原 Ent 隐式不变量：Schema `.Default(...)` 零值补齐、`SoftDeleteMixin` 全查询/JOIN `deleted_at IS NULL` 与软删行为、`credentialstore.Protector` 加解密、`AfterAccountCommit` 事务提交后调度缓存/outbox 回调、`translatePersistenceError` 错误映射逐项等价。
     - 入站诊断增强不得拦截源库原本透传的合法/扩展请求（如自定义 `base_url` / 第三方模型的扩展 `reasoning_effort` 字符串，或改变 `payment_order.go` 的 `PAYMENT_DISABLED` 校验顺序与 `INVALID_AMOUNT` + `metadata.{min,max}` 错误码契约）。
  7. **Wave 4 平台裁剪范围拍板（2026-12-08 Owner 确认方案 A，7 平台均未上线）**：
     - **批准删除（7 个，按独立性串行逐个删除）**：`ollama_cloud`、`opencode_go`、`cn_provider`、`deepseek`、`kimi`、`zhipu`、`minimax`。
     - **明确保留（严禁误删）**：`openai`、`anthropic`、`gemini`、`vertex`、`antigravity`、`grok`/`xai`、`kiro`、`typesafe`、`command_code`、`cline`、`composite`。
     - **数据与兼容性红线**：不删库表历史数据与迁移历史，读到已下线平台残留记录按不可调度（fail-closed）处理；在 `docs/` 落盘完整删除清单以利后续上游合并对照；严格排在 `WS-3A` 与 Wave 3（`WS-4A`/`WS-4B`）合入 `pro-main` 后执行。
