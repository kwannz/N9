# noexp client：待定事项决策表（U0–U15、N1–N5）

- 规划方修订 2026-12-01。规划方（Claude）出的决定，用于解除 `client-plan.md` 里 Open Issues 对后续 Codex 阶段的阻塞。
- 依据的优先级（主人指定）：repair-plan > execution-manual > execution-prompts。其余文件（benchmark、executor-spec、fix-ledger、AGENTS、CLAUDE）和代码作佐证。代码只用来判断"做了没有"，不推翻文档的目标。
- 行号指 2026-12-01 规划方改完之后的 main 工作树。改动处都有一行 `规划方修订 2026-12-01：<编号>` 标注；表格行的标注写在该行里。
- 实测都是只读命令或一次性的小实验，13:35–13:45 做的。没跑基准，没碰 `bench/results`，没读任何密钥内容，没改代码和测试。
- 主人已定、直接采用的：N4、U3、U4/N3（任务原文），以及 N1、N2、U12 暂缓（协调方 13:4x 转达）。

## 决策表

| 编号 | 结论 | 依据（文件:行号） | 改了哪些文档行 | 影响阶段 | 仍需主人做的事 |
|---|---|---|---|---|---|
| U0 | 三份核心文档冲突时按 repair-plan > execution-manual > execution-prompts 取舍。executor-spec 原来写的是相反的顺序，已改成和主人的一致；冲突的说法已逐条改成一致（U7、U8、U11、U13） | 主人指示；executor-spec.md 原第 19–20 行（旧顺序 prompts > manual > plan） | executor-spec.md:19-22；repair-plan.md:508 | 全部 | 无 |
| U1 | D8 拆成两条必过：**D8a** 服务端代客户端发的请求（连接测试；远程上报的"立即发送"删除前也算）不得发往回环、私网、链路本地地址，已保存的网关地址（协议、主机、端口相同）除外；另有对照项：对已保存网关的"测试连接"照常发出 1 次请求。**D8b** 对已保存网关做连接测试、上游回 500 并带随机标记时，请求确实发出 1 次，应答里没有这个标记 | benchmark.md:131（"下次修订时拆成两条"）；repair-plan.md:117、408；execution-manual.md:120；fix-ledger.md:176；bench/scenarios/security.mjs:106-122（现有测法） | benchmark.md:88-91、132；repair-plan.md:117、408；execution-manual.md:122-123；execution-prompts.md:130、155；fix-ledger.md:176；client-plan P2、P6、P8 | P2（实现和测法）、P6（不再有 D8 例外）、P8 | 无 |
| U2 | 没有卡的事项全部落到卡上：① M4 报错文案与未配网关引导 → **卡 1 第 8 项**，计划里是 P3b（原 P15），紧接 P3；② 11.5"诊断、监控、反馈 / 任务、工作流、定时各合并成一个" → **卡 2 第 7 项**（M12 第 7 点），P8；③ 第三步剩下的（查源码的测试、权限测试换桩、基准进 CI）和第九步"逐条过 4.5" → **新卡 2.5**，P9，4.5 的 7 条阈值先写进 benchmark.md；④ 台账编号入账 → P1 删断言后由规划方做 | repair-plan.md:423-432、486-488、598、609-619；execution-manual.md:155-157；fix-ledger.md:178（"卡 6 前处理"）；execution-prompts.md:128（卡 1 依据含 M4） | execution-prompts.md:128-130、146-148、173-175、182-183、188-190、214-216、223-259（卡 2.5）；execution-manual.md:159-160、540-549；repair-plan.md:434-435、490-491、601-602、621-622；benchmark.md:152-160；fix-ledger.md:178、181-194；client-plan P3b、P8、P9、P15 | P3b、P8、P9 | 无 |
| U3 | 主人已批准：P1 合并后删除 `multitask_full_e2e.rs:564-565` 两行（`ledger_closed == 86`、`ledger_total == 86`），不换成别的常量。这是 executor-spec"不得删除测试"的**唯一授权例外**，已写进 executor-spec。同一测试里 `completeness_pct` 的范围断言间接受台账比例影响，不改，将来失败时交规划方 | repair-plan.md:158、430、664；executor-spec.md:50；crates/server/tests/multitask_full_e2e.rs:564-571；crates/app/src/code_metrics.rs:317-355、507-541 | executor-spec.md:51-53；repair-plan.md:505、665-666；client-plan P1 | P1 | 无（已批准） |
| U4 | 主人已同意清理，放在 P4。**实测 13:40 服务名 `ai.noexp.workspace` 的条目为 0**，84 条遗留条目已经没了（85 → 1 → 0，删除来源未核实）。P4 只计数确认；万一出现，只删账户名为 `gateway_api_key:`+16 位十六进制的条目，从不碰固定账户。基准 S1 的自动计数不算在执行方"每任务两次"里 | fix-ledger.md:177；repair-plan.md:498、520；card1-c `card1c-cleanup.json`（85→1）；card1-a `card1-a-environment-counts.json`（85→0）；`bench/results/p0-evidence/keychain-start.json`（0）；本次 `security dump-keychain` 计数 0 | executor-spec.md:69-72；repair-plan.md:506；fix-ledger.md:177、185；client-plan P4 第 2 项、STD 第 5 步 | P4 | 无 |
| U5 | 要。AGENTS.md:20 覆盖所有自动化测试，安全不能依赖启动方式。系统钥匙串后端只由 desktop、server 两个入口选择；`SqliteStore::open`、测试辅助函数、进程内装配都拿不到它；`pnpm check` 加一项守住；pnpm 注入的环境变量是第二道；基准启动的服务端显式用文件后端。**固定账户和"只在入口选择"必须同一次提交**：固定账户之后，任何测试走到系统钥匙串，写的就是主人真实的那一条 | AGENTS.md:20；execution-prompts.md:141-142；card1-c `secrets.rs` 的 `from_env`（没有环境变量时 `test_mode = cfg!(test)`，只对 store 自己的单元测试生效） | execution-prompts.md:142、148、161-164；executor-spec.md:69-72；client-plan P4、STD 第 2 步 | P4 | 无 |
| U6 | **实测：在 ISO_SB 里嵌套 `sandbox-exec` 失败**：`sandbox_apply: Operation not permitted`，退出码 71。外层只要有一条 deny 规则就失败（6 条逐条试过），只有完全不带 deny 的外层能嵌套；不嵌套时，"只放行工作区"的配置能拦住工作区外的写入。结论：R1 之后不能再用 ISO_SB。P4 交付的测试配置接替它（钥匙串、临时数据目录、测试配置下不找用户的 ego-browser），P4 收尾产出 `p4-noiso`，P5 起测试和基准在 ISO_SB 外跑 | `bench/results/card0-2026-12-01T04-43-48Z/automation.sb`；execution-manual.md:683；本次实验（见文末"实测记录"） | execution-manual.md:699-700；execution-prompts.md:161-164、182；fix-ledger.md:186；client-plan R-ISO、STD 第 2、3 步、P4、P5 | P4、P5 及以后 | 无 |
| U7 | R1 只做 macOS（`sandbox-exec`）。Windows、Linux 本机按"沙箱不可用"处理（告诉用户、命令一律问、记日志），不写 bubblewrap。SSH 远端不在 R1，远端命令按 M3 守卫和 M5 表"问"。M18 和卡 1 里的 bubblewrap 写法作废 | repair-plan.md:9（个人自用，范围收窄）；execution-manual.md:20（M1）对 684（原"Linux 本机和 SSH 远端：bubblewrap"）；execution-prompts.md:168-169；repair-plan 6.7 R1 只说"终端命令" | execution-manual.md:20、684-686；execution-prompts.md:168-169、182；client-plan P5、Out of Scope | P5 | 无 |
| U8 | 固定底线的目标是"问"：规划拒绝，协作和 YOLO 问，远程端不能批准。过渡：P16（卡 6 第 1 项）之前代码保持现有的 Deny（比目标严，不算静默降级）；P16 按 M5 改，表里每格一条测试 | execution-manual.md:71、171（M5"固定底线：拒绝/问/问"）；repair-plan.md:225、274（远程端不能"批准"，说明本机可以批准）；card1-a `8d7d417` 提交说明（保留 Deny） | execution-manual.md:78-79；execution-prompts.md:421、431-432；client-plan P5、P16 | P5、P16 | 无 |
| U9 | 桌面形态用 `orca computer` 操作 `pnpm tauri dev` 的窗口，按元素序号和 `set-value` 操作，不抢前台，不加 `--restore-window`；card1-a 已经用这个办法走通终端的四种情况。卡 0 失败是因为当时用的工具选不中开发版进程。窗口在别的桌面空间时，指针点击会被拒（`background_unavailable`），这类步骤记"未测"并写复现步骤。同一时间只运行一个 noexp 实例（数据锁）；13:40 时锁文件里的进程已经不在。打包版只作后备。真实的中文输入法没法模拟，交主人手测（可选） | `card0-.../desktop-ui-blocker.txt`；card1-a `bench/results/card1-a-desktop-acceptance.txt`、`card1-a-scope-blockers.txt`；card1-c `18a1e20` 提交说明（数据锁）；repair-plan.md:656（第 5 步含中文输入法） | executor-spec.md:84-87；client-plan STD 第 6 步、P6 | P6 及以后 | P6 时可选：手测一次中文输入法选词按 Enter 不发送 |
| U10 | **实测：本机 ego lite v2.2.1 没有独立配置目录的参数**。命令行只有 `--ego-server-name`，用来连接一个已命名的服务；说明写着空间创建时选 profile，同一 profile 的 cookie 和缓存与用户自己的标签页共用。所以"独立的浏览器配置目录"改为"专用 profile"，由 `NOEXP_EGO_CONTRACT_PROFILE` 给出；契约测试只开本机测试站点，结束关闭自己的空间。`pnpm test` 和默认基准不碰 ego lite。这是"测试不启动用户浏览器"的唯一例外。**主人决定（2026-12-01，协调方转达）**：专用 profile 由执行方在 P11 第 0 步新建，名字 `noexp-contract`，按 ego lite 自带说明创建，用 `NOEXP_EGO_CONTRACT_PROFILE` 指向它；不读、不改、不删主人日常 profile 的任何数据。建不了时，契约测试和 J4 记"未测：无法创建专用 profile"，写出主人手动创建的步骤，不保留桩。仓库文档 execution-prompts.md:322-326、executor-spec.md:74-75、fix-ledger.md:187 里"主人指定"的措辞待规划方同步 | execution-prompts.md:322（原"独立的浏览器配置目录"）；fix-ledger.md:179；`ego-browser --help`；`ego-browser skill` 第 44 行（profileId）；`~/.agents/skills/ego-browser/references/clearing-state.md:3`；automation.sb 第 7 行 | execution-prompts.md:322-326、330-331；executor-spec.md:74-75；fix-ledger.md:187；client-plan P11 | P11 | 无（主人决定：执行方新建 `noexp-contract`） |
| U11 | R2 子运行的工作树放 `<数据目录>/worktrees/<run_id>`，分支 `noexp/<run_id>`（以 M18 为准）。复用现有 `create_worktree` 的 git 逻辑，把父目录做成参数，不写第二份；用户在界面上手动建的工作树仍在 `<workspace>/.worktrees/<branch>`。M10（卡 7）统一到 `<数据目录>/worktrees/member-<id>`。R1 的配置要单独放行本次运行自己的工作树（它在被拒读的数据目录下） | execution-manual.md:705（R2）、478（M10 原写法）、680（数据目录不可读）；crates/drivers/src/workspace_git/mod.rs:331-360；crates/app/src/dispatch_workspace.rs:227（用户手动建工作树的入口） | execution-manual.md:478-479、699-700、706-707；client-plan P5、P11 | P5、P11 | 无 |
| U12 | 暂缓（主人决定）：SSH 相关验收记为"未测"，不阻塞任何阶段。P12 的 SSH 测试跑不起来就记"未测"，继续做 R11、R8 | 协调方转达的主人决定；AGENTS.md:20 | repair-plan.md:507；executor-spec.md:82-83；execution-prompts.md:326、331；client-plan STD 第 6 步、P12 | P12 | 无（暂缓） |
| U13 | 存档点引用统一为 `refs/noexp/checkpoints/<对话>/<轮次>/<存档点编号>`。原写法 `<对话>/<轮次>` 在同一轮有多个存档点（每轮自动、退回前、手动、计划批准时）时会发生 git 引用的目录与文件冲突，所以加一层，所有存档点都是同一深度的叶子。代码里的 `refs/noexp-checkpoints/<id>` 在 P14 迁移一次，失败保留旧引用、告诉用户并记日志 | execution-manual.md:724（R3）；crates/drivers/src/workspace_git/mod.rs:30、468-510 | execution-manual.md:724-728；client-plan P14 | P14 | 无 |
| U14 | 车道规则写进 executor-spec：在车道里只改派发时写明的路径，越界的写进回报；允许路径由规划方在派发前写进 fix-ledger 的规划方记录。card1-a、card1-b、card1-c 的实际范围（按提交说明和 diff）已记进 fix-ledger，P0 第 7 步按它核对 | card1-a `1b2a4bf:bench/results/card1-a-scope-blockers.txt`；各车道提交说明；`git diff --name-only main...card1-a/card1-c` | executor-spec.md:38-40；fix-ledger.md:189-192；client-plan P0 第 7 步 | P0、P1 | 无 |
| U15 | **实测：三条车道的执行方都已停止**。13:40 没有工作目录在 `.worktrees/` 下的 codex 进程（唯一在跑的 codex 工作目录是 main，正在跑 `bench/run.mjs --label=p0-main`）。最后写入：card1-a 13:24:41，card1-b 12:57:20，card1-c 13:16:03。card1-b 是 0 个提交、不合并，它的证据在 P3 第 1 步复制进 main 再用 | `ps`、`lsof -d cwd`、文件修改时间；`bench/results/p0-evidence/state.txt` | fix-ledger.md:188；client-plan C9 行、P0 前置、P3 第 1 步 | P0、P3 | 无 |
| N1 | 暂缓（主人决定）：不设置 `NOEXP_ACCEPT_SSH_HOST`；SSH 人工验收一律记"未测：缺 NOEXP_ACCEPT_SSH_HOST"，不阻塞 | AGENTS.md:59；executor-spec.md:79 | repair-plan.md:507；executor-spec.md:82-83；client-plan P-d 行、STD 第 6 步 | 全部 | 无（暂缓） |
| N2 | 暂缓（主人决定）：不开 macOS 远程登录。13:40 观察到本机 22 端口没有监听、Docker 守护进程在运行，只作记录，不再核实 | AGENTS.md:20 | repair-plan.md:507；client-plan P-a 行、P12 | P12 | 无（暂缓） |
| N3 | 主人已同意清理遗留条目，见 U4（实测已为 0） | fix-ledger.md:177 | 同 U4 | P4 | 无 |
| N4 | 主人已批准：P0 通过后合并 card1-a、card1-c。"P0 通过"的定义：P0 验收三条都满足，并且 `p0-card1a`、`p0-card1c` 相对 `p0-main` 没有新增的必过项 FAIL（ISO_SB 下测不了的 J 组、C8 除外）。声称与实测不一致只记录，不挡合并 | repair-plan.md:657（11.8 第 6 步"由你决定是否合并"） | repair-plan.md:504；client-plan P0"P0 通过的定义"、P1 前置 | P1 | 无（已批准） |
| N5 | 不新增凭据。**实测 13:40 应用已保存的网关密钥不在了**：钥匙串里查不到固定账户 `gateway_api_key`（`security find-generic-password` 退出 44），真实数据目录里也没有降级文件 `.noexp_secret`；card1-a 在 13:12 还用过真实网关。<br>**主人决定（2026-12-01，协调方转达）**：网关相关验收**直接调 API 测**，不依赖应用里保存的密钥。<br>**做法**：用临时数据目录启动 server，带 `NOEXP_SECRET_BACKEND=file`；经 HTTP 命令接口（与基准相同的握手）调 `save_config` 写入网关地址和密钥，再走成功、失败（不存在的模型名）、取消；需要对照时用 `curl` 直接请求网关 `/v1/models`。<br>**密钥来源**：只复用本机已有配置，即执行方进程的环境变量或仓库里已有的 `.env*`，只按名字找。<br>**密钥处理**：不打印，不放进命令行参数，不写进日志、提交、回报，不写系统钥匙串，临时数据目录用完就删。找不到就记"未测：本机无可复用的网关密钥"。<br>**规划方 14:1x 实测**：仓库没有 `.env*`，规划方进程的环境变量名里没有网关密钥，执行方要在自己的环境里再查一次。<br>**仍然有效**：人工验收不得删除或改写已保存的网关配置；"未配网关"的空状态用临时数据目录走。<br>仓库文档 executor-spec.md:81、fix-ledger.md:185、193 里"主人重填之前记未测"的措辞待规划方同步 | AGENTS.md:50、59；card1-a `186f9e3` 提交说明（真实 ai.noexp.net）；本次钥匙串查询；`~/Library/Application Support/ai.noexp.workspace/` 文件列表 | executor-spec.md:81；fix-ledger.md:185、193；client-plan P-e 行、STD 第 6 步、P3b 第 4 项、P1 第 8 步、P6 第 4 步、已决 N5 行 | 全部阶段的人工验收 | 无（主人决定：直接调 API，不再需要重填） |

## 仍需主人做的事（全部清单）

1. **U9（可选）**：P6 时亲手用中文输入法选词按一次 Enter，确认不发送。

已经撤销、不再需要主人做的（主人决定 2026-12-01，协调方转达）：
- **N5**：重填网关密钥。改为直接调 API，密钥只复用本机已有配置。
- **U10**：指定 ego lite profile。改为执行方在 P11 第 0 步新建 `noexp-contract`。

SSH（N1、N2、U12）按主人决定暂缓，不需要任何操作。

## 实测记录（只读命令和一次性实验）

- **钥匙串**（U4、N5）：`security dump-keychain | grep -c '"svce"<blob>="ai.noexp.workspace"'` → 0（同一次输出里共有 95 个带服务名的条目，说明命令本身能读到钥匙串）。`security find-generic-password -s ai.noexp.workspace -a gateway_api_key`（不带 `-g`，不读密钥）→ 退出 44。真实数据目录只有 `logs/`、`noexp.lock`、`noexp_workspace.db`、`palaces/`，没有 `.noexp_secret`。应用日志里没有钥匙串相关的记录。
- **嵌套沙箱**（U6），在规划方 shell 外、临时目录里：
  - 不嵌套：只放行 `ws/` 的配置 → `ws/` 写入成功；`outside/` 写入 `Operation not permitted`；
  - `sandbox-exec -f automation.sb sandbox-exec -p <同一配置> …` → `sandbox-exec: sandbox_apply: Operation not permitted`，退出 71；
  - 外层是 `(allow default)` 且不带 deny → 嵌套成功（退出 0）；外层只加 automation.sb 里任意一条 deny（6 条逐条试）→ 都是 71；
  - 实验目录已删除。
- **ego lite**（U10）：`~/.local/bin/ego-browser` → v2.2.1，Mach-O。`--help` 没有配置目录参数，只有 `--ego-server-name=<name>`。`ego-browser skill` 第 44 行写 profileId 只在创建空间时生效；`references/clearing-state.md:3` 写同一 profile 的 cookie 和缓存与用户自己的标签页共用。没有启动浏览器。
- **车道**（U15）：`ps` 加 `lsof -d cwd`：codex 进程的工作目录只有 `/Volumes/ROG ESD-S1C Media/sub2api`（别的项目）和 main（P0 正在跑 `bench/run.mjs --label=p0-main`）。三棵车道工作树的最后修改时间见表。
- **桌面实例**（U9）：没有安装的 noexp.app；`noexp.lock` 记的进程 89319 已经不在。
- **SSH / Docker**（N2，主人暂缓之前已经看到的，只作记录）：`nc -z 127.0.0.1 22` 失败；`docker version` 显示服务端 29.9.3。

## 没有处理的相邻事项（不在 U/N 范围内，不阻塞）

- benchmark.md:133 I5a"下次修订时只对'自动'模式计分"还没改。它是计分项，不影响必过。
- repair-plan 4.3 仍把 D1、I3 列为不通过，代码和卡 0 显示已经通过。计划里"其他已知差异"一节已有记录。
- 钥匙串条目被删除的来源没有归因。
