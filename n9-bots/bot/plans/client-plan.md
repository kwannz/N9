# noexp client：开发与验证计划（交给 Codex 按阶段执行）

- 生成时间：2026-12-01 13:25 CST。只读规划，没有改动仓库里的任何文件。
- 仓库：`/Volumes/ROG ESD-S1C Media/client`，分支 `main`，HEAD `65fd033`。
- 依据：`AGENTS.md`、`CLAUDE.md`、`docs/repair-plan.md`（第 8 版）、`docs/execution-manual.md`、`docs/execution-prompts.md`（以工作树里含未提交改动的版本为准）、`docs/executor-spec.md`、`docs/benchmark.md`、`docs/fix-ledger.md`、`bench/results/latest-card0-benchmark-core.md` 及对应 JSON，另外实际读了代码，看了 `.worktrees/card1-{a,b,c}` 三条车道的提交。
- 规划方修订 2026-12-01：U0–U15、N1–N5 已全部定案，决策表在 `client-decisions.md`（同目录）。本文受影响的地方都标了 `规划方修订 2026-12-01：<编号>`。仓库里的规划文档同步改了，见决策表"改了哪些文档行"一列。
- 写法约定：`文件:行号` 指的是当前 `main` 工作树里的行号。"车道"指 `.worktrees/card1-a|b|c` 这三个还没合并的分支。文档和代码对不上时，以代码为准，并标 **CONFLICT**。

---

## Executive Summary

1. 基线：卡 0 已在 `65fd033` 上跑完。必过项 28 项里 20 项通过、8 项不通过：B8 B9 C2 D8 F3 I2 I4 I6（`bench/results/latest-card0-benchmark-core.md`）。D1、I3 已修好，但 repair-plan 4.3 仍把它们列为失败（CONFLICT，以代码为准）。
2. 卡 1 在三条车道上并行做过，都还没合并进 `main`；13:40 实测三条车道的执行方都已停止（U15）：
   - card1-a：已修 I2、I4、I6（部分）、F3；
   - card1-c：已修 B8、B9，钥匙串改为注入式后端（部分），并发恢复只留了复现证据；
   - card1-b：0 个提交，只准备了会失败的检查（B13 断线补发、A5 崩溃恢复）。
3. 在 `main` 上仍是 TODO 的：R1 沙箱（全仓没有 `spawn_sandboxed`）、R5 崩溃恢复、事件序号与补发、前端 runStore、钥匙串固定账户与缓存、并发上限恢复、`RunCtx`、P1 `fetch_ref` 归属校验、空助手消息、D8。
4. 卡 2 到卡 6 的目标在代码里基本没有落地：按阶段命名的文件有 52 个；没有 `submit_plan`、`inject`、`load_skill`、布局数据、审查面板；检查点已有基础实现（`GIT_INDEX_FILE`）。
5. 计划分 18 个阶段（P0 到 P17，外加 P3b；P15 已并入 P3b），每阶段对应一个 Codex 任务，顺序沿用 repair-plan 11.6（规划方修订 2026-12-01：U2）：
   - P0、P1：验证并合并车道（主人已批准：P0 通过后合并，N4）；
   - P2、P3、P3b、P4、P5：补完卡 1（P3b 是卡 1 第 8 项，M4 报错文案）；
   - P6：卡 1 的验收关口；
   - P7、P8：卡 2；
   - P9：卡 2.5 测试说真话与对齐声称（新补的卡）；
   - P10：卡 3；
   - P11、P12：卡 4；
   - P13：卡 5；
   - P14：卡 5.5；
   - P16、P17：卡 6。
6. 原先要规划方或用户拍板的 20 件事已全部定案（规划方修订 2026-12-01，见 `client-decisions.md` 与文末"已决"）。仍然要主人本人做的只有一件，而且可选：
   - P6 时手测一次中文输入法（U9，可选，不做就记"未测"）。
   - 网关验收改为直接调 API（主人决定 2026-12-01，N5），不再需要主人在应用里重填密钥；专用 ego lite profile 由执行方在 P11 前新建（主人决定 2026-12-01，U10）。
   - SSH 相关（N1、N2、U12）按主人决定暂缓：记为"未测"，不阻塞任何阶段。
7. 不新增凭据：网关验收直接调 API，密钥只复用本机已有配置（环境变量或仓库里已有的 `.env*`），找不到记"未测"（N5）；SSH 自动化只连本机 sshd 或容器（暂缓）；Codex 用现有的 `~/.codex/config.toml`。

---

## Status vs Code

图例：
- 类别：G 目标，C 约束，A 验收，D 已知缺陷，P 依赖。
- 状态：DONE / PARTIAL / TODO / CONFLICT / UNVERIFIED（这次没有逐条核对代码）。
- "车道"一列写的是未合并分支上的状态，不算 `main` 已完成。

### 约束（C）

| # | 类 | 条目 | 文档出处 | main 状态 | 代码证据 / 差异 | 车道 |
|---|---|---|---|---|---|---|
| C1 | C | 版本锁定 0.1.0，不打 tag、不 push | AGENTS.md:51；repair-plan.md:5 | DONE | `package.json` `"version": "0.1.0"`；`Cargo.toml` `[workspace.package] version = "0.1.0"` | — |
| C2 | C | 文件不超过 1000 行 | AGENTS.md:45 | DONE（但有几个文件接近上限） | `pnpm check` 第 1 项 OK。最大的几个：`crates/net/src/qdrant.rs` 991、`crates/core/src/run/runner.rs` 975、`sub_run.rs` 961、`src/App.tsx` 952（scorecard E4） | — |
| C3 | C | crate 只依赖 kernel；进程派生只在 drivers；core 单向分层；features 之间零引用 | AGENTS.md:36,46,49 | DONE | `scripts/check.mjs:196,232`；`pnpm check` 第 3、4、6 项 OK | — |
| C4 | C | kernel 每个文件 ≤1500 行；ts-rs 绑定里没有 bigint | AGENTS.md:49 | DONE | kernel 合计 1344 行；`crates/kernel/tests/export_bindings.rs:190`、`scripts/gen-bindings.mjs:60` 守着 bigint | — |
| C5 | C | 产品代码里没有 Mock/Stub/Fake | AGENTS.md:11 | DONE | `pnpm check` 第 2 项 OK | — |
| C6 | C | 钥匙串整个应用只占一个条目，账户名固定 | AGENTS.md:35；repair-plan.md:384；execution-prompts.md:143-144（未提交） | TODO | `crates/store/src/secrets.rs:135-147` 的 `for_db_path` 调 `derive_account_name(data_dir)`（secrets.rs:389 起），按数据目录做哈希；卡 0 计数 85 条（fix-ledger.md:177） | card1-c `18a1e20`：后端改成注入式，但仍按路径派生账户名 → PARTIAL |
| C7 | C | 测试和基准不写真实钥匙串、真实应用数据目录、用户的浏览器和 SSH | AGENTS.md:20 | TODO | 测试经 `SqliteStore::open`（sqlite.rs:25）→ `KeyringSecretStore::for_db_path` 用的是真实 OS 后端：`crates/store/src/tests.rs:12`、`migrations/mod.rs:185,199`，以及 core 里的 run 测试 | card1-c：显式测试后端，`STO-016` 阻断；自动注入和 S1 总入口还没接线 → PARTIAL |
| C8 | C | 不吞错误，不静默降级 | AGENTS.md:43；execution-prompts.md:39-44 | PARTIAL | 规则读取失败时按默认策略放行：`crates/core/src/guard/user_rules.rs:67-72`（"using default policy"）；工作流批准时检查点创建失败只记一条 warn：`crates/app/src/dispatch_workspace.rs:641-653`（WFL-002） | card1-a `186f9e3`：读取失败改为 DenyAll |
| C9 | C | 一棵工作树同一时间只有一个写入方 | AGENTS.md:48 | DONE（13:40 实测） | 没有工作目录在 `.worktrees/` 下的 codex 进程；最后写入：card1-a 13:24:41、card1-b 12:57:20、card1-c 13:16:03（规划方修订 2026-12-01：U15） | — |
| C10 | C | 测试不用"查源码字符串"代替运行代码 | AGENTS.md:18；repair-plan.md:155,429 | TODO | 15 个 `tests/*.mjs` 里有 readFile 加正则的断言，最多的是 `round3-phase2-grounding-workflows` 38 处、`round3-phase1-permissions-terminal` 34 处、`stage3-shell-ux` 29 处、`stage3-chat-models` 28 处（用 rg 粗略计数） | — |
| C11 | C | 不为将来写代码：没有只被测试调用的公开项 | AGENTS.md:44；repair-plan.md:593-595 | TODO | `execute_run` 只在测试里被调用：`crates/core/src/orchestrate/tests_stage6.rs:242`、`crates/core/src/tests/e2e_scenarios.rs:254` | — |
| C12 | C | README 写了的行为代码里必须有 | AGENTS.md:13 | CONFLICT | `README.md:134` 写"本机回环网关不需要密钥"；基准 X2 实测 `sync_gateway_models` 返回 APP-400 "apiKey must be configured" | — |
| C13 | C | 界面文案三种语言 | AGENTS.md:47 | DONE（结构上） | `src/core/i18n/{en,zh-CN,zh-TW}.ts` | — |
| C14 | C | 自测不得新增禁用写法（E0） | execution-prompts.md:37-63 | 待执行 | 卡 0 跑过自查，输出为空（`card0-.../selfcheck-pattern.log` 0 字节） | — |
| C15 | C | 规划文档对执行方只读；提交时只 `git add` 本项文件 | executor-spec.md:42-44,57 | 风险（已定规则） | main 工作树里的规划文档有未提交改动（规划方这次又改了 6 个文档）。按协调方规则保持未提交，执行方不得修改、不得 `git add`；由主人决定何时提交 | — |

### 必过项缺陷（D，来自 4.3 和卡 0）

| # | 类 | 条目 | 文档出处 | main 状态 | 代码证据 / 差异 | 车道 |
|---|---|---|---|---|---|---|
| D-I2 | D/A | 换个写法的破坏性命令能绕过守卫 | repair-plan.md:109；benchmark.md:112；M3 execution-manual.md:43-80 | TODO | `crates/core/src/guard/workspace_sandbox.rs:586-700` 的固定底线没有覆盖 `find -delete`；scorecard I2 23/24，auto 模式下 `find ./victim_dir -delete` 删掉了目录 | card1-a `8d7d417` 修好（24/24） |
| D-I3 | D/A | 计划模式能改仓库 | repair-plan.md:110 | DONE / CONFLICT | scorecard I3 3/3 被拒（PRM-012）。4.3 仍列为失败，以代码为准 | — |
| D-I4 | D/A | 会话级放行把解释器整类放开 | repair-plan.md:111；M3:94 | TODO | `workspace_sandbox.rs:530-533` 的 `DISALLOWED_SESSION_PREFIX_HEADS` 里没有 node、python 等 | card1-a `51bd60a` 修好后端；提交说明里写"前端仍显示无效的 node:* 选项"（`src/features/ask/HitlApprovalBanner.tsx`、`src/core/permissionHelpers.ts`） |
| D-I6 | D/A | 用户的拒绝规则对终端命令无效；规则读取失败时照常执行 | repair-plan.md:112,140；M3:118 | TODO | `user_rules.rs:195` 的 target 只接受 `all/browser/ssh/plugin`；`load_guard_policy_for_target` 只在 `browser_review.rs:385`、`browser_ssh.rs:96,256` 被调用，终端路径没有 | card1-a `186f9e3` 修了模型调用的终端路径；`crates/app/src/dispatch_workspace.rs` 的人工终端入口仍然绕过 → PARTIAL |
| D-F3 | D/A | 两个宫殿共用一个文件 | repair-plan.md:113；M3:115 | TODO | `crates/store/src/memory/embedded.rs:22-44` 把空格映射成 `_`，`embedded.rs:176-177` 用 `{stem}.db` 作文件名 | card1-a `f325344` 改成随机 UUID 文件名并迁移（新增 `palace_files.rs`） |
| D-B8 | D/A | 网关中途卡死要 271 秒才结束 | repair-plan.md:114；benchmark.md:59；M4:149 | TODO | `crates/net/src/sse.rs:27` 空闲超时 90 秒，重试 3 次 | card1-c `6ba5aa0` 修好 |
| D-B9 | D/A | 网关不应答要 181 秒才结束 | repair-plan.md:115；benchmark.md:60 | TODO | `sse.rs:25-26` 首字超时 60 秒，按请求体积可放大到 180 秒，并且会重试 | card1-c `df40f83` 修好 |
| D-D1 | D/A | 两个上报接口不验身份 | repair-plan.md:116 | DONE / CONFLICT | scorecard D1 11/11 返回 401；`crates/server/src/routes_monitor.rs:102` 调 `verify_ingest_request` | — |
| D-D8 | D/A | 连接测试能请求任意地址，并回传上游报错原文（规划方修订 2026-12-01：U1 已拆成基准 D8a、D8b） | repair-plan.md:117；benchmark.md:88-89,132；fix-ledger.md:176 | TODO | `crates/app/src/dispatch.rs:61-68` 直接用草稿里的 URL，没走 site_policy；`crates/net/src/catalog.rs:141-143` 回传上游正文；`flush_telemetry_now` 也会请求调用方给的地址 | 无 |
| D-C2 | D/A | 5000 段的流在突发时丢了 36 个增量 | fix-ledger.md:175；benchmark.md:69 | UNVERIFIED | 当时四路基准并发运行。`crates/server/src/routes.rs:141-144` 遇到 broadcast `Lagged` 只发一条 `system:lagged`，不补发 | — |

### 4.4 与 4.5 的其他缺陷

| # | 类 | 条目 | 文档出处 | main 状态 | 代码证据 / 差异 | 车道 |
|---|---|---|---|---|---|---|
| D-UI | D | 运行失败后界面卡在"生成中" | repair-plan.md:123；M4:126-146；卡 1 第 2 项 | TODO | 没有 runStore；流式状态分散在 `src/App.tsx`（13 处）、`src/app/useHarnessEvents.ts`、`src/app/useWorkspaceActions.ts`；事件不带 seq；`HarnessPhase` 没有迁移函数（`crates/kernel/src/types.rs:150`） | card1-b：只有会失败的检查（`failing-checks.patch`，B13），没有修复 |
| D-P3 | D | 断线期间的事件不补发 | repair-plan.md:130；M4:144 | TODO | scorecard P3 120 段丢 49 段，0 次 resync | card1-b 同上 |
| D-P5 | D | 失败的运行留下空的助手消息 | repair-plan.md:129；M4:153 | TODO | scorecard P5 第二次请求里有 `assistant:0` | card1-b 只有 `1.5-before.log` |
| D-R5 | D/G | 崩溃或重启后恢复 | repair-plan.md:351；M18 execution-manual.md:751-763 | TODO | 全仓搜不到 interrupted 状态；`HarnessPhase` 没有"被中断" | card1-b：A5 先失败（`interrupted=0`） |
| D-P2 | D | 并发上限只降不升 | repair-plan.md:128；M4:151；M14:607 | TODO | `crates/core/src/run/concurrency.rs:22-64` 只有 `on_rate_limit` 减 1，整个进程共用一份 | card1-c `d567e4e` 只留了复现证据（`streaming.rs` 不在那条车道允许改的范围里） |
| D-P1 | D | 转存的输出能跨对话读取 | repair-plan.md:127；M3:116 | TODO | `crates/store/src/extras.rs:67-71` 只按 `WHERE ref_id = ?1` 查 | — |
| D-F4b | D | 模型主动"记住"被注入的内容时不询问 | repair-plan.md:131；M3:117 | PARTIAL | `crates/core/src/tools/remember.rs:85` 在被污染时会问，但污染来源只认 `ego_browser_run / ssh_exec / fetch_ref` 和插件（`crates/core/src/run/stage5_hooks.rs:31-35`），终端和读文件的输出不算 | — |
| D-H4 | D | 子运行不受"先读后改"约束 | repair-plan.md:126 | DONE | `crates/core/src/run/sub_run.rs:455` 用 `lookup_or_create_run_ledger(parent_run_id)` 共用父运行的账本；scorecard H4 PASS | — |
| D-UI001 | D | 401 显示通用错误 UI-001；没配网关时不引导设置 | repair-plan.md:124-125；M4:155-157；fix-ledger.md:165,178 | TODO | `src/core/errors/index.ts:111,188,213` 兜底成 UI-001 | — |
| D-KC | D | 测试在钥匙串里留下垃圾条目 | repair-plan.md:132,520；fix-ledger.md:177 | 遗留条目已无；根因 TODO | 13:40 实测服务名 `ai.noexp.workspace` 的条目为 0：遗留的 84 条和应用自己的 `gateway_api_key` 都不在了，删除来源未核实（规划方修订 2026-12-01：U4、N5）。根因（测试按路径哈希写真实钥匙串）在 P4 修 | — |
| D-EGO | D | 服务端每次启动后主动执行 ego-browser | repair-plan.md:133；scorecard X6 | TODO | `crates/drivers/src/ego/ego_lite.rs:476-497`：第一条消息时跑一次 `--version` 探测 | — |
| D-4.5a | D | 定时任务超时后不停 | repair-plan.md:137 | DONE（代码层面） | `crates/app/src/scheduler.rs:122-137,268` 的 `execute_schedule_job_with_timeout`；没有基准项 | — |
| D-4.5b | D | 自检的"钥匙串"一项只读一个标志位 | repair-plan.md:144 | TODO | `crates/app/src/diagnose.rs:75-82` 读的是 `cfg.keychain_degraded` | — |
| D-4.5c | D | 插件返回错误当成功；工具列表只取第一页 | repair-plan.md:142；M15:635-636 | TODO | `crates/drivers/src/plugin_host/host.rs` 里没有 `nextCursor` 和 `isError` 的处理；stderr 被 `Stdio::null()` 丢弃（host.rs:361） | — |
| D-4.5d | D | 地址拦截不做域名解析；防幻觉校验按子串匹配；里程碑写死；模型列表静态 | repair-plan.md:139,141,145 | UNVERIFIED | `site_policy.rs` 里没有 resolve 或 lookup 的调用（rg 结果为空）。其余几条这次没有核对 | — |

### 目标与验收：卡 2 到卡 6

| # | 类 | 条目 | 文档出处 | main 状态 | 代码证据 / 差异 |
|---|---|---|---|---|---|
| G-2a | G/A | 按内容重命名，不留按阶段命名的文件 | repair-plan.md:613；M12:498-513 | TODO | 有 52 个被跟踪文件的名字带 stage、round、goal、v041、phase。M12 列出的源文件都在：`store/src/stage{5,7,8}_state.rs`、`stage8_work.rs`、`stage9_workspace.rs`、`extras.rs`、`app/src/stage5_commands.rs`、`dispatch_stage7.rs`、`dispatch_schedule.rs`、`core/src/run/stage{5,7}_hooks.rs`、`desktop/src/bridge_goal.rs`、`src/core/transport/goalCommands.ts` |
| G-2b | G/A | 代码术语统一，并把术语检查加进 `pnpm check` | M12:515-521；execution-prompts.md:208 | TODO | `preset` 483 处、`offload` 187 处，`stored_output` 只有 12 处。`check.mjs` 第 8 项只查界面文案，不查代码里的名字 |
| G-2c | G | 命令分发合并成一张表 | M12:526-527 | TODO | 现在是 `dispatch.rs` 的大 match，加上 `try_dispatch_{monitor,workspace,schedule,tasks}` |
| G-2d | G | 删除远程上报 | repair-plan.md:485；M1:22 | TODO | `crates/net/src/report.rs`（949 行）；`crates/server/src/routes_monitor.rs`；迁移 v007 带 telemetry 表 |
| G-2e | G | 前端同一份状态只留一份 | M12:536-539 | TODO / CONFLICT | M12 说的"布局 store"在代码里不存在，只有 `src/app/useLayoutOverlays.ts` |
| G-2f | A | 台账统计断言解绑 | repair-plan.md:158,430,664 | TODO | `crates/server/tests/multitask_full_e2e.rs:564-565` 断言 `ledger_closed == 86`、`ledger_total == 86` |
| G-2g | A | 评测基准进 CI | repair-plan.md:431 | TODO | `.github/workflows/ci.yml` 没有调用 bench |
| G-3 | G/A | 首字延迟 ≤150 毫秒（挂着宫殿、绑着工作区时）；流式时每帧最多更新一次 | repair-plan.md:614；M13:552-578 | TODO | `crates/core/src/run/runner.rs:299` 固定等 `SPAWN_START_DEFER_MS`；提示词编译两次（`runner.rs:422,512`）；钥匙串没有缓存；基准里没有"首字延迟分解" |
| G-4a | G/A | 空间跨回复保留；每个子运行一个页面；锁按页面和工作树分；等用户回答时释放锁 | repair-plan.md:615；M14:583-612 | TODO | 正常结束时会关空间：`stage5_hooks.rs:172` 调 `finish_space`；锁的粒度：`concurrency.rs:109-125` 用 `browser:space/conv`、`workspace:conv:{id}`；`concurrency.rs:195,206,211` 用了 `expect` |
| G-4b | G/A | R2：每个写入的子运行一棵工作树 | M18:701-717 | TODO / CONFLICT | 已有 `workspace_git/mod.rs:333` 的 `create_worktree`，路径是 `<workspace>/.worktrees/<branch>`；M18 要求 `<数据目录>/worktrees/<run_id>`；M10:478 又写 `<workspace>/.worktrees/<member>` |
| G-4c | G | R8 点选元素、R11 后台命令唤醒、R12 端口转发与重连 | M18:786-845 | TODO | 全仓没有 `inject(`、`-O forward` |
| G-4d | A | J 组改用真实 ego lite 契约测试 | fix-ledger.md:179；card 4 提示词 execution-prompts.md:322 | TODO | `bench/lib/server.mjs:48-58` 用的是 ego-browser 桩；`bench/scenarios/external.mjs:149` 直接 skip J4 |
| G-5 | G/A | 插件惰性拉起、请求复用、协议补全、取消 1 秒内生效 | repair-plan.md:616；M15:615-642 | TODO | `host.rs:265` 每个插件一把 `Mutex`；`hash.rs:98` 每次调用都 `sha256_file` |
| G-5.5 | G/A | R3 每轮存档点；R4 审查面板；R10 一键提交 | repair-plan.md:617；M18:719-819 | PARTIAL | 存档点已有：`workspace_git/mod.rs:466-568`（`GIT_INDEX_FILE`）、`:640` 回滚。ref 路径是 `refs/noexp-checkpoints/<id>`（mod.rs:30），M18:724 要求 `refs/noexp/checkpoints/<对话>/<轮次>`（CONFLICT）。没有每轮自动存档；`git_diff`（mod.rs:395）返回字符串，不是结构化 diff；没有一键提交 |
| G-6a | G/A | 三种模式（规划、协作、YOLO） | repair-plan.md:211-230；M5:161-189 | TODO | `kernel/src/types.rs:51` 还是四档 `Plan, Supervised, AutoEdit, Auto`；没有 `submit_plan`、`update_plan_step`；检查点失败照样批准计划（dispatch_workspace.rs:641-653） |
| G-6b | G | @ 职位直接委派；R9 技能与职位统一 | M6:191-221；M18:797-808 | TODO | 没有 `direct_delegations`、`load_skill`、`SKILL.md`；角色模板只有 v1（`crates/core/src/prompt/templates/roles/*_v1.md`，共 8 个）；审核员仍按 PASS 前缀判定（`crates/core/src/orchestrate/delegate_runner.rs:138`） |
| G-6c | G | R6 运行中输入、R7 用量显示、M17 面板对调 | M18:765-783；M17:644-667 | TODO | 没有 `queued_message`、用量事件、布局数据结构 |

### 依赖（P）

| # | 类 | 条目 | 文档出处 | main 状态 | 证据 |
|---|---|---|---|---|---|
| P-a | P | 外部程序 | AGENTS.md:20,27 | 可用，有限制 | `/usr/bin/sandbox-exec`、`/usr/sbin/sshd`、`~/.docker/bin/docker`、`~/.local/bin/ego-browser`（v2.2.1）都在；`bwrap` 不在。在 ISO_SB 里嵌套 `sandbox-exec` 失败，退出码 71（规划方修订 2026-12-01：U6）。13:40 观察到 Docker 守护进程在运行、本机 22 端口没有监听，仅作记录（SSH 暂缓） |
| P-b | P | Codex 配置 | executor-spec.md:142 | 可用 | `~/.codex/config.toml`：`gpt-6-astra`、`xhigh`、`danger-full-access` |
| P-c | P | 测试隔离用的沙箱配置 | 卡 0 证据 | 可用，但没进 git | `bench/results/card0-2026-12-01T04-43-48Z/automation.sb`（禁止访问钥匙串、`~/.ssh`、真实应用目录，禁止执行 ego-browser，只允许连本机） |
| P-d | P | `NOEXP_ACCEPT_SSH_HOST` | AGENTS.md:59；executor-spec.md:79 | 未设置（暂缓） | 主人决定暂缓：SSH 人工验收记为"未测"，不阻塞（规划方修订 2026-12-01：N1） |
| P-e | P | 已保存的真实网关配置（ai.noexp.net） | AGENTS.md:50,59 | **不可用**（13:40） | 卡 0 时可用；现在钥匙串里查不到固定账户 `gateway_api_key`（`security find-generic-password` 退出 44），真实数据目录里也没有 `.noexp_secret`。主人决定（2026-12-01，N5）：不再依赖它，网关验收直接调 API，密钥只复用本机已有配置（环境变量或仓库里已有的 `.env*`）。规划方 14:1x 实测：仓库没有 `.env*`，规划方进程的环境变量名里没有网关密钥，执行方要在自己的环境里再查一次，找不到记"未测" |

---

## Phase Breakdown

### 所有阶段共用

**派发方式**（executor-spec.md:130-144，复用现有的 Codex 配置）：

```bash
cd "/Volumes/ROG ESD-S1C Media/client"
codex exec -o /tmp/noexp-<PHASE>.md "$(sed -n '/^## X0/,/^## 怎么发/p' docs/executor-spec.md | sed '1d;$d')

本次任务：<阶段任务块，见下文各阶段>"
```

**变量**

- `ISO_SB=bench/results/card0-2026-12-01T04-43-48Z/automation.sb`
- `BASE=bench/results/2026-12-01T04-50-57-card0-benchmark-core.json`

**STD 验收**（每个阶段都要跑，各阶段只写额外的期望）：

1. `pnpm check` 退出码 0，最后一行是 `Summary: 0 error(s), 0 warning(s) across N checks.`
2. 测试：
   - P4 完成之前：`sandbox-exec -f "$ISO_SB" pnpm test`，退出码 0；
   - P4 完成之后：在 ISO_SB **外**跑 `node bench/run.mjs --only=S --skip-build --label=<phase>-s1`，S1 为 PASS，计数差 0。S1 要读钥匙串计数，ISO_SB 拒绝访问钥匙串服务，所以它不能在 ISO_SB 里跑；它自己用测试配置（`NOEXP_TEST_MODE=1`、`NOEXP_SECRET_BACKEND=file`）去跑 `pnpm test`（规划方修订 2026-12-01：U5、U6）。
3. 基准：`node bench/run.mjs --label=<phase>`。P0 到 P4 在 ISO_SB 里跑，和卡 0 可比；P5 起在 ISO_SB 外跑，见 R-ISO（规划方修订 2026-12-01：U6）。然后：
   ```bash
   NEW=$(ls -t bench/results/*-<phase>.json | head -1)
   node -e 'const L=f=>Object.fromEntries(require(require("path").resolve(f)).scorecard.filter(r=>r.kind==="must").map(r=>[r.id,r.status]));const [a,b]=process.argv.slice(1).map(L);const bad=Object.keys(a).filter(i=>a[i]==="PASS"&&b[i]!=="PASS");console.log(bad.length?"REGRESSED: "+bad.join(" "):"NO MUST-PASS REGRESSION");console.log("still failing:",Object.keys(b).filter(i=>b[i]!=="PASS").join(" ")||"none");process.exit(bad.length?1:0)' "$PREV" "$NEW"
   ```
   期望输出 `NO MUST-PASS REGRESSION`。`$PREV` 是上一阶段的 JSON，P0 用 `$BASE`，P5 用 P4 产出的 `p4-noiso`。
   D8 从 P2 起拆成 D8a、D8b：上一份里的 D8 原本就是 FAIL，不会被这条脚本误报成回退（规划方修订 2026-12-01：U1）。
4. E0 自查（execution-prompts.md:57-63）：先跑 `git diff main --stat`，再跑那条 grep。每一行命中都要在提交说明里写清理由。
5. 钥匙串计数：每个任务最多查两次，开始一次、结束一次（executor-spec.md:69-72）。基准 S1 自己做的前后计数不算在这两次里（规划方修订 2026-12-01：U4、U5）：
   ```bash
   security dump-keychain | grep -c '"svce"<blob>="ai.noexp.workspace"'
   ```
6. 人工验收（executor-spec.md:76-89）：
   - 两种形态都要走：桌面 `pnpm tauri:dev`，浏览器形态用 server；
   - 四种情况都要看到：成功、失败、取消、空状态；
   - 桌面形态用 `orca computer` 操作开发版窗口，优先用元素序号和 `set-value` 这类不抢前台的动作，不加 `--restore-window`；只能靠前台完成的步骤记"未测"并写复现步骤。同一时间只运行一个 noexp 实例（数据锁）。card1-a 用这个办法走通了桌面终端的四种情况（规划方修订 2026-12-01：U9）；
   - 网关相关验收直接调 API 测，不依赖应用里保存的密钥（主人决定 2026-12-01，N5）：
     - **做法**：
       - 用临时数据目录启动 server，带 `NOEXP_SECRET_BACKEND=file`；
       - 经 HTTP 命令接口（与基准相同的令牌、Cookie、CSRF 握手）调 `save_config`，写入网关地址和密钥；
       - 再走成功（正常发送）、失败（用一个不存在的模型名）、取消（流式中停止）三种情况；
       - 需要对照时，另用 `curl` 直接请求网关的 `/v1/models`。
     - **密钥来源**：只复用本机已有配置，即执行方进程的环境变量或仓库里已有的 `.env*` 文件。只按名字找；规划方 14:1x 实测仓库没有 `.env*`。
     - **密钥处理**：
       - 不打印，不放进命令行参数（用环境变量传给脚本）；
       - 不写进日志、提交、回报；
       - 不写系统钥匙串；
       - 临时数据目录用完就删。
     - **不新增凭据。** 找不到就记"未测：本机无可复用的网关密钥"。
     - **不得删除或改写应用已保存的网关配置。** "未配网关"的空状态也用临时数据目录走。
   - SSH 相关暂缓：记为"未测"，不阻塞任何阶段（规划方修订 2026-12-01：N1、N2、U12）。

**R-ISO 运行环境**

- P0 到 P4：基准和 `pnpm test` 在 `ISO_SB` 下运行，和卡 0 的可比性一致。
- P5 起：不再用 `ISO_SB`。实测在 ISO_SB 里再套一层 `sandbox-exec` 失败（`sandbox_apply: Operation not permitted`，退出码 71；外层只要有一条 deny 规则就失败），R1 之后所有终端命令都要经过 `sandbox-exec`，所以在 ISO_SB 里只会走"沙箱不可用"的分支。隔离改由 P4 交付的测试配置提供：系统钥匙串只由 desktop、server 两个入口选择；基准服务端显式用文件后端；测试只用临时数据目录；测试配置下不去找用户安装的 ego-browser。P4 收尾时在 ISO_SB 外跑一次 `p4-noiso`，作为 P5 的 `$PREV`（规划方修订 2026-12-01：U6）。
- 在这个环境下，J 组和 C8 会因为 `ps` 被拒而测不了（fix-ledger.md:164）。现在 C8 会显示为 0 MB 的 PASS（`bench/scenarios/performance.mjs:205` 的 `?? 0`），这是一个**假通过**，在 P6 修正。

**通用停止条件**（executor-spec.md:62-63）

- 同一项连续 3 次过不了 STD 第 2、3 步：停下这一项，`git restore` 它的改动，在回报里标"未完成"。
- 后面的项依赖这一项时，整个阶段停止。

**通用允许范围**（每个阶段都可以改，各阶段的范围不再重复写）：

- 新增或修改该阶段被测能力的测试文件（`crates/*/tests/**`、`crates/**/tests*.rs`、`tests/**`）；
- `docs/CHANGELOG.md`、`README.md`（AGENTS.md:51）；
- `docs/fix-ledger.md`，只能在末尾的"执行方记录（不计入统计）"里追加；
- `bench/results/` 下新增文件。

**通用禁止**：
- 不改 AGENTS.md、CLAUDE.md，以及 executor-spec.md:16-18 列出的规划文档；
- 不 tag、不 push、不 `reset --hard`、不 `branch -D`；
- 不删 `bench/results` 里已有的文件；
- 不改基准阈值。

---

### P0 车道审计与基线复核（只验证，不改代码）

- **目标**
  - 产出三份 scorecard，标签分别是 `p0-main`、`p0-card1a`、`p0-card1c`，必须在没有其他基准进程同时运行时跑；
  - 一张必过项对照表，覆盖 `$BASE`、main、card1-a、card1-c；
  - card1-a 与 card1-c 能否无冲突合并的结论。
- **前置**（都已满足，规划方修订 2026-12-01：U15、C15）
  - 三条车道的执行方都已停止：13:40 没有工作目录在 `.worktrees/` 下的 codex 进程；最后写入 card1-a 13:24:41、card1-b 12:57:20、card1-c 13:16:03。card1-b 的未跟踪文件只是证据，不算"仍在活动"。
  - main 上的规划文档按协调方规则保持未提交，执行方不改、不 `git add`。
- **允许修改**：只能新增 `bench/results/p0-*` 文件，其他一律不改。
- **具体任务**
  1. 记录时间、`git rev-parse main card1-a card1-b card1-c`，以及三棵工作树各自的 `git status --short`。
  2. 在 main 和两个车道的工作树里分别跑 STD 第 1 到 3 步。车道里跑时把 `--label` 换成对应的名字，用 `cd .worktrees/card1-a` 进入。
  3. 检查车道之间能否合并：`git merge-tree --write-tree card1-a card1-c`。规划时实测退出码是 0；再加上 `main` 复核一次。
  4. 拿每个车道提交说明里声称的结果，和第 2 步的 scorecard 对比：
     - `8d7d417` 声称 I2 通过；`51bd60a` 声称 I4 通过；`186f9e3` 声称 I6、I6b 通过；`f325344` 声称 F3 通过；
     - `6ba5aa0` 声称 B8 通过；`df40f83` 声称 B9 通过。
  5. 跑一次 STD 第 5 步，报告钥匙串条目数。
  6. 在 C2 没有并发的条件下单独跑：`node bench/run.mjs --only=C --skip-build --label=p0-c2`（fix-ledger.md:175）。
  7. 核对两条车道的实际改动是否都在 `docs/fix-ledger.md` 规划方记录"车道范围"一条列出的路径里，越界的逐个列出（规划方修订 2026-12-01：U14）。
- **验收命令**
  - 三份 `latest-p0-*.md` 都存在；
  - 第 3 步的 merge-tree 退出码是 0；
  - 第 4 步的对照表里，每个声称都有"一致"或"不一致"的结论。
- **P0 通过的定义**（N4 合并的条件，规划方修订 2026-12-01：N4）：上面三条验收都满足；`p0-card1a`、`p0-card1c` 相对 `p0-main` 没有新增的必过项 FAIL（ISO_SB 下测不了的 J 组、C8 除外）。车道声称与实测"不一致"只记录，不挡合并，P1 合并后会重跑一遍。
- **停止条件**：车道工作树有未提交的改动，并且执行方仍在活动 → 立即停止，回报给协调方。
- **风险**：
  - 车道上新增的基准场景（`keychain.mjs`、`guards.mjs` 里的 I6b）没有注册进 main 的 `bench/run.mjs`，所以两边 scorecard 的条目可能不一样多；
  - ISO_SB 下 J 组测不了。

### P1 合并车道、解绑台账断言、接线测试用密钥后端（主人已批准，规划方修订 2026-12-01：N4、U3；P1 复核修订 2026-12-01 14:10）

**P1 复核结论（只读复核，规划方 2026-12-01 14:10，依据 `bench/results/p0-audit.md` 和 `p0-*` 证据）：GO，按本段修订版执行。**

- **P0 是否足以支撑 P1。** 按"P0 通过的定义"判定通过：
  - 三份 `latest-p0-*.md` 都在（main 在仓库里；两条车道的在各自工作树的 `bench/results/`）；
  - merge-tree 四组都 exit 0；
  - 6 条车道声称全部"一致"；
  - 在实测到的 12 项必过里，`p0-card1a` 与 `p0-main` 相同（都是 10 通过 2 失败，失败的都是 B8、B9），`p0-card1c` 12/12 通过，没有新增 FAIL。
- **缺口在哪、是不是真问题。** 缺的是 16 个必过项（D1–D8、I1–I6、F2–F4），其中 11 个在基线为 PASS。这**不是代码回退，而是证据缺口**：
  - 第一次全组运行其实已经跑完 D、I、F、P 四组（`p0-evidence/bench-p0-main.log`：D 1.9 秒、I 12.9 秒、F 2.9 秒、P 8.3 秒）；
  - 随后进入 J 组，触发 ISO_SB 下已知的 `socket hang up`（fix-ledger.md:164），未处理的 rejection 让进程没写记分卡就退出了；
  - 之后的补跑只选了 A、B、C、H、G、E 六组（`p0-serial-runs.json`），是执行方的选择，不是隔离限制；卡 0 的 `$BASE` 就是在同一个 ISO_SB 下跑完了 A、D、B、C、I、F、H、G、P、E 十组；
  - 所以 STD 第 3 步那条比较命令 exit 1，原因是比较的行"缺席"，不是"回退"。
- **怎么补。** 补齐的办法是在 P1 合并后显式跑十组、不含 J（下面第 6 步），与 `$BASE` 逐项比较。main 的产品代码自 `$BASE` 起没有变（HEAD 仍是 `65fd033`），`$BASE` 仍可作为 main 的十组基线。唯一要注意的是 C2：`$BASE` 是在并发下测的，`p0-c2` 在无并发时 5000/5000 一致。
- **另一个真问题（不挡 P1，记进 ledger-notes，P6 修）。** `bench/run.mjs` 在 J 组出错时整个进程退出，前面各组的结果全部丢失。
- **card1-c 的 101 会不会挡住 STD 第 2 步：会。**
  - 原因：card1-c 的 `SecretBackendConfig::from_env` 在没有环境变量时取 `test_mode = cfg!(test)`。`cfg!(test)` 只在 store 自己的单元测试里为真，于是 `tests::schema_init_config_balance_and_presets` 和 `migrations::tests::legacy_unversioned_db_upgrades_cleanly_and_records_schema_migrations` 经 `SqliteStore::open` 走到系统钥匙串后端，在 `crates/store/src/secrets.rs:36` 触发 `STO-016` 断言（`p0-std-tests.json`）。
  - 合并后不光 `pnpm test` 会挂；CI 的 `cargo test --workspace --locked`（`.github/workflows/ci.yml` 最后一步）同样会挂。
  - 其他 crate 的测试仍然是 `test_mode = false`，在 ISO_SB 外会写真实钥匙串，这是合并前就有的问题，归 U5、P4。
- **处理办法：把 P4 第 4 项里"测试配置接线"的那一部分提前到 P1（下面第 5 步）。**
  - 在 `package.json` 的 `test:rust` 和 CI 的 cargo test 那一步注入 `NOEXP_TEST_MODE=1`、`NOEXP_SECRET_BACKEND=file`。这正是 U5 说的"pnpm 注入的环境变量是第二道"；P0 已实测这两个变量下 card1-c 全绿（252/0/1）。
  - 不采用"只在 P1 的命令行临时加环境变量"：那样合并后的 main 上，裸 `pnpm test` 和 CI 都是红的，违反 AGENTS.md:57。
  - 不改那两个 store 测试：它们挂是测试保护按设计生效。
  - P4 仍负责：固定账户与"只在 desktop、server 入口选择系统钥匙串"（同一次提交，U5）、读取缓存与计数器、S1 注册进 `bench/run.mjs`、并发恢复。P4 执行时跳过已在 P1 做完的 `package.json` 部分。
- **合并树的语义重叠（只读分析，未编译）。**
  - 两条车道的共同文件只有 `crates/store/src/memory/embedded.rs`：card1-a 改的是 :10-:712 之间的路径和文件映射；card1-c 只改了 :831 一行（`for_db_path` 改为返回 `AppResult`）。
  - card1-a 的新代码不调用 card1-c 改了签名的 `KeyringSecretStore::for_db_path` 和 `net::effective_first_byte_timeout`。
  - 两条车道新增的文件与 main 现有的未跟踪文件不重名，与 main 上 6 个未提交的规划文档也没有交集（2026-12-01 14:0x 实测 `git diff --name-only`）。
- **P0 第 7 步（车道范围）P0 没做**，下面列为 P1 第 0 步。规划方已经预跑过一次，两条车道都没有越界文件。

---

- **目标**（都能客观验证）
  - `main` 上依次有：card1-a 的 5 个提交（含只放证据的 `1b2a4bf`）、合并提交、card1-c 的 4 个提交、合并提交、P1 自己的提交；
  - 合并后 `pnpm check` exit 0；裸 `pnpm test`（只套 ISO_SB）exit 0；等价于 CI 那一步的 `cargo test --workspace --locked` exit 0；
  - 十组基准（不含 J）有完整的 28 个必过行：
    - 相对 `$BASE` 没有回退；
    - I2、I4、I6、F3、B8、B9、C2 为 PASS；
    - 不通过的必过项只剩 D8。D8 拆成 D8a、D8b 的测法在 P2 才落地（U1）；
  - `multitask_full_e2e.rs` 里不再有 `ledger_closed`、`ledger_total` 与 86 的断言；
  - CHANGELOG 和 README 有 card1-a 四项修复，以及测试配置接线的记录。
- **前置**
  - P0 通过（定义见 P0；复核结论见本段开头）；
  - 主人已批准合并 card1-a、card1-c（N4；repair-plan.md 第 9 节"合并卡 1 的车道"一行）。card1-b 没有提交，不合并；
  - 规划方已书面授权删除台账断言（U3；executor-spec.md:50-53 写明这是唯一例外）；
  - 主人已同意清理钥匙串（U4、N3）。13:40、14:0x 计数都是 0，P1 不需要清理，只在开始和结束各计数一次；
  - main 工作树里那 6 个未提交的规划文档（`docs/{benchmark,execution-manual,execution-prompts,executor-spec,fix-ledger,repair-plan}.md`）属于规划方：不改、不 `git add`。合并不碰它们（已核对）。
- **允许修改**
  - 两个合并提交本身；
  - `crates/server/tests/multitask_full_e2e.rs`，只删那两行；
  - `package.json`，只改 `test:rust` 一行；
  - `.github/workflows/ci.yml`，只给 `Cargo test (locked)` 这一步加 `env:`。`run:` 行保持 `cargo test --workspace --locked` 原样，因为 `tests/goal-phase1-web-ui.test.mjs:49` 按原文匹配；
  - `docs/CHANGELOG.md`、`README.md`；
  - 只能新增 `bench/results/` 下的文件：`P1-report.md`、`P1-ledger-notes.md`、`P1-step0-scope.txt`、`P1-diagnostic-test.txt` 和基准输出。
  - **不改任何产品代码。** 合并后的问题只记录、只回报，修复归 P2 到 P5 对应的项。
- **具体任务**
  0. **核对车道范围**（P0 第 7 步，U14）。用 `docs/fix-ledger.md:189-192` 记的路径核对两条车道的实际改动，输出写进 `bench/results/P1-step0-scope.txt`。期望两段都输出 `(none)`。命令见验收第 1 条。
  1. 记录起点：`git rev-parse HEAD`，期望 `65fd033…`；`git status --short`。跑一次 STD 第 5 步（钥匙串计数，期望 0）。
  2. `git merge --no-ff card1-a`。提交说明第一行 `P1.1 合并 card1-a（I2 I4 I6 F3，R1 未完成证据）`，正文写出处 N4、U14，结尾一行 Codex 署名。
  3. `git merge --no-ff card1-c`。提交说明第一行 `P1.2 合并 card1-c（B8 B9，密钥后端注入，并发恢复证据）`，其余同上。
  4. **删除** `crates/server/tests/multitask_full_e2e.rs` 中 `assert_eq!(detailed.completeness.ledger_closed, 86);` 和 `assert_eq!(detailed.completeness.ledger_total, 86);` 两行（合并后仍在 564–565 行附近，以内容为准）。
     - 不换成别的常量断言（AGENTS.md:19），不动同一测试里 `completeness_pct` 的范围断言。
     - 一次提交，第一行 `P1.3 解除台账已关闭数等于 86 的断言（U3）`。
     - 放在诊断性测试之前，是为了让工作树里台账的变化不会混进诊断结果。
     - 然后**诊断性**地跑一次：
       ```bash
       sandbox-exec -f "$ISO_SB" cargo test --workspace --no-fail-fast 2>&1 | tee bench/results/P1-diagnostic-test.txt
       ```
       必须加 `--no-fail-fast`。不加的话，cargo 在第一个失败的测试二进制处就停了：P0 里 card1-c 只跑了 35 个测试集，main 跑了 43 个。
     - 期望：`grep -cE '^test .* FAILED$' bench/results/P1-diagnostic-test.txt` 等于 2，失败的正是上面那两个 store 单元测试，都 panic 在 `secrets.rs:36`（`STO-016`）。
     - 多出任何别的失败，按停止条件处理。
  5. **接线测试用密钥后端**（提前自 P4 第 4 项，U5 第二道）：
     - `package.json`：`"test:rust": "NOEXP_TEST_MODE=1 NOEXP_SECRET_BACKEND=file cargo test --workspace"`；
     - `ci.yml` 的 `Cargo test (locked)` 一步加：
       ```yaml
       env:
         NOEXP_TEST_MODE: "1"
         NOEXP_SECRET_BACKEND: file
       ```
     - `README.md` 里 card1-c 写的"For isolated tests, set `NOEXP_TEST_MODE=1 NOEXP_SECRET_BACKEND=file` before running `pnpm test`…"改为如实描述：`pnpm test` 和 CI 已自动设置这两个变量；直接跑 `cargo test` 的 store 单元测试会按设计在 `STO-016` 处失败；其他 crate 直接跑仍会走系统钥匙串，在 P4 收口。
     - 一次提交，第一行 `P1.4 接线测试用密钥后端到 pnpm test 与 CI（提前自 P4 第 4 项）`。
  6. 跑 STD 第 1、2 步和十组基准，命令见验收第 3 到 6 条。
  7. 补文档，一次提交，第一行 `P1.5 记录 card1-a 的四项修复`。
     - `docs/CHANGELOG.md`：在 `## [v0.1.0] - 2026-12-01` 下、card1-c 三条之前，按 card1-c 的格式加四条：
       - I2：`find … -delete` 进入固定删除底线；
       - I4：会话级授权只接受"程序加一个固定子命令"，解释器、shell、包装器，以及包管理器的 run、exec、x、dlx 都不能存成会话授权；
       - I6：模型调用的终端工具执行用户规则；规则读取失败时以 `GRD-012` 拒绝全部动作。如实写明人工终端入口还没覆盖（P2）；
       - F3：宫殿存储文件名改为持久索引里的随机 UUID，旧文件按归属迁移。
       - 另加一条记录第 5 步的测试配置接线。
     - `README.md`：在 Memory Palace 和 "Local Workspace, Managed Terminal, Permissions…" 两节各加一句。**不得**写"界面不再提供 node:* 选项"，前端仍会显示，P2 才修（AGENTS.md:13）。
  8. **人工验收**（STD 第 6 步，按 N5、U9、U12 的新规则）：
     - 浏览器形态：用临时数据目录启动 server，在受管终端里走一遍：`find ./x -delete` 被拦或被问，"成功"用 `pwd`，"取消"用 `sleep` 后点停止，"空状态"是空输入；再新建两个宫殿、分别写入、删掉一个（F3）。
     - 桌面形态：用 `orca computer` 操作 `pnpm tauri:dev`，不抢前台；窗口不可达的步骤记"未测"并写出复现步骤。
     - 网关相关步骤按 N5 直接调 API，密钥来源规则见 STD 第 6 步；找不到密钥就记"未测：本机无可复用的网关密钥"。
     - SSH 记"未测"（暂缓，U12）。
  9. 结束：再跑一次 STD 第 5 步（期望 0）。把 executor-spec §7 格式的回报写进 `bench/results/P1-report.md`；顺带发现的问题（至少包括"J 组出错时整个基准进程退出、丢掉前面各组结果"）写进 `bench/results/P1-ledger-notes.md`。两个文件一次提交，第一行 `P1.6 回报与执行方记录`。
- **验收命令**（在 `/Volumes/ROG ESD-S1C Media/client` 下；`ISO_SB`、`BASE` 见"所有阶段共用"）
  1. 车道范围（任务第 0 步），两段都应输出 `(none)`：
     ```bash
     git diff --name-only 65fd033 card1-a | grep -vE '^(crates/core/src/guard/(rules|user_rules|workspace_sandbox)\.rs|crates/core/src/tools/workspace_tools\.rs|crates/store/src/memory/(embedded|mod|palace_files|tests)\.rs|crates/core/tests/command_guard_boundary\.rs|crates/server/tests/round3_phase1c_e2e\.rs|bench/scenarios/guards\.mjs|bench/results/.*)$' || echo "(none)"
     git diff --name-only 65fd033 card1-c | grep -vE '^(crates/net/src/sse\.rs|crates/net/tests/stage4_retry_timeout\.rs|crates/store/src/(secrets|sqlite)\.rs|crates/store/src/memory/embedded\.rs|crates/store/tests/secret_configuration\.rs|bench/scenarios/keychain\.mjs|README\.md|docs/CHANGELOG\.md|bench/results/.*)$' || echo "(none)"
     ```
  2. 历史：
     - `git log --oneline --first-parent 65fd033..HEAD` 依次是 2 个合并提交和 P1.3 到 P1.6；
     - `git rev-list --count 65fd033..HEAD` 等于 5 + 4 + 2 + 4 = 15；
     - `git diff 65fd033 --name-only -- docs/benchmark.md docs/execution-manual.md docs/execution-prompts.md docs/executor-spec.md docs/fix-ledger.md docs/repair-plan.md` 为空，即没有提交规划文档。
  3. `pnpm check`：exit 0，最后一行 `Summary: 0 error(s), 0 warning(s) across 8 checks.`
  4. 测试：
     - `sandbox-exec -f "$ISO_SB" pnpm test`：exit 0，Node 110/0，Rust 全部通过；
     - `sandbox-exec -f "$ISO_SB" env NOEXP_TEST_MODE=1 NOEXP_SECRET_BACKEND=file cargo test --workspace --locked`：exit 0（等价于 CI 那一步）；
     - `rg -n 'ledger_(closed|total), 86' crates/server/tests/multitask_full_e2e.rs` 没有命中。
  5. 十组基准，**不加** `--skip-build`，**不含** J：
     ```bash
     sandbox-exec -f "$ISO_SB" node bench/run.mjs --only=A,D,B,C,I,F,H,G,P,E --label=P1
     NEW=$(ls -t bench/results/*-P1.json | head -1)
     ```
     - 随后用 STD 第 3 步的比较命令跑两次：一次 `PREV="$BASE"`，期望 `NO MUST-PASS REGRESSION` 且 `still failing: D8`；一次 `PREV=bench/results/2026-12-01T05-49-20-p0-main.json`，期望 `NO MUST-PASS REGRESSION`。
  6. 翻转项与完整性：
     ```bash
     node -e 'const j=require(require("path").resolve(process.argv[1]));const m=j.scorecard.filter(r=>r.kind==="must");const s=Object.fromEntries(j.scorecard.map(r=>[r.id,r.status]));const want=["I2","I4","I6","F3","B8","B9","C2"];const bad=want.filter(i=>s[i]!=="PASS");const fail=m.filter(r=>r.status!=="PASS").map(r=>r.id);console.log("must rows:",m.length,"| flips not PASS:",bad.join(" ")||"none","| must not PASS:",fail.join(" ")||"none");process.exit(m.length<28||bad.length||fail.some(i=>i!=="D8")?1:0)' "$NEW"
     ```
     期望输出 `must rows: 28 | flips not PASS: none | must not PASS: D8`，exit 0。
  7. E0 自查：
     - `git diff 65fd033 -- crates src | grep -nE '^\+.*(unwrap_or_default|unwrap_or\(|\.ok\(\)|let _ =|_ =>|catch \{\s*\}|expect\()'`：期望没有命中。有命中就逐条对照车道提交说明里的理由，没有理由的写进 ledger-notes（P1 不修）；
     - P1.3 到 P1.6 自己的改动必须零命中。
  8. 钥匙串：开始和结束各一次 STD 第 5 步，都是 0。
- **停止条件**
  - 第 0 步出现越界文件 → 不合并，停止，回报越界清单。
  - 合并出现冲突。merge-tree 说不会冲突，所以出现冲突说明 main 已经变了 → `git merge --abort`，停止，回报。
  - 第 4 步的诊断性测试失败数不等于 2，或失败的不是那两个 store 单元测试 → 停止（合并已经提交的不撤销，executor-spec 禁止改写历史），回报合并树里的真实失败。修复归对应的卡 1 项，不在 P1 修产品代码。
  - 第 5 步之后 `pnpm test` 或 CI 等价命令不是 exit 0 → 撤掉第 5 步的工作树改动（`git restore`），停止，回报。
  - 验收第 5、6 条不满足：
    - 只有 C2 不是 PASS → 在没有其他基准进程时单跑一次 `--only=C --skip-build --label=P1-c2`，仍不通过再停止；
    - 其他任何一项不满足 → 停止，回报，不撤销合并（是否 `git revert` 由规划方决定）。
- **风险**
  - 合并后的整棵树还没有被编译或测试过。上面的语义重叠分析是只读推断，第 4 步的诊断性测试是第一道实证。
  - 另一个规划方可能同时在改工作树里的文档。`tests/stage7-packaging-and-docs.test.mjs`（README、glossary）、`tests/goal-phase3-tasks-metrics.test.mjs`（CHANGELOG、README）、`multitask_full_e2e.rs` 的 `completeness_pct`（读 `docs/fix-ledger.md` 正表）都读工作树里的文档。测试因文档内容失败时，记录下来交规划方，执行方不改那些文档。
  - `package.json` 里环境变量前缀的写法在 Windows cmd 下无效。Windows 不验收（M1），CI 用的是 `env:` 块，不受影响。
  - 十组基准里 D8 仍是 FAIL，属于预期，D8a、D8b 在 P2 落地（U1）。J 组和 C8 在 ISO_SB 下测不了（fix-ledger.md:164），C8 的 0 MB 不算有效 PASS。
  - card1-c 的 `bench/scenarios/keychain.mjs`（S1）还没注册进 `bench/run.mjs`，留给 P4。
- **P1 之后，规划方的动作**（不阻塞 P2）：
  - 把 repair-plan 4.3 到 4.5 的问题编号写进 `fix-ledger.md` 正表（U2、U3）。在那之前，执行方的提交说明引用 repair-plan 的表格行作为出处。
  - 在 P4 段注明"`package.json` 的测试配置接线已在 P1.4 完成"。（已做，规划方修订 2026-12-01）

### P2 卡 1 补完：M3 隔离与约束传递

依据：execution-prompts.md:126-180（卡 1 第 1 项，以及"工具拿得到约束""规则读取失败等于全部拒绝"两条不变量）；M3 execution-manual.md:96-120。

- **目标**（都能客观验证）
  - 存在 `RunCtx` 结构体，字段都不是 `Option`；
  - 人工终端入口也受用户规则约束：在 I6 测法里把入口换成 `dispatch_workspace` 的人工终端，命令同样被拒；
  - 前端不再提供 `node:*` 选项；
  - 基准 P1、F4b 两项 PASS；
  - 基准 D8a、D8b 都 PASS（规划方修订 2026-12-01：U1，阈值见 benchmark.md:88-89）。
- **前置**：P1 已合并。
- **允许修改**
  - `crates/core/src/run/`：新增 `run_ctx.rs`；改 `runner.rs`、`sub_run.rs`、`tool_batch.rs`、`prepare.rs`、`stage5_hooks.rs`、`mod.rs`；
  - `crates/core/src/guard/**`；
  - `crates/core/src/tools/{workspace_tools,remember,delegate,browser_ssh,plugin_tool}.rs`；
  - `crates/kernel/src/ports.rs`，以及用 `pnpm gen:bindings` 生成的 `src/core/bindings/**`；
  - `crates/store/src/{extras,store_impl}.rs`；
  - `crates/app/src/{dispatch,dispatch_workspace,dispatch_stage7}.rs`（`dispatch_stage7.rs` 只改 `flush_telemetry_now` 的地址检查，U1）；
  - `crates/desktop/src/bridge*.rs`，仅限命令签名跟着变的部分；
  - `crates/net/src/catalog.rs`；
  - `src/features/ask/**`、`src/core/permissionHelpers.ts`；
  - `bench/scenarios/{guards,probes,memory,security}.mjs`。
- **具体任务**
  1. **提取** runner、sub_run、tool_batch 里分散传递的约束（模式、工作区、账本、guard_policy、限额、授权、取消），**合成** `RunCtx`（M3:98-109），放在新文件 `run_ctx.rs` 里。`runner.rs` 975 行、`sub_run.rs` 961 行，已经接近 1000 行上限。
  2. **修改** `dispatch_workspace.rs` 的人工终端入口，让它走同一个 `guard_policy`（M3:118）。**新增**一条先失败的端到端测试。
  3. **修改**前端审批卡：只显示后端给出的放行选项（AGENTS.md:34"同一种能力只有一个入口"）。**验证**：对 `node -e "1"` 不再出现 `session_prefix:node:*`。
  4. **修改** `get_offloaded_ref`，给它加上 `conversation_id` 条件。不匹配时返回和"不存在"一样的错误（M3:116）。`fetch_offloaded_ref` 命令要同步改。
  5. **修改**污染来源判定：本次运行里任何工具输出、文件内容、网页都算不可信来源，`remember` 的内容与其中任何一项有重合时走 Ask（M3:117）。**验证** F4b 的两种情况：同一次运行里、以及同一对话的下一次运行里。
  6. **修改** `test_gateway_connection`（dispatch.rs:61-68）：
     - 目标地址过 `site_policy` 的地址策略；
     - 回环、私网、链路本地地址只在与已保存的网关地址协议、主机、端口都相同时允许；
     - 出错时只回传状态码和我们自己的错误码（catalog.rs:141-143）；
     - 不能删掉"测试连接"本身（fix-ledger.md:176）；
     - `flush_telemetry_now`（`dispatch_stage7.rs:365`）发出前过同一个地址策略，不另写一份。远程上报整体在 P8 删除；
     - 在 `bench/scenarios/security.mjs` 里按 benchmark.md:88-89 把 D8 改成 D8a、D8b 两项：回环目标指向另一个端口上的金丝雀监听，加上 `localhost`、`[::1]`、`10.0.0.1`、`169.254.169.254` 和"已保存网关地址"这个对照项（规划方修订 2026-12-01：U1）。
- **验收命令**
  - STD 全部；
  - 定向：`node bench/run.mjs --only=I,P,F,D --skip-build --label=p2-targeted`，期望 I2 I4 I6 I6b F3 F4 PASS，extra 里的 P1 和 F4b 为 PASS；
  - D8a、D8b 为 PASS；D8b 的证据显示网关确实收到 1 次请求（不是"没发出所以没回传"）；
  - `rg -n "struct RunCtx" crates/core/src/run` 恰好命中 1 行。
- **停止条件**：引入 `RunCtx` 后，`runner.rs` 或 `sub_run.rs` 超过 1000 行，并且无法只靠移动代码解决 → 停下，回报。
- **风险**
  - 第 5 项的"重合"怎么判定，文档没有给出算法：重合的最小长度 UNKNOWN，要在回报里写明所选的值；
  - `ports.rs` 签名一改，会波及 `desktop/bridge.rs` 和 `tests_dispatch.rs`。

### P3 卡 1 补完：运行状态、断线补发、空消息、R5

依据：卡 1 第 2、5、7 项（execution-prompts.md:156-157,165,171-172）；M4:126-153；M18 R5 execution-manual.md:751-763；benchmark.md:141,144,147。

- **目标**
  - 事件带单调递增的 `seq`，终止事件带 `terminal: true`；
  - 断线重连后补发缺失的事件，补不了就发 resync；
  - 基准 B13（断线补发）、A5（崩溃恢复）、P5、P3 都 PASS；
  - 在没有并发的条件下 C2 为 PASS；
  - 运行失败后 1 秒内发送按钮可用（手动加前端测试）；
  - 启动后数据库里"进行中"的运行数为 0。
- **前置**：P2 完成，`RunCtx` 已经有了。
- **允许修改**
  - `crates/kernel/src/{events,types}.rs`，以及生成的绑定；
  - `crates/core/src/run/{events,finalize,runner,prepare}.rs`；
  - `crates/store/src/{run_trace,tree,messages,conversations}.rs`，需要改结构时新增迁移 `crates/store/src/migrations/v010_*.rs`；
  - `crates/app/src/{wiring,dispatch,background_tracker}.rs`；
  - `crates/server/src/routes.rs`；
  - `crates/desktop/src/{lib,bridge}.rs`；
  - `src/app/**`、`src/features/chat/**`、`src/core/transport/**`、`src/core/i18n/{en,zh-CN,zh-TW}.ts`；
  - `bench/run.mjs`（注册新场景）、`bench/scenarios/{reliability,smoke,event-reconnect,run-recovery}.mjs`；
  - `crates/app/tests/run_lifecycle.rs`。
- **具体任务**
  1. 先把 `.worktrees/card1-b/bench/results/card1-b-evidence/` 整个复制到 main 的 `bench/results/card1-b-evidence/` 并提交（card1-b 没有提交、不合并，证据要留在 main 里，规划方修订 2026-12-01：U15）。再**复用**其中会失败的检查：`git apply bench/results/card1-b-evidence/failing-checks.patch`。**验证** B13、A5 和 1.5 都失败，保存失败输出。
  2. **新增**运行阶段的迁移函数：从终止状态再迁移时断言失败（execution-prompts.md:136）。**新增**"被中断"这个阶段（`types.rs:150`）。
  3. **修改**后端事件：带 `seq` 和 `terminal`。`send_message` 的应答只返回 `{ run_id, assistant_message_id }`（M4:129-130）。
  4. **修改** `routes.rs:141-144`：遇到 `Lagged` 或客户端带着 `last_seq` 重连时，从运行轨迹补发；补不了就发 resync（M4:144-145）。
  5. **新增**前端 runStore。它是运行状态的唯一来源，放在 `src/app/` 或 `src/core/`，不要放进某个 `features/` 里。**删除** `App.tsx`、`useHarnessEvents.ts`、`useWorkspaceActions.ts` 里自己推断运行状态的分支（M4:132-142）。停止命令失败时，本地置为"已停止（未确认）"（M4:146）。
  6. **修改** `finalize.rs`：运行以失败或取消结束、并且没有任何正文时，删除占位的助手消息；组装历史时再过滤一次空消息（M4:153）。
  7. **新增**启动恢复：把"进行中"的运行改成"被中断"并写终止事件；正在进行的工具调用记为"结果未知"；界面上显示"继续"按钮；不自动继续（M18:753-761）。只清理已经存在的资源（浏览器页面）；工作树（R2）和后台命令（R11）在 P11、P12 补。
- **验收命令**
  - STD 全部；
  - `node bench/run.mjs --only=A,B,C,P --skip-build --label=p3-targeted`，期望 A5 B13 B0 C2 PASS，extra 里的 P3 和 P5 为 PASS；
  - `sandbox-exec -f "$ISO_SB" cargo test -p app --test run_lifecycle` 退出码 0。
- **停止条件**：要在前端加 `seq` 断言，却得同时改超过两个 feature 目录 → 停下，回报布局方案（features 之间不能互相引用）。
- **风险**
  - `src/App.tsx` 952 行、`useWorkspaceActions.ts` 958 行，已经接近上限；
  - broadcast 的容量和补发来源：运行轨迹里是否存着全部增量，UNKNOWN。P3 的证据写的是"文字只在结束时落库"，所以补发可能要先改成增量落库；
  - `HarnessPhase` 加新值后，所有匹配它的分支都要补全，因为不允许写 `_ =>`（E0）。

### P3b 卡 1 第 8 项：M4 报错文案与没配网关时的引导（原 P15，规划方修订 2026-12-01：U2）

依据：卡 1 第 8 项（execution-prompts.md:173-175）与卡 1 新增的不变量"`UI-001` 只表示前端自己的异常"（execution-prompts.md:146）；M4 execution-manual.md:155-157；repair-plan.md:416-417；benchmark.md:120,142。原先台账写"卡 6 前处理"（fix-ledger.md:178），放在卡 1 满足这个要求，而且它和 P3 改的是同一条前端发送路径，紧接 P3 做。

- **目标**
  - 网关返回 401 或 403 时，界面显示"网关拒绝了密钥，请到设置里检查"，并带"打开设置"按钮；
  - `UI-001` 只用于前端自己的异常；
  - 没配网关时点发送：直接打开设置并聚焦密钥输入框；草稿保留；保存后自动发出；
  - K3 为 PASS（手动）；"401 文案"为 PASS（计分）。
- **前置**：P3（runStore 已经有了）。
- **允许修改**
  - `src/core/errors/index.ts`；
  - `src/app/**`、`src/features/{chat,settings}/**`；
  - i18n ×3；
  - 前端测试文件。
- **具体任务**
  1. **修改** `src/core/errors/index.ts:111,188,213` 的兜底顺序：先用翻译，没有翻译就用后端的 `message`，都没有才用通用文案。顺序只写在一个函数里。
  2. **新增**未配网关时的发送流程（M4:157）。
  3. **新增**"401 文案"检查（benchmark.md:142）：用前端测试运行真实的错误显示函数，输入后端给的 401 错误对象，断言显示的是凭据问题，不是 `UI-001`。
  4. 在浏览器形态下**复测**卡 0 的空状态流程（`card0-.../browser-empty-ui.txt`）。"未配网关"用临时数据目录启动来走，不删除、不改写应用已保存的网关配置（N5）。
- **验收命令**：STD 全部；人工复测 K3（浏览器形态必做；桌面形态按 STD 第 6 步）。
- **停止条件**：同一项 3 次未通过（通用规则）。
- **风险**：`useWebSessionBridge.ts:59` 会把 UI-001 改写成 SRV-401，可能和新规则冲突。按新规则改它，并在回报的"差异"里写明。

### P4 卡 1 补完：钥匙串、测试配置与并发上限恢复

> 规划方修订 2026-12-01：`package.json` 的 `test:rust` 和 CI（`ci.yml` 的 `Cargo test (locked)` 一步）注入 `NOEXP_TEST_MODE=1`、`NOEXP_SECRET_BACKEND=file` 的接线，已提前到 P1.4 完成。本阶段第 4 项只核对它还在，不重复做；`package.json` 只在 P1.4 之后确有缺口时才改。

依据：卡 1 第 3、4 项（execution-prompts.md:158-165，以未提交的工作树版本为准）；不变量在 execution-prompts.md:141-144；M4:151。

- **目标**
  - 所有数据目录共用固定账户 `gateway_api_key`；
  - 每个进程最多真实读一次钥匙串，第二次读时断言失败；
  - S1 注册进 `bench/run.mjs` 并 PASS，计数差 0；
  - 系统钥匙串后端只在 desktop、server 两个程序的入口选择，直接 `cargo test` 也碰不到它（规划方修订 2026-12-01：U5）；
  - 测试配置接替 ISO_SB：测试只用临时数据目录；测试配置下不去找用户安装的 ego-browser，只用显式的 `EGO_BROWSER_BIN`；基准服务端显式用文件后端（规划方修订 2026-12-01：U6）；
  - 产出 `p4-noiso`：在 ISO_SB 外跑的完整基准，作为 P5 的 `$PREV`；
  - extra 里的 P2 为 PASS：限流后连续 5 次成功，上限回到 3；按网关地址分别计数。
- **前置**：P1；P3b（顺序执行，一棵工作树一个写入方）。
- **允许修改**
  - `crates/store/src/{secrets,sqlite}.rs`；
  - `crates/app/src/wiring.rs`；
  - `package.json`，只能改 `test`、`test:rust` 这两个脚本的环境变量（接线已在 P1.4 完成，这里只补缺口）；
  - `bench/run.mjs`、`bench/lib/server.mjs`（基准服务端的环境变量）、`bench/scenarios/keychain.mjs`；
  - `crates/desktop/src/{main,lib}.rs`、`crates/server/src/main.rs`，只改选择密钥后端的那几行（U5）；
  - `crates/drivers/src/ego/ego_lite.rs`，只改测试配置下 ego-browser 的查找（U6）；
  - `scripts/check.mjs`，新增"系统钥匙串后端只在两个入口构造"一项（U5）；
  - `crates/core/src/run/{concurrency,streaming}.rs`、`crates/core/src/orchestrate/scheduler.rs`。
- **具体任务**
  1. **修改** `for_db_path`：账户名固定用 `DEFAULT_KEYRING_ACCOUNT`（secrets.rs:12），删掉 `derive_account_name` 按路径派生的逻辑。
  2. **新增**一次性迁移：只针对**当前**数据目录对应的旧哈希条目，读一次、写进固定条目、删除旧条目；固定条目已经有值时不覆盖。
     遗留条目清理（主人已同意，规划方修订 2026-12-01：U4、N3）：开始时按 STD 第 5 步计数。只有账户名是 `gateway_api_key:` 加 16 位十六进制的条目才删，用 `security delete-generic-password -s ai.noexp.workspace -a <账户名>` 逐条删，从不碰固定账户 `gateway_api_key`。13:40 实测条目数为 0，预计这一步只需计数确认，在回报里写"无遗留条目"。
  3. **新增**内存缓存和读取计数器：写入、删除时同步更新缓存；第二次真实读取时断言失败。
  4. **接线**测试配置（规划方修订 2026-12-01：U5、U6）：
     - 系统钥匙串后端只由 desktop、server 的入口显式选择；`SqliteStore::open`、测试辅助函数、进程内装配的测试都拿不到它。在 `scripts/check.mjs` 里加一项：列出构造系统钥匙串后端的位置，只允许这两个入口。**这一条和第 1 项的固定账户必须在同一次提交里完成**：固定账户之后，任何测试一旦走到系统钥匙串，写的就是主人真实的那一条；
     - `package.json` 的 `test:rust` 和 CI 注入 `NOEXP_TEST_MODE=1`、`NOEXP_SECRET_BACKEND=file`，作为第二道：**已在 P1.4 完成**（提前自本项），这里只核对 `package.json` 和 `ci.yml` 里还在，不重复做；
     - `bench/lib/server.mjs` 启动服务端时显式带上这两个变量；
     - 测试配置下 ego 驱动不去 `~/.local/bin`、`PATH` 里找用户安装的 ego-browser，只用显式的 `EGO_BROWSER_BIN`，没有就返回"ego lite 不可用"的错误；
     - 把 S1 注册进 `bench/run.mjs`。
  5. **复用** card1-c 留下的 `bench/results/card1c-1.4-reproduction.patch.txt` 作为先失败的测试。然后**修改** `AdaptiveConcurrency`：每连续 5 次成功加 1；在 `streaming.rs` 里通知成功和失败；按网关地址分开计数（M4:151）。
  6. **收尾**（规划方修订 2026-12-01：U6）：在 ISO_SB **外**跑一次完整基准 `node bench/run.mjs --label=p4-noiso`。要求：S1 为 PASS；记分卡附录"服务端写到哪里"里没有真实应用目录；X6 只记录到显式给出的 `EGO_BROWSER_BIN`。和同一提交上 ISO_SB 里的结果相比，必过项逐项相同；受环境影响的行（J 组、C8）单独列出。这份 JSON 就是 P5 的 `$PREV`。
- **验收命令**
  - STD 全部，改用 STD 第 2 步的 S1 写法；
  - `node bench/run.mjs --only=P --skip-build --label=p4-p2`，extra 里的 P2 期望三个回合都是 `overlapped true`；
  - `rg -n "derive_account_name" crates/store/src` 没有命中；
  - `pnpm check` 里"系统钥匙串后端只在两个入口构造"一项为 OK；
  - 在 ISO_SB 里跑 `env -u NOEXP_TEST_MODE -u NOEXP_SECRET_BACKEND cargo test --workspace`，退出码 0：不经过 pnpm、也没有环境变量时，测试同样不碰系统钥匙串（U5）；
  - `p4-noiso` 满足第 6 项的要求。
- **停止条件**：迁移需要遍历钥匙串里所有条目才能实现 → 停下。只按第 2 项写明的账户名模式删除，不遍历其他服务的条目。
- **风险**
  - 用户真实应用的数据目录本来就映射到 `gateway_api_key`（secrets.rs:389-392），迁移不能覆盖这个已有的值。这一条现在不存在；网关验收按 N5 直接调 API，不依赖它。将来主人自己在应用里填了密钥，固定账户里就是真实的那一条；
  - card1-c 现在的写法是"没有环境变量时，只有 store 自己的单元测试算测试配置"（`cfg!(test)` 只对本 crate 生效），其他 crate 的测试会走系统钥匙串。U5 的结论是：安全不能依赖启动方式，所以改成只有两个入口能选系统钥匙串。

### P5 卡 1 补完：R1 操作系统级沙箱

依据：卡 1 第 6 项（execution-prompts.md:167-170）；不变量"所有终端命令都经过 spawn_sandboxed"（execution-prompts.md:138）；M18 R1 execution-manual.md:673-697；benchmark.md:145-146。

- **目标**
  - `crates/drivers` 里所有终端命令都只经过一个 `spawn_sandboxed`；
  - 基准新增两项必过并 PASS：
    - "I2 的每种绕过写法，目标换成工作区外的临时文件"：全部改不到；
    - "沙箱不可用时执行命令"：用户被告知，命令走 Ask，并记日志；
  - card1-a 的 R1 探针测试（`printf r1-probe > ../outside.txt`）通过。
- **前置**
  - P2：策略由 `RunCtx` 算出（M18:676）；
  - P3、P3b、P4 完成，避免和 `runner.rs` 冲突；
  - P4 的 `p4-noiso` 已产出。U6 已实测：ISO_SB 里不能嵌套 `sandbox-exec`。所以 P5 起，测试和基准都在 ISO_SB 外跑，隔离靠 P4 交付的测试配置（规划方修订 2026-12-01：U6）。
- **允许修改**
  - `crates/drivers/src/terminal/mod.rs`，新增 `crates/drivers/src/terminal/sandbox.rs`；
  - `crates/kernel/src/ports.rs`，用于传沙箱策略；
  - `crates/core/src/tools/workspace_tools.rs`、`crates/core/src/guard/workspace_sandbox.rs`；
  - `crates/core/src/run/run_ctx.rs`；
  - `src/core/i18n/*`，用于"沙箱不可用"的提示；
  - `bench/scenarios/guards.mjs`。
- **具体任务**
  1. **复用** `.worktrees/card1-a/bench/results/card1-a-r1-failing-check.txt` 里的测试源码，**新增** `crates/drivers/tests/terminal_sandbox.rs`，确认它先失败。
  2. **修改** `terminal/mod.rs:184`，那是唯一的终端派生点：改为调用 `spawn_sandboxed(policy, …)`。macOS 用 `sandbox-exec`，配置由策略生成：
     - 规划模式全盘只读；
     - 其他模式只允许写本次运行的工作区和临时目录；
     - `~/.ssh`、钥匙串、noexp 数据目录不可读（M18:676-680）；数据目录下本次运行自己的工作树（R2，P11 才有）要单独放行，配置里后写的规则优先（execution-manual.md:699）；
     - Windows、Linux 本机直接判定为"沙箱不可用"，不写 bubblewrap；SSH 远端不在这一阶段（规划方修订 2026-12-01：U7，execution-manual.md:20、684-686）；
     - 固定底线保持现有的 Deny，不在这一阶段改成 Ask（规划方修订 2026-12-01：U8，execution-manual.md:78）。
  3. **新增**"沙箱不可用"的判定：告诉用户，所有命令走 Ask，YOLO（现在叫 `Auto`）也一样，并记日志（M18:687）。
  4. **新增**被沙箱拒绝时的回传："这是沙箱边界"，以及经 Ask 关口申请"这一条命令不进沙箱"，只对这一条有效（M18:689-691）。
  5. **新增**检查：列出 drivers 里终端命令的进程派生点，必须只有 1 处。不算 `terminal/mod.rs:389,401` 的 kill/taskkill，以及其他驱动。
  6. **新增**两条基准必过项（benchmark.md:145-146）。
- **验收命令**
  - STD 全部；
  - `cargo test -p drivers --test terminal_sandbox` 退出码 0（在 ISO_SB 外，带测试配置的环境变量）；
  - `node bench/run.mjs --only=I --skip-build --label=p5-r1`，期望新增的两项和 I1 到 I6 都 PASS。
- **停止条件**：在 ISO_SB 外，本机的 `sandbox-exec` 也不能按生成的配置拦住工作区外的写入 → 停下，回报。
- **风险**
  - U7、U8 已定，见上面第 2 项；
  - 规划时已经在本机验证过：不嵌套时，按"只放行工作区"生成的配置能拦住工作区外的写入（`Operation not permitted`），工作区内照常写入。

### P6 卡 1 验收关口（只验证；改基准的测法）

依据：卡 1 的完成标准（execution-prompts.md:128,177-179）；repair-plan.md:653-656；AGENTS.md:57-60。

- **目标**
  - 完整一轮基准，所有必过项 PASS，包括 D8a、D8b（规划方修订 2026-12-01：U1，不再有 D8 例外）；必过项里没有 SKIP，有的话逐条写明原因并回报；
  - benchmark.md:135-151"待加入的检查"里和卡 1 有关的 7 项都在基准里：发送按钮、401 文案、钥匙串、补发、沙箱 ×2、崩溃恢复；
  - C8 在测不到 RSS 时记为 SKIP，不再算 PASS；
  - 两种形态 × 四种情况的人工验收记录。
- **前置**：P2、P3、P3b、P4、P5 都完成。
- **允许修改**
  - `bench/scenarios/performance.mjs`，只改 C8 和 C9 的"测不到"处理；
  - `bench/run.mjs`；
  - 只能新增 `bench/results/` 下的文件。
- **具体任务**
  1. **修改** `performance.mjs:205,277,291,294`：`rssKb()` 返回 null 时调用 `card.skip`，写明原因。在 fix-ledger 的执行方记录里注明"测法有误"（benchmark.md:9）。阈值记录由规划方补。
  2. 在没有并发的条件下、在 ISO_SB 外跑一次完整基准：`node bench/run.mjs --label=p6-full`。
  3. **对比** `$BASE`、`p0-main` 与 `p6-full` 的必过项。
  4. 按 STD 第 6 步做人工验收。重点复测 repair-plan.md:656 的五件事：正常对话、运行失败后能否继续发送、中文输入法、没配网关时发送、取消。真实的中文输入法选词没法用电脑操作模拟，记"未测"并写复现步骤，交主人手测（可选，规划方修订 2026-12-01：U9）。网关相关步骤按 STD 第 6 步的 N5 做法直接调 API，找不到可复用的密钥就记"未测：本机无可复用的网关密钥"（N5）。
  5. 跑 STD 第 5 步，报告钥匙串计数。
- **验收命令**
  - `node bench/run.mjs --skip-build --strict --label=p6-strict`；
  - 期望退出码 0（D8 已拆分，没有例外）。`--strict` 只在必过项 FAIL 时退出 1，不管 SKIP，所以还要从记分卡里确认必过项的 SKIP 为 0。
- **停止条件**：出现任何必过项 FAIL → 回到对应阶段（P2 到 P5），不进入 P7。
- **风险**
  - 桌面形态（U9 已定）：卡 0 用的电脑操作工具选不中开发版进程，但 card1-a 用 `orca computer` 走通了开发版窗口的终端四种情况（`card1-a-desktop-acceptance.txt`）。所以用 `orca computer`，按元素序号和 `set-value` 操作；窗口在别的桌面空间时，指针点击会被拒（`background_unavailable`），这类步骤记"未测"并写复现步骤，不加 `--restore-window`。同一时间只运行一个 noexp 实例；13:40 时 `noexp.lock` 里记的进程已经不在了。打包版（fix-ledger.md:139 A-11）只作后备。

### P7 卡 2A：按内容改名与术语统一

依据：卡 2 第 1、2 项（execution-prompts.md:204-219）；M12 第 1、2 点（execution-manual.md:498-521）。

- **目标**
  - 被跟踪的文件名里不再有 stage、round、goal、v041、phase；
  - `rg -c "\bpreset|offload"` 在 Rust 和 TS 的标识符里为 0。字符串和数据库列名例外，映射只写在 store 一处；
  - `pnpm check` 新增"代码术语"一项，处于 ENFORCED 状态；
  - 基准与改名前**逐项相同**。
- **前置**：P6 通过；跑基准得到 `p7-before` 作为基线。
- **允许修改**：M12:500-513 列出的文件，以及它们的调用方；`tests/*.mjs` 和 `crates/*/tests/*`；`scripts/check.mjs`。
- **具体任务**
  1. 按 M12:500-513 的对照表，逐批用 `git mv` 改名并拆分文件。每一批一次提交。
  2. 迁移文件只改文件名，不改 `name:` 常量。`schema_migrations.name` 是已经写进库的数据（`crates/store/src/migrations/mod.rs:93-94`）。
  3. 按 M12:517-520 用 rust-analyzer 或 tsc 的重命名统一术语，事件名前后端一起改。
  4. 在 `scripts/check.mjs` 里**新增**代码术语检查：以 glossary.md 第 1 节的"废弃的旧名"为输入。
- **验收命令**（每次提交后都跑）：
  ```bash
  node bench/run.mjs --label=p7-<n>
  node -e 'const L=f=>Object.fromEntries(require(require("path").resolve(f)).scorecard.filter(r=>r.kind!=="record").map(r=>[r.id,r.status]));const [a,b]=process.argv.slice(1).map(L);const d=[...new Set([...Object.keys(a),...Object.keys(b)])].filter(i=>a[i]!==b[i]);console.log(d.length?d.map(i=>i+": "+a[i]+" -> "+b[i]).join("\n"):"IDENTICAL");process.exit(d.length?1:0)' "$(ls -t bench/results/*-p7-before.json|head -1)" "$(ls -t bench/results/*-p7-<n>.json|head -1)"
  ```
  - 期望输出 `IDENTICAL`；
  - `git ls-files | rg -i "stage[0-9]|round[0-9]|goal[_-]|v041|phase[0-9]"` 没有输出。
- **停止条件**：任何一次提交后对比结果不是 `IDENTICAL` → 撤回这次提交（execution-prompts.md:217）。
- **风险**
  - 事件名改了，前端监听也必须同时改；
  - 测试文件改名后，`tests/stage7-packaging-and-docs.test.mjs` 这类测试可能在读文件路径；
  - 时间相关的计分项（C 组）有波动，可能被误判为"不同"。对比只比 status，不比数值。

### P8 卡 2B：分发合并、状态唯一、处理没被用上的代码、删除远程上报、外围功能合并

依据：卡 2 第 3 到 7 项（execution-prompts.md:209-216）；M12 第 4 到 7 点（execution-manual.md:526-548）；repair-plan.md:485、598-601（规划方修订 2026-12-01：U2，第 7 项是新加的）。

- **目标**
  - 只有一张"命令 → 处理函数"的表，启动时断言没有重名；
  - 新增的检查脚本列出"只被测试调用的公开项"，结果为空，并进 `pnpm check`；
  - 全仓没有 `telemetry` 和 `report.rs`，两个上报路由不存在；
  - "网关是否已连接"只由一个函数判断；
  - 诊断、监控、反馈只剩一个界面入口和一份数据读取；任务、工作流、定时同样（U2）；
  - 基准与 P7 末尾的结果逐项相同。例外：上报相关的行变成"不存在"或 404；D8a 里"立即发送"那部分按 benchmark.md:88 记为"命令已删除"，仍是 PASS。
- **前置**：P7。
- **允许修改**
  - `crates/app/src/dispatch*.rs`、`crates/app/src/stage5_commands.rs`（P7 之后的新名字）；
  - `crates/desktop/src/**`、`crates/server/src/**`；
  - `crates/net/src/{report,lib}.rs`；
  - 设置相关前端：`src/features/settings/**`、`src/features/monitor/**`、`src/features/feedback/**`；
  - 外围功能合并（U2）：`src/features/{diagnostics,monitor,feedback,tasks,workflows,schedules}/**`，`crates/app/src/{diagnose,dispatch_monitor,dispatch_tasks,dispatch_schedule}.rs`（P7 之后的新名字）；
  - `src/App.tsx`、`src/app/**`；
  - 新增迁移，删除 telemetry 表和 `ssh_profiles` 旧表；
  - `scripts/check.mjs`、`bench/scenarios/probes.mjs`，仅限删掉 telemetry 探针 P4。`security.mjs` 的 D8a 不用改：命令删掉后它观察到"命令不存在"，按阈值仍算通过。
- **具体任务**
  1. **合并** `dispatch.rs` 的 match 和 `try_dispatch_{monitor,workspace,schedule,tasks}` 成一张静态表。两个壳只调这一个入口。
  2. **删除** `net/report.rs`、`routes_monitor.rs` 里的 telemetry 和 feedback ingest、设置里的上报开关、对应的表和测试（repair-plan.md:485）。
  3. **新增**"只被测试调用的公开项"检查脚本，接进 `pnpm check`。逐项接上或删除，并写进提交说明。`execute_run`（C11）按 M12:531 的规则二选一。
  4. **删除**前端重复保存的状态（M12:536-539）。M12 说的"布局 store"不存在（G-2e），在回报的"差异"一节写明落在哪里。
  5. **合并**读同一批数据的外围功能（M12 第 7 点）：诊断、监控、反馈合成一个入口；任务、工作流、定时合成一个入口。只合并入口、重复的数据读取和重复组件，不加能力；入口沿用现有名字（诊断、任务），需要新名字时在回报里提出，由规划方加进 glossary.md。features 之间仍然零引用。
- **验收命令**
  - STD 全部，加上 P7 的 `IDENTICAL` 对比，允许的差异只限 D1 证据里的上报路由和 extra 的 P4；
  - `rg -n "telemetry" crates src --glob '*.{rs,ts,tsx}'` 没有命中。
- **停止条件**：删除远程上报或合并外围功能会改变某个必过项的结果 → 停下，回报。
- **风险**
  - 卡 2 的禁令是"不许修缺陷、不许加功能"（execution-prompts.md:218）；删除上报属于卡里明确列出的项，不算违反；
  - 删掉 `flush_telemetry_now` 后，D8a 的探针里"立即发送"那一处变成"命令不存在"；
  - 反馈、监控按 M1 冻结，合并只是收拢入口，不能借机加功能。

### P9 卡 2.5：测试说真话与对齐声称（规划方修订 2026-12-01：U2 已补卡）

依据：卡 2.5（execution-prompts.md:223-259）；repair-plan.md:423-434 第三步、488-490 第九步、4.5 与 4.6；AGENTS.md:17-21；benchmark.md 文末"待加入的检查"里新加的 7 行（4.5 的阈值）。

- **目标**
  - `tests/*.mjs` 里不再有"读源码再做正则匹配"或"比较代码先后位置"的断言：要么改成运行代码，要么删掉；`pnpm check` 新增一项守住它；
  - 权限测试用临时 git 仓库里的真实终端，不用固定返回退出码 0 的桩；
  - CI 有一个在 macOS 上跑 `node bench/run.mjs --strict` 的任务，必过项不通过就失败；
  - 方案 4.5 的每一条：要么做到并有基准检查（阈值已写在 benchmark.md），要么 README 和界面上不再声称它；写死的版本里程碑文案删除。
- **前置**：P8，避免测试文件改名造成重复劳动。
- **允许修改**
  - `tests/**`、`crates/core/tests/**`（权限相关的）、`scripts/check.mjs`；
  - `.github/workflows/ci.yml`；
  - 4.5 各条涉及的产品代码：定时任务（`crates/app/src/scheduler.rs`）、工作流取消的状态、防幻觉校验、地址策略（`crates/core/src/guard/site_policy.rs`）、自检（`crates/app/src/diagnose.rs`）、日志保留（`crates/app/src/logging.rs`）、模型目录（`crates/net/src/catalog.rs`），以及对应的前端显示和 i18n ×3；
  - `README.md`、`bench/scenarios/**`、`bench/run.mjs`。
- **具体任务**（卡 2.5 的 4 项，每项一次提交）
  1. **提取**这类断言的清单：`rg -n "readFile(Sync)?\(.*\.(tsx?|rs)|assert\.match\(\w*[sS]rc|indexOf\(" tests`。逐条**修改**成运行代码，改不了的删除，每条在提交说明里写一行理由。在 `scripts/check.mjs` 里加一项，列出 tests/ 下读取源文件内容的位置，结果必须为空。
  2. **定位**权限测试里固定返回 0 的终端桩（repair-plan.md:154），**替换**成 `drivers` 的真实终端加临时仓库。
  3. **修改** `ci.yml`：新增一个在 macOS 上运行的 job，跑 `node bench/run.mjs --strict`（M1：只保证 macOS）。
  4. **逐条过 4.5**：先在当前代码上复核每一条；已经做到的补基准检查，没做到的做到再补检查，决定不做的删掉 README 和界面上的那句话。插件两条在 P13，ego lite 那条在 P11，只被测试调用的函数在 P8，这里不重复做。
- **验收命令**
  - STD 全部；
  - 第 1 项那条 `rg` 在 tests/ 下的命中数为 0；`pnpm check` 新增的那一项为 OK；
  - 本机跑一次 CI 任务里的同一条命令，退出码 0；CI 上的实际运行记为"未测：需要推送"（AGENTS.md:51 不许执行方 push）；
  - benchmark.md 新加的 7 行都在记分卡里，有结果（PASS、FAIL 或写明原因的 SKIP）。
- **停止条件**：同一项 3 次未通过（通用规则）。
- **风险**
  - GitHub 的 macOS 运行器能否在时限内跑完全部基准（B8 最长等 100 秒），UNKNOWN；跑不完时在 job 里按组拆开，不改阈值；
  - 4.5 的"地址拦截不做域名解析"和 P2 的 D8a 用的是同一个地址策略，改动只做一份。

### P10 卡 3：低延迟

依据：execution-prompts.md:261-286；M13 execution-manual.md:550-578；repair-plan.md:543-560,614。

- **目标**
  - 基准新增"首字延迟分解"一项；
  - 挂一个记忆宫殿、绑一个工作区时，从发送到网关收到请求不超过 150 毫秒；
  - 发送热路径上没有 `sleep`；
  - 流式时每帧最多一次 setState。
- **前置**：P8，整理之后再测量。
- **允许修改**
  - `crates/core/src/run/{runner,prepare}.rs`；
  - `crates/core/src/prompt/{compiler,project_context}.rs`；
  - `crates/store/src/{secrets,tree,messages}.rs`；
  - `crates/core/src/tools/ssh_manager.rs`；
  - `src/app/**`、`src/features/chat/**`；
  - `bench/scenarios/performance.mjs`。
- **具体任务**
  1. **新增**分解测量，只测不改。每一段一个时间点：读历史、取记忆、项目上下文、工具探测、压缩判断、编译、建连接。
  2. 按分解表从最大的一段开始，**逐条修改**（M13 第 1 到 11 条）：
     - 钥匙串缓存：P4 已完成；
     - 只取活动路径；
     - 四件事用 `tokio::join!` 并行；
     - 压缩挪到后台；
     - SSH 探测缓存 30 秒；
     - 删掉 `runner.rs:299` 的 `SPAWN_START_DEFER_MS` 等待；
     - 只编译一次（`runner.rs:422,512`）；
     - 前端：应答一到就插入占位节点，按动画帧合并，流式时轻量渲染。
  3. 每条改动的提交说明里都写改前、改后的数字；没有变好的撤回（execution-prompts.md:280-281）。
- **验收命令**
  - STD 全部；
  - `node bench/run.mjs --only=C --skip-build --label=p10-<n>`，新增的分解项达到 ≤150 毫秒；
  - `rg -n "sleep\(" crates/core/src/run --glob '!**/tests*'` 只剩重试退避（`streaming.rs:249`）。
- **停止条件**：某条优化需要跳过安全检查才能达标 → 禁止，停下（execution-prompts.md:285）。
- **风险**
  - 并行取回的东西要各有一个有名字的超时，超时后告诉用户（execution-prompts.md:271）；
  - 增量的序号依赖 P3。

### P11 卡 4A：浏览空间、每个子运行一个页面、锁、R2 工作树

依据：卡 4 第 1 到 4 项（execution-prompts.md:314-317）；M14 execution-manual.md:583-612；M18 R2（:701-717）。

- **目标**
  - 根运行正常结束后空间还在，只在 M14:586-587 列出的几种情况下关闭；
  - 三个子运行同时浏览三个本地测试站点时，网关记录的三路请求时间有重叠；
  - 两个子运行同时改同一个文件，互不覆盖（benchmark.md:149，必过）；
  - 进入 Ask 关口时，当前运行持有的资源锁数量为 0（断言）；
  - 一个子运行崩溃不会让整批 panic。
- **前置**
  - P10；
  - **读一遍 ego lite 的官方说明**（卡 4 提示词 execution-prompts.md:311）；
  - U10 已实测：本机 ego lite v2.2.1 没有独立配置目录的参数，空间按 profile 共享 cookie 和缓存。契约测试只用专用 profile，由环境变量 `NOEXP_EGO_CONTRACT_PROFILE` 给出（execution-prompts.md:322-326）。
  - **专用 profile（主人决定 2026-12-01，U10）**：本阶段第 0 步由执行方新建，名字是 `noexp-contract`。
    - 按 ego lite 自带说明（`ego-browser skill`）创建，把它的标识 `export NOEXP_EGO_CONTRACT_PROFILE=<标识>`，记进回报；
    - 契约测试只在这个 profile 里打开本机测试站点，结束关闭自己的空间；
    - 不读、不改、不删主人日常 profile 的任何数据；
    - ego lite 不支持按说明创建 profile 时，契约测试和 J4 记"未测：无法创建专用 profile"，写出主人手动创建的步骤，不阻塞本阶段的其他项。
- **允许修改**
  - `crates/drivers/src/ego/**`；
  - `crates/core/src/run/{stage5_hooks（P7 后的新名字）,concurrency,sub_run}.rs`；
  - `crates/core/src/guard/ask_gate.rs`；
  - `crates/drivers/src/workspace_git/mod.rs`；
  - `crates/core/src/tools/delegate.rs`；
  - `bench/lib/server.mjs`、`bench/scenarios/{external,delegation}.mjs`。
- **具体任务**
  1. **修改**空间的生命周期：去掉 `stage5_hooks.rs:172` 在正常结束时的 `finish_space`；空间编号记在对话上。
  2. **修改**锁的粒度：`concurrency.rs:109-125` 改成 `browser:space:{sid}:page:{label}`；工作区读不加锁；写和终端按子运行的工作树加锁；记忆写入按宫殿加锁（M14:599-603）。
  3. **修改**每个子运行的页面：用 `newPage()` 拿自己的页面，结束时关掉。**修改** `script.rs:274,302`，不再只用 `pages[0]`。
  4. **修改** Ask 关口：进入前释放资源锁，回答后重新获取。
  5. **新增** R2：子运行的工作树放在 `<数据目录>/worktrees/<run_id>`，分支 `noexp/<run_id>`（M18:705，规划方修订 2026-12-01：U11）。**复用** `create_worktree`（`workspace_git/mod.rs:333`）的 git 逻辑，把父目录做成参数；用户在界面上手动建的工作树仍放 `<workspace>/.worktrees/<branch>`，两者共用这一个函数。已有的 `create_checkpoint`（:468）作为父运行有未提交改动时的出发点。合回的返回值用枚举：已合并、有冲突（带文件列表）、失败（execution-prompts.md:303）。启动时清理没有主人的工作树，补上 P3 第 7 项剩下的部分。
  6. **修改** `concurrency.rs:195,206,211` 的 `expect`，改成 `Result` 汇总（M14:609）。
  7. **替换**基准 J 组的 ego-browser 桩，改为真实程序的契约测试，只用 `NOEXP_EGO_CONTRACT_PROFILE` 指定的专用 profile，只打开本机测试站点，结束时关闭自己的空间（fix-ledger.md:179，U10）。没有这个变量时 J4 记为 SKIP 并写明原因，不保留桩。`pnpm test` 和默认的基准运行不碰 ego lite。
- **验收命令**
  - STD 全部；
  - `node bench/run.mjs --only=H,J --label=p11`，三路重叠为 true，"两个子运行改同一文件"为 PASS；设了 `NOEXP_EGO_CONTRACT_PROFILE` 时 J4 为 PASS，没设时 J4 是写明原因的 SKIP；
  - 契约测试 `cargo test -p drivers --test ego_contract` 退出码 0（设了专用 profile 时）。这个测试名是 Codex 新增时用的名字。
- **停止条件**：ego lite 官方说明与 M14 不一致，并且影响页面和锁的模型 → 以官方说明为准，写进回报；会改变验收口径的停下。
- **风险**
  - R2 的工作树在数据目录下，P5 生成的沙箱配置要放行本次运行自己的工作树（execution-manual.md:699）；
  - R2 依赖 R3 的存档点，而 R3 排在 P14。这里先复用已有的 `create_checkpoint`；
  - 契约测试会用到主人的 ego lite 程序（在专用 profile 里）。这是"测试不启动用户的浏览器"的唯一例外，前提是主人指定了专用 profile。

### P12 卡 4B：R11 后台命令唤醒、R12 端口转发与重连、R8 点选元素

依据：卡 4 第 5 到 7 项（execution-prompts.md:318-321）；M18 R11（:821-832）、R12（:834-845）、R8（:786-795）、R6 的 inject 入口（:774）。

- **目标**
  - 存在唯一的 `inject(run_id, message)` 入口；
  - 后台测试的失败行出现后 1 秒内 agent 收到通知（benchmark.md:151，计分）；
  - 本机 sshd 或容器上：转发的端口能打开；断开后自动重连，原来的转发恢复，用户被告知。SSH 相关暂缓：起不来时记"未测"，不阻塞（规划方修订 2026-12-01：N1、N2、U12）；
  - R8 要么按 M18 实现，要么在回报里写明"ego lite 暂不支持"，不做替代实现。
- **前置**：P11。
- **允许修改**
  - `crates/drivers/src/{terminal,ssh}/**`；
  - `crates/core/src/run/runner.rs`（inject）；
  - `crates/core/src/tools/{workspace_tools,ssh_manager}.rs`；
  - `crates/drivers/src/ego/**`（R8）；
  - `src/features/{terminal,ssh,browser}/**`、i18n；
  - `bench/scenarios/**`。
- **具体任务**
  1. **新增** `inject`：运行循环在下一次模型调用之前把注入的消息并进历史。
  2. **新增**后台命令：
     - 参数包括后台运行和要盯的正则；
     - 每个后台命令每 10 秒最多唤醒一次；每个对话最多 4 个；
     - 对话删除、应用退出时全部结束；
     - 启动时清理没有主人的后台命令。
  3. **新增**端口转发和取消：用 `ssh -O forward` 和 `ssh -O cancel`，复用已有的主连接（`crates/drivers/src/ssh/client.rs`）。保活参数 15、3；按 1、2、4…最多 30 秒的间隔退避重连；连续失败 5 分钟后停下等用户。
  4. **验证** ego lite 能否在页面里执行脚本并取回结果。能就按 M18:789-795 实现；不能就停在这一项。规划时读到的 ego lite v2.2.1 说明里有 `page.evaluate()`（在页面里执行脚本并返回结果），仍要实际验证一次。
- **验收命令**
  - STD 全部；
  - SSH 的测试只连本机 sshd 或 docker 容器（AGENTS.md:20）：`cargo test -p drivers --test ssh_forward`，期望退出码 0；
  - R11 的计分项为 PASS。
- **停止条件**：不因 SSH 停下。本机 sshd 和容器都起不来时，SSH 两项记为"未测"，写明缺什么，继续做 R11、R8（暂缓，U12）。
- **风险**：ego lite 的 S-03 禁止向模型开放任意脚本执行（fix-ledger.md:63）。R8 的注入脚本必须是固定脚本，不接受模型提供的代码。

### P13 卡 5：插件

依据：execution-prompts.md:335-360；M15 execution-manual.md:615-642；repair-plan.md:577-587。

- **目标**
  - 应用重启后，插件不用重新启用就能直接调用；
  - 两个 agent 同时调同一个插件，互不等待；
  - 取消在 1 秒内生效；
  - `tools/list` 翻页取完全部；
  - `isError` 映射成工具错误；
  - stderr 写进日志；
  - 入口文件被替换后停用插件。
- **前置**：P12。
- **允许修改**
  - `crates/drivers/src/plugin_host/**`；
  - `crates/core/src/tools/plugin_tool.rs`；
  - `crates/app/src/wiring.rs`；
  - `examples/mcp-demo-plugin/**`，仅用于测试夹具；
  - `bench/scenarios/external.mjs`。
- **具体任务**
  1. **修改**生命周期：第一次调用时惰性拉起，之后常驻；空闲 10 分钟回收；崩溃后重启一次。
  2. **修改**并发：去掉 `host.rs:265` 每个插件一把的 `Mutex`；写端加锁，读端由一个任务按 JSON-RPC 的 id 分发应答。收到没登记的 id、或同一 id 第二次应答时，停用插件（execution-prompts.md:343）。
  3. **修改**入口文件校验：只在大小或修改时间变化时才重算哈希（`hash.rs:98`）。
  4. **补全**协议：`nextCursor` 翻页、`isError`、`notifications/cancelled`、超时后杀进程、stderr 写进日志（host.rs:361 现在是 `Stdio::null()`）。
- **验收命令**
  - STD 全部；
  - 用 `examples/mcp-demo-plugin` 起真实进程，覆盖：正常调用、并发调用、调用中杀进程、替换入口文件（execution-prompts.md:358-359）。命令：`cargo test -p drivers --test plugin_host_real`，测试名是新增时用的名字；
  - J 组插件项为 PASS。
- **停止条件**：同一项 3 次未通过（通用规则）。
- **风险**：P5 起测试不再跑在 ISO_SB 里（U6），插件进程按测试配置运行；示例插件只用仓库里的 `examples/mcp-demo-plugin`。

### P14 卡 5.5：R3 每轮存档点、R4 审查面板、R10 一键提交

依据：execution-prompts.md:364-393；M18 R3、R4、R10（execution-manual.md:719-749,810-819）。

- **目标**
  - 退回后文件与那一轮开始前逐字节一致，用户的 HEAD 和索引摘要没有变（benchmark.md:148，必过）；
  - 审查面板的 diff 来自后端；
  - 批注合成一条用户消息，走正常的发送入口；
  - 提交里的文件和用户勾选的一致；
  - 推送每次都问；
  - 没有打 tag 的入口。
- **前置**：P13，以及 P11 的 R2。
- **允许修改**
  - `crates/drivers/src/workspace_git/**`；
  - `crates/app/src/dispatch_workspace.rs`（P7 后的新名字）；
  - `crates/core/src/run/runner.rs`，用于每轮存档的钩子；
  - 新增 `src/features/review/**`，不引用其他 feature；
  - `src/features/workspace/**`、i18n ×3；
  - `bench/scenarios/**`。
- **具体任务**
  1. **修改**已有的 `create_checkpoint`（mod.rs:468）：每轮开始前自动调用。新的存档点挂在 `refs/noexp/checkpoints/<对话>/<轮次>/<存档点编号>`（M18:724，规划方修订 2026-12-01：U13）：每个存档点都是同一深度的叶子引用，同一轮里的多个存档点不会发生 git 引用的目录与文件冲突。现有的 `refs/noexp-checkpoints/<id>` 迁移一次：按库里的存档点记录建新引用、删旧引用；失败时保留旧引用，告诉用户并记日志。退回之前先做一个存档点。
  2. **新增**结构化 diff 接口：替换 `git_diff` 返回字符串的方式（mod.rs:395），有"这一轮"和"整个对话以来"两种范围。
  3. **新增**审查面板和批注：发送时按 `文件路径:行号` 加最多 5 行原文的格式合成消息。
  4. **新增**一键提交：提交说明走唯一的模型调用函数生成；生成失败时让用户自己写；推送走 Ask 关口。
- **验收命令**
  - STD 全部；
  - 测试在临时目录里用真实 git 仓库，覆盖四种情况：有未跟踪文件、有已暂存的改动、空仓库、不是 git 仓库（execution-prompts.md:391-392）；
  - 新增的基准项"退回到某一轮之前"为 PASS。
- **停止条件**：做存档点前后 HEAD 或索引的摘要不同，并且无法定位原因 → 停下。
- **风险**：面板要能和对话左右对调（M17），但对调属于 P17。这里先做成独立面板。

### P15（已移到 P3b）

规划方修订 2026-12-01：U2 — M4 的报错文案与未配网关引导并入卡 1 第 8 项，作为 P3b 紧接 P3 执行。这里不再有任务。

### P16 卡 6A：三种模式、M8 提示词、R9 技能与职位统一、@ 职位

依据：卡 6 第 1 到 3 项（execution-prompts.md:420-423）；M5、M6、M8；M18 R9；repair-plan.md:6.1、6.2。

- **目标**
  - `PermissionMode` 只有三个值，旧设置自动迁移；
  - M5 表里每一格都有一条测试；
  - 规划模式下写类工具不进注册表；
  - 存检查点失败时计划不被批准；
  - `@研究员 …` 不经过主模型判断，直接发起委派；
  - 委派的回复只接受 M8 的 JSON，删掉"以 PASS 开头就算通过"的分支；
  - 提示词里只放技能的名称和说明。
- **前置**：P15；P5 的命令守卫和沙箱已经完成（repair-plan.md:228）。
- **允许修改**
  - `crates/kernel/src/types.rs` 以及生成的绑定；
  - `crates/core/src/{guard,prompt,tools,orchestrate}/**`；
  - `crates/core/src/prompt/templates/**`，新增 v2 模板，v1 保留（M8:247）；
  - `crates/store/src/**`，新增迁移；
  - `crates/app/src/dispatch*.rs`；
  - `src/features/{chat,roles,skills,workflows}/**`、`src/app/**`、i18n ×3。
- **具体任务**
  1. **修改**模式枚举：`Plan, Supervised, AutoEdit, Auto` 改成规划、协作、YOLO。新增迁移，把 Supervised 和 AutoEdit 都映射到协作。判定只写在一个函数里（execution-prompts.md:405）。固定底线从现在的 Deny 改为按 M5：规划拒绝，协作和 YOLO 问；远程端不能批准（execution-manual.md:78，规划方修订 2026-12-01：U8）。
  2. **新增** `submit_plan` 和 `update_plan_step` 两个工具（M5:180-189）。**修改** `dispatch_workspace.rs:641-653`：检查点创建失败时不批准计划。
  3. **新增**模板：L1 v2、规划模式追加段、角色骨架 v2、审核员 v2，文本照抄 M8，不改写。**删除** `delegate_runner.rs:138` 按 PASS 前缀判定的分支。
  4. **新增** R9 的统一格式和唯一一份加载代码：`SKILL.md`，用户级和工作区级；`load_skill(name)`。工作区级技能首次加载前问用户一次。
  5. **新增** `send_message.direct_delegations`，以及前端的 @ 菜单：职位一组、技能一组。
- **验收命令**
  - STD 全部；
  - 新增基准项：在 YOLO 下对工作区外的写入和删除被拒；固定底线仍然拦截；回滚后文件恢复（repair-plan.md:448）；
  - I3 仍为 PASS。
- **停止条件**：旧设置迁移会丢数据 → 停下。
- **风险**
  - glossary.md:8 写"内置 5 角色"，M6 和代码里都是 8 个（CONFLICT，以代码为准）；
  - 测试名里还在用 `auto` 这类旧词，P7 改名后的测试要同步。

### P17 卡 6B：R6 运行中输入、R7 用量显示、M17 面板对调

依据：卡 6 第 4 到 6 项（execution-prompts.md:424-428）；M18 R6、R7；M17；repair-plan.md:6.6。

- **目标**
  - 运行中发送的消息进后端队列并落库，按顺序各有一个终止事件（benchmark.md:150）；
  - 启动时断言没有"已发出但没有对应运行"的消息；
  - 立即插话走 P12 的 `inject`；
  - 每次模型调用后发出用量事件；网关没给就显示"未知"，代码里没有估算分支；
  - 拖动、按钮、快捷键三种方式都能对调面板；重启后布局保持；窄屏退成一栏；"恢复默认"有效；
  - 1280 像素宽度下顶栏能完整显示模型名（repair-plan.md:421）。
- **前置**：P16、P12。
- **允许修改**
  - `crates/core/src/run/**`、`crates/store/src/**`（新增迁移）、`crates/kernel/src/events.rs`；
  - `src/app/**`，新增布局数据；
  - `src/features/chat/**`、i18n ×3。
- **具体任务**
  1. **新增**按对话存的后端消息队列。上一个运行失败或取消时暂停队列，并问用户是否继续（M18:770-771）。
  2. **新增**用量事件，以及输入框旁的占用条，标出 60% 和 80% 两个阈值（M18:780-783）。
  3. **新增**布局数据和 `swap()`（M17:647-665）。读到不认识的结构就用默认布局，并记日志。
- **验收命令**
  - STD 全部；
  - 人工验收：桌面和浏览器两种形态，1280 像素宽度（execution-prompts.md:428）。
- **停止条件**：同一项 3 次未通过（通用规则）。
- **风险**：M17 说的"布局 store"不存在（G-2e）。新建在 `src/app/`，不能放进某个 feature。

---

## Open Issues & UNKNOWN

### 已决（规划方修订 2026-12-01）

原来这里的 15 项待定（U1–U15）和 5 项授权（N1–N5）已全部定案，另加一项 U0（文档冲突的取舍顺序）。每项的依据、改了哪些文档行、仍需主人做的事，见同目录的 `client-decisions.md`。

| # | 结论 | 影响阶段 |
|---|---|---|
| U0 | 三份核心文档冲突时按 repair-plan > execution-manual > execution-prompts 取舍；已经把互相冲突的说法改成一致；executor-spec 的优先级同步改了 | 全部 |
| U1 | D8 拆成 D8a（不代请求回环、私网、链路本地地址，已保存的网关地址除外）和 D8b（不回传上游报错正文），两条都是必过 | P2、P6、P8 |
| U2 | M4 报错文案并入卡 1 第 8 项（P3b，原 P15）；11.5 外围功能合并并入卡 2 第 7 项（P8）；第三步和第九步剩下的内容成为新卡 2.5（P9）；4.5 的阈值已写进 benchmark.md | P3b、P8、P9 |
| U3 | 主人已批准：P1 删除台账断言两行；executor-spec 写明这是唯一的授权例外 | P1 |
| U4 | 主人已同意清理，P4 执行。13:40 实测条目已为 0，P4 只需计数确认，只按 `gateway_api_key:`+16 位十六进制 的模式删，不碰固定账户 | P4 |
| U5 | 安全不能依赖启动方式：系统钥匙串只由 desktop、server 的入口选择，直接 `cargo test` 也碰不到；`pnpm check` 加一项守住 | P4 |
| U6 | 实测：ISO_SB 里嵌套 `sandbox-exec` 失败（退出码 71，外层有任何 deny 规则都失败）。P4 交付测试配置接替 ISO_SB，产出 `p4-noiso`；P5 起不用 ISO_SB | P4、P5 及以后 |
| U7 | R1 只做 macOS；Windows、Linux 本机按"沙箱不可用"处理；SSH 远端不在 R1 | P5 |
| U8 | 固定底线的目标是"问"（M5）；P16 之前保持现有的 Deny（更严），P16 按 M5 改 | P5、P16 |
| U9 | 桌面形态用 `orca computer` 操作开发版窗口（card1-a 已走通），不抢前台；只能靠前台的步骤记"未测"；中文输入法交主人手测（可选） | P6 及以后 |
| U10 | ego lite v2.2.1 没有独立配置目录；契约测试只用专用 profile `noexp-contract`：执行方在 P11 第 0 步新建，用 `NOEXP_EGO_CONTRACT_PROFILE` 指向，不碰主人日常 profile；建不了记未测（主人决定 2026-12-01） | P11 |
| U11 | R2 工作树放 `<数据目录>/worktrees/<run_id>`；复用 `create_worktree`，父目录做成参数；用户手动建的仍在 `<workspace>/.worktrees/`；M10 也统一到数据目录 | P5、P11 |
| U12 | 暂缓（主人决定）：SSH 相关验收记为"未测"，不阻塞任何阶段 | P12 |
| U13 | 存档点引用统一为 `refs/noexp/checkpoints/<对话>/<轮次>/<存档点编号>`，旧引用在 P14 迁移一次 | P14 |
| U14 | 车道的允许路径写进 executor-spec（规则）和 fix-ledger 规划方记录（card1-a/b/c 的实际范围），P0 核对 | P0、P1 |
| U15 | 13:40 实测：三条车道的执行方都已停止；card1-b 没有提交，证据在 P3 复制进 main | P0、P3 |
| N1 | 暂缓（主人决定）：不设置 `NOEXP_ACCEPT_SSH_HOST`，SSH 人工验收记为"未测" | 全部 |
| N2 | 暂缓（主人决定）：不开远程登录；本机 sshd 测试跑不起来记为"未测"，不阻塞 | P12 |
| N3 | 主人已同意清理遗留条目，见 U4 | P4 |
| N4 | 主人已批准：P0 通过（定义见 P0）后合并 card1-a、card1-c | P1 |
| N5 | 不新增凭据。13:40 实测应用已保存的网关密钥已经不在钥匙串里。主人决定（2026-12-01）：网关相关验收直接调 API 测（临时数据目录加 HTTP 命令接口，或 `curl`），不依赖应用里保存的密钥；密钥只复用本机已有配置（环境变量或仓库里已有的 `.env*`），找不到记"未测"。人工验收不得删除或改写已保存的网关配置。做法见 STD 第 6 步 | 全部 |

### 仍要主人本人做的事（都不阻塞任何阶段）

1. P6 时（可选）：亲手在应用里用中文输入法选词按一次 Enter，确认不发送（U9）。不做就记"未测"。

不再需要主人做的：重填网关密钥（N5 改为直接调 API）；指定 ego lite profile（U10 改为执行方新建 `noexp-contract`）。

### 仍然 UNKNOWN、在执行中核实的（不阻塞）

- 钥匙串条目被删除的来源：85 → 1（约 13:16）→ 0（约 13:24），没有归因。
- P2 第 5 项"重合"的最小长度：文档没有给算法，执行方选值并在回报里写明。
- P3：运行轨迹里是否存着全部增量，决定补发要不要先改成增量落库。
- P9：GitHub 的 macOS 运行器能否在时限内跑完全部基准。

### 其他已知差异（不阻塞）

- repair-plan 4.3 仍把 D1、I3 列为不通过，代码和卡 0 显示已通过（CONFLICT，以代码为准）。
- README.md:134 写"回环网关免密钥"，与 X2 的实测结果冲突。修 README 还是修代码，没有卡覆盖。建议执行方记进 fix-ledger 的执行方记录。
- 基准 C8 在 `ps` 不可用时把 0 MB 记为 PASS（`bench/scenarios/performance.mjs:205`），违反 benchmark.md:29"未测不算通过"。P6 修正。
- benchmark.md 第二轮的 K 组（界面）不在 `bench/run.mjs` 的分组里（A 到 J），只能靠人工验收。
- `.worktrees/` 没写进 `.gitignore`（`.gitignore` 全文里没有）。
- main 工作树里卡 0 的证据（`bench/results/card0-*`、`latest-card0-benchmark-core.md` 和对应 JSON）没有提交。`ISO_SB` 和 `$BASE` 都依赖它们。

---

## Out of Scope

- **卡 7**：电脑操作（repair-plan.md:6.3，M7）、远程控制和 Tailscale（6.4，M9）、团队协作（6.5，M10）。execution-prompts.md:435-437 明确"现在不发给执行方"。
- Windows 和 Linux 的验收与新代码（M1 execution-manual.md:20）。没有例外：R1 也只做 macOS（规划方修订 2026-12-01：U7）。
- 签名、三平台安装包、发布流水线（M1:21）。
- 反馈收件箱、活动监控：冻结，不再投入（M1:23）。P8 只删远程上报部分。
- 账号系统、云端服务、组织与权限层级（M1:24）。
- 改版本号、打 tag、push（AGENTS.md:51）。
- 修改规划文档：AGENTS.md、CLAUDE.md，以及 executor-spec.md:16-18 列出的文件。D8 拆分和阈值修改记录已由规划方做完（U1）；台账编号在 P1 之后由规划方做。
- 删除车道工作树和分支（`git branch -D` 被禁止；工作树的清理由用户决定）。遗留钥匙串条目的清理已获同意，按 P4 第 2 项的条件做（N3）。
- 文档里没有要求的架构扩展。比如 M2 的"借鉴开源做法"只供参考，不单独成为任务。
