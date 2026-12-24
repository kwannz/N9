# N9-Harness（lixeo/N9）项目说明

> 本文档说明本仓库与上游 N9 的关系、在原始 N9 基础上所做的主要改动与调整，以及上游同步来源与方式。
> 截至 2026-12-24，对应应用版本 `0.4.0`，`main` 为 `5cee3542`。

## 1. 仓库关系与上游来源

| 角色             | 地址 / 标识                                                 | 说明                                                                |
| ---------------- | ----------------------------------------------------------- | ------------------------------------------------------------------- |
| 上游原版 N9      | `https://github.com/kwannz/N9`（git remote `upstream`）     | 只读跟踪：仅 fetch，push 已禁用                                     |
| 本仓库（增强版） | `https://github.com/lixeo/N9`（git remote `origin`）        | 团队维护的 N9-Harness，默认分支 `main`                              |
| 能力迁移来源     | `https://github.com/lixeo/orca-custom`（`dev/integration`） | Rooms / Bot / 群聊编排 / dispatch 等改造的来源；`gemini-tasks` 暂缓 |

- **上游同步基线**：`v0.4.0`（`2699c534c3f6bfb2c00e205db89f072f4b01ce2a`）；此前基线为 `v0.3.6`（`370e5fdf364de1c23e7d3abd6dd673588695f04b`）。
- 两次同步均以整包合并进入 `main`，保留上游提交历史。
- 上游 tag 可能领先 `upstream/main` 分支；同步时优先合并最新 release tag。
- `upstream` 远端只读，所有改动只进入 `origin`（`lixeo/N9`）。

### 同步上游的命令

```sh
git fetch origin upstream --prune --tags
git tag --sort=-v:refname | head -n 5
git log --oneline -5 upstream/main
git merge --no-ff vX.Y.Z
```

同步时需要重点复核的 fork 相交文件：

- `apps/server/src/persistence/ForkMigrations.ts`（保留上游懒加载清单，并追加 fork 的 F001–F030 条目）
- `apps/server/src/rooms/RoomService.ts`、`apps/server/src/rooms/RoomMemberService.ts`、`apps/server/src/rooms/round/`
- `apps/server/src/bots/BotService.ts`、`apps/server/src/bots/BotTemplateService.ts`
- `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts`
- `apps/server/src/mcp/WorktreeMcpService.ts`
- `apps/server/src/provider/agentContextBudget.json`
- `packages/provider-n9/src/extension/harnessExtensions.generated.ts`

## 2. 在原始 N9 基础上的主要改动

### 2.1 Rooms 与 Bot 模板/实例隔离

- BotTemplate 是可复用、带版本号的模板；Room 添加成员时从模板实例化隔离的 `RoomMemberInstance`（独立身份、会话、记忆与生命周期），模板变更不会静默影响已运行的成员。
- 一个 Room 只绑定一个项目（`rooms.project_binding = 'project'|'legacy'`，单个 `room_folders` 挂载与真实 `host_thread_id`），在项目工作区内运行；旧版 0/多文件夹/无宿主线程房间保留为只读历史，可通过 `rooms.bindProject` 绑定。
- 成员实例支持本 Room 覆盖：显示名、`runtimeModeLimit`、`Allow MCP tools`、项目访问范围（不能排除房间绑定项目，也不能扩大房间权限）；有效权限取成员设置、房间上限、host thread 当前模式与组织 managed policy 上限中最严格者，并在运行时策略求值点（`RoomAccessPolicy`、`ThreadAccessPolicyPort`、`RuntimePolicy`/Orchestrator ceiling refusal、启动对账器）统一执行，阻止成员通过 ChatView 或直接 `thread.runtime-mode.set` 超过 host thread 当前模式。房间权限上限在新建房间未显式指定时默认 **Full access**；成员/模板权限提升时向仍停留在旧有效权限的活跃成员线程派发 `thread.runtime-mode.set`，只读或 scratch 文件夹线程保持 **Supervised**，不覆盖用户手选的其他模式。Web 的房间创建与编排上限选择器会用 `runtimeModeDenial` 禁用管理策略不允许的选项，成员编辑器提示会计入房间上限、管理策略与 host thread 当前模式并对相同上限去重说明。启动对账器与 host 降级同步都覆盖活跃成员线程及 `room_dispatch_attempts` worker 线程；host 降级时先停止不支持 in-session 切换的活跃运行，待 run 结束后自动补齐夹紧；host 投影缺失或已删除时按 `approval-required` fail-closed。启动对账器同样叠加组织 `managedPolicy.limits.maxRuntimeMode` 与 host thread 当前模式，无法取得组织上限时记录回退。
- 模板默认软删、移出成员 tombstone；移除跨群全局 `bots.admin` 开关，改为 Room 级目录/能力授权；移出成员前中断在途 provider run。
- 移除了仓库内 `n9-bots/` 个人样例目录，不再在运行期自动导入。

### 2.2 独立 Bot 一等实体与生命周期（F026）

- 新增 `bots` 表（`bot:<uuid>` 实体）、`bot_memory_notes`、`bot_threads`，并通过 `room_member_instances.source_bot_id` 关联到来源 Bot。
- 新增 `BotService` 与 12 个 `bots.*` RPC（`list`、`get`、`listNotes`、`create`、`update`、`remove`、`restore`、`upgrade`、`addNote`、`removeNote`、`sendMessage`、`rotateSession`），以及 `rooms.addBotMember`；权限沿用 `providers:manage`。
- 每个 Bot 拥有独立主会话、独立线程与共享记忆笔记；provider 输入注入 `n9-bot-context`，`bot_memory_notes` 与房间本地 notes 按分区合并。Bot 可作为成员加入 Room，且与模板实例保持隔离。
- Web 端提供 Bot 会话窗口、发送消息与 notes 管理界面，并补齐 zh / zh-Hant 文案。

### 2.3 Bot 创建入口去重与表单体验（2026-12）

- 侧栏顶部 `Add bot` 为唯一主创建入口并常驻可见（非空态显示 `+` 按钮，受 `providers:manage` 门控）；房间页重复的 `Create Bot` 按钮与本地创建对话框挂载已移除。
- `Bot templates` 入口从侧栏底部移至 N9 Bots 页面头部并携带当前 `env`，保留 `/bot-templates` 的 `?env` / `?new=1` 深链行为。
- 新建 Bot 默认「自定义」模式：名称（文本，必填 trim）、人设（文本）、默认模型（环境/解析默认/首个可用模型选择器）、默认权限/审批模式（含 managed policy 与 provider 兼容性禁用原因）、Allow MCP tools（Allowed / Blocked）；支持「保存为模板」及本地大小写不敏感重名预检、本地化冲突兜底提示。
- 模板编辑对话框复用 `BotSpecFields` / `botSpecDraft`，隐藏 Avatar / Allowed tools / Skills 但保留编辑前旧值；提交中锁定全部交互控件并守卫 Escape / X / 遮罩关闭。
- 新增契约 `BotCreateInput` 的 `{ templateId }` / `{ spec }` 互斥 union 与 `{ kind: "bot_snapshot" }` 隐藏模板来源；隐藏快照不进入模板列表、`rooms.listBots`、`@` 提及、`rooms.summon`、`rooms.addMember` / `rooms.updateBot` / `rooms.instantiateMember`。
- 上游特性（如 approve-stop-asking、computer-use、v0.4.0 ForkMigrations 懒加载清单）在同步时保留。

### 2.4 Room–项目默认绑定（F028，M3/M4）

- F028 迁移新增 `rooms.project_binding`（`project` / `legacy`）并回填 `room_human_utterances.thread_id`；仅单挂载、有真实宿主线程、所有未移除成员授权包含该项目且无 active scratch/异项目成员线程的旧房间归为 `project`，其余保持 `legacy`。
- 创建/召唤/从 Bot 线程创建房间必须绑定活动且未归档的项目并写入真实宿主线程；`rooms.addFolder` / `rooms.removeFolder` 统一拒绝，改由 `rooms.bindProject`（需停止且无活跃 dispatch/成员运行，幂等 `commandId`；旧 pending/openAsks/openTells 与活跃 round 在绑定事务内原子清空/取消并按代际隔离，旧队列不会在恢复或重启后派发）绑定旧版房间。
- 旧版房间历史保持可读，但新发言、直接成员线程 turn/run、成员增删改与升级、编排/项目访问变更、恢复、定时任务（目标创建/修改被拒或运行跳过）、心跳与状态帖等写路径被拒绝并给出绑定提示（仅 pins/notes 元数据保留可写）；access policy / RuntimePolicyV2 / round / dispatch / MCP 均对 legacy 拒绝或跳过；旧合成宿主消息仍显示为不可打开。Web 与 Mobile/Nitro 房间页均对 legacy 禁用成员移除、Resume、composer/编排编辑并显示绑定提示；定时任务房间选择器过滤 legacy 房间，zero-folder legacy 任务保存不再调用 `ensureScratchProject`。
- 项目归档与 scratch “No project” 均不可作为创建/绑定目标，且被房间引用的项目禁止删除（含强制删除）；`ManagedProjectFolders.isScratchProject` 在探测或项目读取失败时 fail-closed，RoomService 对 scratch 检测缺失或失败拒绝创建/绑定；Web/Mobile 新建房间表单与 Context 面板按单项目访问权限工作并过滤 scratch，Web 提供旧版房间绑定对话框（保留目标项目既有只读 access）。
- 成员项目访问不能排除绑定项目；`MemberSessionView` 忽略不在成员活动线程集合中的外来 `thread` 路由参数，但接受唤醒刚返回并显式记录（短 TTL）的线程 ID（即使房间刷新尚未完成）。

### 2.5 Agent 模型适配（2026-12）

- Bot 模板、Bot 实体与房间成员实例统一从 `ServerProvider[]`、`settings.providerInstances` 与 `providerModelPreferences` 派生模型选项，保留 `slug`、`aliases`、`options` 与 `capabilities`，过滤隐藏、legacy、非文本及纯图像模型（`hiddenModels` 对自定义模型豁免）；项目级启用的自定义实例在 `projectId=null` 的选择器中仍可见。
- 模板/Bot/成员的创建、更新、克隆、summon 与成员添加等全部写入路径均由服务端统一校验并规范化 alias 为 advertised slug（兼容大小写与裸 `n9-harness/` 前缀），保留 options；旧模型未变更时，无关编辑不触发拒绝；校验上下文缺失时 fail-closed。
- 新宿主、成员及独立线程使用 effective defaultModel；Bot/成员默认模型或推理等级变更时，仅对规范化后仍等于旧 effective defaultModel 的活跃线程派发 `thread.model-selection.set`，跳过已删除线程并记录读取/派发失败；忙碌、停止、归档或 legacy 房间的待同步选择会持久化，并在 run terminal / 下次投递前 / resume / unarchive / bindProject 时补偿派发，且绝不覆盖用户手选的不同模型。
- 成员添加（模板实例化与加入已有 Bot）和成员设置均可选择底层 Agent（provider instance + model）及推理等级（`ModelSelection.options` 中的 reasoning/effort 选项），支持跟随模板/Bot 当前有效默认（含 Bot 级 override 与 options）或显式覆盖；显式 Room 级 override 在后续 Bot 更新/升级中保留，Bot 改名不覆盖自定义成员显示名，并处理房间内重名冲突。
- 新增 `rooms.wakeMember` RPC（`{ roomId, memberId, commandId? }`）及 `ROOM_ACTIONS`、WS 方法表、contracts RPC、client-runtime 命令与权限接线；仅允许 project-bound、未归档、未停止、非 group_engine 房间的 active bot 成员，复用已有活跃线程或按目录/只读规则与 room/host/org bounds 创建线程，再派发一次固定唤醒 turn（wake 提示/marker 不进入公共时间线，助手回复仍可出现在公共时间线；不计 handoff），`commandId` 先预留回执并支持跨房间/并发幂等重试。
- Web 成员会话页头部与左侧展开成员行提供 **Wake** 按钮，未开始/空闲/完成/失败可用，其余状态（工作、停滞、等待关注、排队、归档、legacy、group_engine、无权限）禁用并显示本地化原因；UI 每次唤醒生成并传递 `commandId`，失败重试复用同一 `commandId`。

## 4. Fork 迁移账本（F001–F030）

- 迁移目录：`apps/server/src/persistence/ForkMigrations/`，独立账本表 `fork_sql_migrations`，由 `apps/server/src/persistence/ForkMigrations.ts` 懒加载执行。
- F001–F015：fork 账本基线、本地问题与 Rooms/RoomContext、动态工作流、摘要/置顶/索引、文件夹/管理员 Bot、归档、定时任务、成员心跳、帖子等。
- F016–F018、F026：Bot 模板、RoomMemberInstances 与零目录、群聊轮次 Wave 1、独立 Bot 生命周期（`bots`、`bot_memory_notes`、`bot_threads`、`room_member_instances.source_bot_id`）。
- F019–F021：ContextHub（SQLite/FTS5、SSOT CAS、大文本指针 TTL/GC、skill 索引与来源）。
- F022：删除 `_legacy_*` 旧表。
- F023–F025：RoomDispatch 台账、升级与 live 归一化。
- F027：重建 `orchestration_v2_projection_threads_active_shell_idx`，在 `project_id` 后补入 `deleted_at`、`archived_at` 谓词列，使 `listOlderSettledThreads` 的旧线程分页与计数查询保持覆盖索引读取。
- F028：新增 `rooms.project_binding`（`project`/`legacy`，默认 `legacy`）并回填单挂载、真实宿主线程、成员授权含该项目且无 active scratch/异项目线程的房间为 `project`；新增 `room_human_utterances.thread_id` 并回填旧宿主线程引用。
- F029：对 `rooms.runtime_mode_ceiling = 'approval-required'` 且存在活跃 bot 成员 raw `runtimeModeLimit` 更高的房间，将房间上限提升到该最大 raw 值（上限 `full-access`），并把仍停留在旧有效权限（`approval-required`）的活跃成员线程提升到 `min(raw, 房间上限, host thread 当前模式, 组织 managedPolicy.limits.maxRuntimeMode)`；遵守 archived/legacy/只读挂载/read-only/scratch/host 守卫；同步投影与 v2 事件 payload；幂等可重跑。迁移入口支持显式 `managedMaxRuntimeMode` 输入，缺失时由启动对账器读取 `ServerSettings.managedPolicy` 兜底并记录。
- F030：新增 `room_member_instances.display_name_source`（`bot`/`custom`，按 Bot 改名与自动后缀规则回填）、`room_member_pending_model_sync`（含 `room_id`/`instance_id` 作用域并从 `room_instance_threads` 回填）与 `room_delivered_entries`（投递幂等标记及成员索引）；Bot 成员既有 `overrides_json` 原样保留，无法区分来源的等值 override 保守视为 Room 覆盖，`baseline_json` 物化为 Bot 当前有效基线。
- 归档/legacy 房间的 Bot 向下夹紧由 Orchestrator 策略安全放行（仅允许非提升的 `thread.runtime-mode-updated`），`rooms.unarchive` / `rooms.bindProject` 完成后补一次成员线程同步，避免陈旧高位模式残留。
- 上游主账本保持不动；fork 迁移文件按需 import，启动时自动执行。

## 4. 关键代码位置

- `apps/server/src/persistence/ForkMigrations.ts` 与 `ForkMigrations/F001…F030`
- `apps/server/src/rooms/`（含 `round/`）
- `apps/server/src/bots/`（`BotService.ts`、`BotTemplateService.ts`）
- `apps/server/src/contextHub/`、`apps/server/src/dispatch/`
- `packages/contracts/src/`（`bot.ts`、`botTemplate.ts`、`roomAccess.ts`、`rpc.ts`）
- `packages/client-runtime/src/state/`
- `apps/web/src/components/rooms/`、`apps/web/src/components/sidebar/`、`apps/web/src/components/CommandPalette.tsx`
- 文档：`docs/user/rooms.md`、`docs/user/bot-templates.md`

## 5. 验证与构建命令

```sh
pnpm install --frozen-lockfile
pnpm run check          # 全量静态门禁（建议独立/远程环境）
pnpm run check:changed
pnpm fmt:check
pnpm knip:check
pnpm run i18n:check
node scripts/build-pi-extension.ts --check
pnpm --filter @n9tools/web build
pnpm build
pnpm run dist:desktop:linux   # 需要 libsecret-1 头文件（PKG_CONFIG_PATH）
```

## 6. 已知边界与后续事项

- `orca-custom` 的 `gemini-tasks` 迁移暂缓，保留扩展位。
- Mobile（`apps/mobile`、`apps/mobile-nitro`）暂无 Bot 创建入口与模板编辑体验对齐，仅读取服务端过滤后的列表。
- 隐藏 `bot_snapshot` 模板不出现在模板列表、`rooms.listBots`、`@` 提及、`rooms.summon`、`rooms.addMember` / `rooms.updateBot`、`rooms.instantiateMember`；但 Bot 对象仍暴露 `templateId`，按已知 `templateId` 直查的 `botTemplates.get` / `getVersion` / `listVersions` / `exportDirectory` 端点尚未额外收紧（非阻断残余）。
- 独立 AppImage 未签名、未配置更新源。
