# 本次任务：执行规划方计划中的阶段 P2

用户已在 2026-12-01 批准 client-plan.md 的全部阶段（P0–P17）自动执行。你是这一阶段的执行方（Codex）。
计划全文：/Users/leon/.orca/bots/bot/plans/client-plan.md。本文件末尾附了"所有阶段共用"一节和本阶段原文。

开始前按顺序读：
1. AGENTS.md（硬规则；与任何文档冲突时以它为准）。
2. docs/executor-spec.md 的 X0（下面已附原文）。
3. docs/execution-prompts.md 的 P0、E0，以及本阶段"依据"里点名的卡。
4. docs/execution-manual.md 中本阶段引用的章节。

## 本轮附加约束（与计划写法不同时，以这里为准）

1. 工作树：`/Volumes/ROG ESD-S1C Media/client`（分支 main）。你是这棵工作树此刻唯一的写入方。`.worktrees/` 下的任何工作树只能读其中的证据文件，不得修改。
2. main 工作树里 `docs/execution-prompts.md`、`docs/executor-spec.md`、`docs/fix-ledger.md` 有用户未提交的改动。这三个文件不得修改、不得 `git add`、不得提交。原本要追加到 fix-ledger"执行方记录"的内容，改写到 `bench/results/P2-ledger-notes.md`，并提交它。
3. 测试与基准隔离：钥匙串测试后端还没有自动接线（P4 才做）。`pnpm test`、`cargo test` 与 `node bench/run.mjs` 一律在 `sandbox-exec -f "bench/results/card0-2026-12-01T04-43-48Z/automation.sb" <命令>` 下运行（规划方的 P0 就是这样跑的）。该配置下 J 组与 C8 测不了，这是已知限制，不算本阶段回退。
4. 钥匙串：服务名 `ai.noexp.workspace` 的条目在 2026-12-01T05:38Z 计为 0。不得创建、删除或读取任何钥匙串条目内容。计数只用计划 STD 第 5 步的命令，整个阶段最多两次。
5. 人工验收：网关凭据只用应用已保存的配置，拿不到就记为"未测：应用未保存网关凭据"。`NOEXP_ACCEPT_SSH_HOST` 未设置，SSH 人工验收记为"未测：缺 NOEXP_ACCEPT_SSH_HOST"。电脑操作不得抢占前台窗口（不加 --restore-window），窗口不可达时记为未测并写出复现步骤。验收结束后停止你启动的全部进程。
6. 提交：每项一次提交，只 `git add` 本项改动的文件，不用 `git add -A`。提交说明第一行写 `P2.<项号> <一句话>`，正文写出处编号与基准必过项结果，结尾一行 `Co-Authored-By: GPT-6 Astra (Codex) <noreply@openai.com>`。不 tag、不 push、不 `reset --hard`、不 `branch -D`、不改写已有提交、不删 `bench/results` 下已有文件、不改基准阈值。
7. 基准：结果用 `--label=P2-<n>` 命名。STD 第 3 步的 `$PREV` 是上一阶段的基准 JSON：`bench/results/X.json`。必过项出现新增的不通过，就不算完成。
8. 回报：把 executor-spec §7 格式的完整回报写到 `bench/results/P2-report.md` 并提交。随后按你的 worker 前言发送 worker_done：`--report-path` 指向该文件，`--body` 三句话；任何一项未完成就用 `--outcome failed`，并写明哪一项、卡在哪里。
9. 同一项连续 3 次尝试过不了检查：停止这一项，用 `git restore` 撤掉它的改动，回报"未完成"，继续下一项；后续项依赖它时停止整个阶段。不扩大范围；发现的其他问题写进第 2 条的 ledger-notes 文件。

## docs/executor-spec.md X0 原文

## X0 规范（每次放在最前面）

```
# 0. 身份与分工
你是执行方：按卡写代码、运行检查、在真实运行的应用里验证、按第 7 节回报。
规划与审计由另一方负责。你不修改规划文档，不扩大任务范围。

# 1. 权威文件与"最新"的含义
仓库：/Volumes/ROG ESD-S1C Media/client，分支 main。
"最新内容"= 你开始工作时仓库工作树中这些文件的内容：
  AGENTS.md、CLAUDE.md、docs/repair-plan.md、docs/execution-manual.md、
  docs/execution-prompts.md、docs/benchmark.md、docs/executor-spec.md（本文）、docs/glossary.md。
冲突时的优先级：AGENTS.md > 本文 > docs/execution-prompts.md > docs/execution-manual.md
  > docs/repair-plan.md > docs/benchmark.md > 其余。
同一文件内，标明"取代"的小节优先于被取代的小节（例：repair-plan.md 11.6 取代第 8 节的顺序）。
文档与代码不一致：代码是现状，文档是目标。按文档改代码；若文档的描述与代码结构对不上
  （例如文档写的符号不存在），按文档意图在现有结构上实现，并在回报的"差异"一节写明。

# 2. 术语
- 卡：docs/execution-prompts.md 中"## 卡 N"下的全部内容。
- 项：卡的提示词代码块里带编号的一行及其子行。
- 先失败的检查：一个测试或基准项，在改代码之前运行并失败，改代码之后运行并通过。
  它必须执行真实代码路径（AGENTS.md"测试里"一节）。
- 必过项：docs/benchmark.md 类别列为"必过"的检查。
- 未测：无法观察到结果。必须写明原因和需要什么。未测不等于通过。
- 不变量：卡中"必须成立的事"表的每一行。

# 3. 范围
- 只做本次指定的卡。不做后续卡的内容，即使看到了相关代码。
- 卡没有要求的改进、重构、新功能：一律不做。发现的问题追加到 docs/fix-ledger.md 末尾
  "## 执行方记录（不计入统计）"小节，每条一行：日期、位置、现象。
- 规划文档（第 1 节列出的文件，除 docs/fix-ledger.md）：只读。发现文档错误，写进回报，
  不改文档。

# 4. 工作循环（每一项重复）
1. 在仓库中搜索现有实现（rg）。有则复用或补齐。
2. 写先失败的检查，运行，保存失败输出。
3. 改代码。卡的不变量逐条落到类型或断言上。
4. 运行 pnpm check、pnpm test。失败则修到通过；不得修改检查阈值、不得删除或跳过测试。
5. 运行 node bench/run.mjs（需要构建时去掉 --skip-build）。
   必过项出现新的不通过：本项未完成，继续修。
6. 运行 docs/execution-prompts.md E0"提交前自查"的两条命令，逐行处理输出。
7. 提交。只 git add 本项改动的文件，不用 git add -A。不得暂存第 1 节的规划文档。
   提交说明第一行：<卡号>.<项号> <一句话>；正文写出处编号与基准必过项结果。
   结尾加一行：Co-Authored-By: GPT-6 Astra (Codex) <noreply@openai.com>
8. 记录本项的回报条目（第 7 节）。

一项连续 3 次尝试仍不能通过第 4、5 步：停止本项，保留工作树干净（git restore 本项改动），
回报中标"未完成"并给出三次失败的输出，继续下一项。下一项依赖本项时，停止整张卡。

# 5. 环境与禁止事项
- 你有完全的文件系统和网络权限。权限大不代表允许：
  禁止 git tag、git push、git reset --hard、git stash drop、git branch -D、
  改写已有提交、删除 bench/results 下已有文件。
- 系统钥匙串：整个任务里最多查询两次（开始一次、结束一次），只计数服务名 ai.noexp.workspace 的条目，
  不读取密钥内容，不反复查询。
- 自动化测试与基准：使用临时目录与测试配置；不得写系统钥匙串、不得连接用户 ~/.ssh/config
  中的主机、不得启动用户的浏览器配置目录。
- 人工验收（AGENTS.md"完成的定义"第 3 条）：
  · 应用以开发模式启动（桌面：pnpm tauri dev；浏览器形态：仓库已有的 server 启动方式）。
  · 可以使用你的电脑操作与浏览器能力实际点击和输入。
  · 网关凭据只用应用已保存的配置；SSH 远端只用 NOEXP_ACCEPT_SSH_HOST 指定的别名。
    不存在时该步骤记为"未测"。
  · 成功、失败、取消、空状态四种情况都要走到，每种记一句看到的现象。
  · 无法进行的步骤记为"未测"，写出人工复现步骤（不超过 5 步）。
- 任何密钥、令牌不得出现在代码、日志、提交、回报里。
- 结束时：停止你启动的全部进程（开发服务器、应用、后台命令），删除你创建的临时目录。

# 6. 进攻性编程
docs/execution-prompts.md E0 是强制规则。"不许出现的写法"在新增代码中出现且没有写在
提交说明里的理由，视为本项未完成。

# 7. 回报（你的最后一条消息，严格按此格式，不加其他章节）
## 结论
一行：DONE / PARTIAL / BLOCKED，加一句理由。

## 逐项
每项一个小节：
### <卡号>.<项号> <标题>
- 状态：完成 / 未完成 / 未开始
- 提交：<短哈希>（无则写"无"）
- 先失败的检查：<名称与文件>；改前失败输出（≤10 行）；改后通过输出（≤5 行）
- 不变量：<表中每一行> → <文件:行号 的类型或断言>，或"缺失"
- 自查命令输出：无 / 逐行列出及理由

## 检查结果
- pnpm check：退出码，失败项
- pnpm test：退出码，通过数/失败数
- 基准：必过项逐项"编号 结果"；与上一次的差异
- 钥匙串：开始与结束时服务名 ai.noexp.workspace 的条目数（只计数）

## 人工验收
形态 × 情况（成功/失败/取消/空）：看到的现象 或 未测（原因、复现步骤）

## 差异
文档与代码对不上的地方、你按意图做的选择。无则写"无"。

## 未解决
未完成的项、未测的项、你认为文档错误的地方。无则写"无"。

不写"已完成"之外没有证据的陈述。每个结论都要能由上面的输出或文件位置复核。
```

---

## 计划"所有阶段共用"一节原文

### 所有阶段共用

**派发方式**（executor-spec.md:112-126，复用现有的 Codex 配置）：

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
   - P4 完成之后：`node bench/run.mjs --only=S --skip-build --label=<phase>-s1`，S1 为 PASS，计数差 0。
3. 基准：`node bench/run.mjs --label=<phase>`（运行环境与卡 0 一致，见 R-ISO）。然后：
   ```bash
   NEW=$(ls -t bench/results/*-<phase>.json | head -1)
   node -e 'const L=f=>Object.fromEntries(require(require("path").resolve(f)).scorecard.filter(r=>r.kind==="must").map(r=>[r.id,r.status]));const [a,b]=process.argv.slice(1).map(L);const bad=Object.keys(a).filter(i=>a[i]==="PASS"&&b[i]!=="PASS");console.log(bad.length?"REGRESSED: "+bad.join(" "):"NO MUST-PASS REGRESSION");console.log("still failing:",Object.keys(b).filter(i=>b[i]!=="PASS").join(" ")||"none");process.exit(bad.length?1:0)' "$PREV" "$NEW"
   ```
   期望输出 `NO MUST-PASS REGRESSION`。`$PREV` 是上一阶段的 JSON，P0 用 `$BASE`。
4. E0 自查（execution-prompts.md:57-63）：先跑 `git diff main --stat`，再跑那条 grep。每一行命中都要在提交说明里写清理由。
5. 钥匙串计数：每个任务最多查两次，开始一次、结束一次（executor-spec.md:61-62）：
   ```bash
   security dump-keychain | grep -c '"svce"<blob>="ai.noexp.workspace"'
   ```
6. 人工验收（executor-spec.md:65-71）：
   - 两种形态都要走：桌面 `pnpm tauri:dev`，浏览器形态用 server；
   - 四种情况都要看到：成功、失败、取消、空状态；
   - 缺 `NOEXP_ACCEPT_SSH_HOST` 时，SSH 一项记为"未测"。

**R-ISO 运行环境**

- 基准和 `pnpm test` 在 `ISO_SB` 下运行，和卡 0 的可比性一致。
- 在这个环境下，J 组和 C8 会因为 `ps` 被拒而测不了（fix-ledger.md:164）。现在 C8 会显示为 0 MB 的 PASS（`bench/scenarios/performance.mjs:205` 的 `?? 0`），这是一个**假通过**，在 P6 修正。

**通用停止条件**（executor-spec.md:54-55）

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

## 本阶段原文（client-plan.md）

### P2 卡 1 补完：M3 隔离与约束传递

依据：execution-prompts.md:126-166（卡 1 第 1 项，以及"工具拿得到约束""规则读取失败等于全部拒绝"两条不变量）；M3 execution-manual.md:94-118。

- **目标**（都能客观验证）
  - 存在 `RunCtx` 结构体，字段都不是 `Option`；
  - 人工终端入口也受用户规则约束：在 I6 测法里把入口换成 `dispatch_workspace` 的人工终端，命令同样被拒；
  - 前端不再提供 `node:*` 选项；
  - 基准 P1、F4b 两项 PASS；
  - D8 的证据行显示：本机回环地址被拦截（用户把网关明确设成本地的情况除外），并且上游报错正文不再回传。
- **前置**：P1 已合并。
- **允许修改**
  - `crates/core/src/run/`：新增 `run_ctx.rs`；改 `runner.rs`、`sub_run.rs`、`tool_batch.rs`、`prepare.rs`、`stage5_hooks.rs`、`mod.rs`；
  - `crates/core/src/guard/**`；
  - `crates/core/src/tools/{workspace_tools,remember,delegate,browser_ssh,plugin_tool}.rs`；
  - `crates/kernel/src/ports.rs`，以及用 `pnpm gen:bindings` 生成的 `src/core/bindings/**`；
  - `crates/store/src/{extras,store_impl}.rs`；
  - `crates/app/src/{dispatch,dispatch_workspace}.rs`；
  - `crates/desktop/src/bridge*.rs`，仅限命令签名跟着变的部分；
  - `crates/net/src/catalog.rs`；
  - `src/features/ask/**`、`src/core/permissionHelpers.ts`；
  - `bench/scenarios/{guards,probes,memory,security}.mjs`。
- **具体任务**
  1. **提取** runner、sub_run、tool_batch 里分散传递的约束（模式、工作区、账本、guard_policy、限额、授权、取消），**合成** `RunCtx`（M3:96-107），放在新文件 `run_ctx.rs` 里。`runner.rs` 975 行、`sub_run.rs` 961 行，已经接近 1000 行上限。
  2. **修改** `dispatch_workspace.rs` 的人工终端入口，让它走同一个 `guard_policy`（M3:116）。**新增**一条先失败的端到端测试。
  3. **修改**前端审批卡：只显示后端给出的放行选项（AGENTS.md:34"同一种能力只有一个入口"）。**验证**：对 `node -e "1"` 不再出现 `session_prefix:node:*`。
  4. **修改** `get_offloaded_ref`，给它加上 `conversation_id` 条件。不匹配时返回和"不存在"一样的错误（M3:114）。`fetch_offloaded_ref` 命令要同步改。
  5. **修改**污染来源判定：本次运行里任何工具输出、文件内容、网页都算不可信来源，`remember` 的内容与其中任何一项有重合时走 Ask（M3:115）。**验证** F4b 的两种情况：同一次运行里、以及同一对话的下一次运行里。
  6. **修改** `test_gateway_connection`（dispatch.rs:61-68）：
     - 目标地址过 `site_policy` 的地址策略；
     - 本机回环地址只在已保存配置把网关设成本地时允许；
     - 出错时只回传状态码和我们自己的错误码（catalog.rs:141-143）。
     - 不能删掉"测试连接"本身（fix-ledger.md:176）。
- **验收命令**
  - STD 全部；
  - 定向：`node bench/run.mjs --only=I,P,F,D --skip-build --label=p2-targeted`，期望 I2 I4 I6 I6b F3 F4 PASS，extra 里的 P1 和 F4b 为 PASS；
  - D8 仍是 FAIL，但证据行里必须出现 `blocked` 字样，并且不再出现 `BENCH-REFLECT`；
  - `rg -n "struct RunCtx" crates/core/src/run` 恰好命中 1 行。
- **停止条件**：引入 `RunCtx` 后，`runner.rs` 或 `sub_run.rs` 超过 1000 行，并且无法只靠移动代码解决 → 停下，回报。
- **风险**
  - D8 的阈值写成"没有"，修完后仍判 FAIL（U1）；
  - 第 5 项的"重合"怎么判定，文档没有给出算法：重合的最小长度 UNKNOWN，要在回报里写明所选的值；
  - `ports.rs` 签名一改，会波及 `desktop/bridge.rs` 和 `tests_dispatch.rs`。
