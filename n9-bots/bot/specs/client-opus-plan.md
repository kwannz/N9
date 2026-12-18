任务：只读规划。基于 client 仓库的文档与实际代码，产出一份可由 Codex 直接逐阶段执行的开发与验证计划。不改任何仓库文件，不写实现代码。

工作树：/Volumes/ROG ESD-S1C Media/client（分支 main，当前工作树，不新建分支）。

输入（必须全部阅读并引用）：
- docs/repair-plan.md
- docs/execution-manual.md
- docs/execution-prompts.md
- docs/benchmark.md
- CLAUDE.md
- 实际代码与当前状态：git status、git log -20、未提交改动、文档里提到的每个文件/模块/命令。文档与代码不一致时以代码为准，并标注差异。

步骤：
1. 列出文档中明确的目标、约束、验收标准、已知缺陷、依赖。每条带 文件+章节/行号。无法从文档或代码得出的标 UNKNOWN。
2. 对照代码核实每一项现状：DONE（已实现，附代码位置证据）/ PARTIAL / TODO / CONFLICT（文档与代码矛盾）。
3. 把剩余工作拆成有序阶段，每阶段一个 Codex 任务，包含：
   - 目标（可客观验证的成功标准）
   - 前置条件与依赖阶段
   - 允许修改的文件范围
   - 具体任务（动词：提取、对比、修改、新增、验证；禁止“仔细检查”“考虑”）
   - 验收命令（测试/构建/lint/benchmark 的确切命令与期望结果）
   - 停止条件
   - 风险与故障模式（仅限文档或代码可推导的）
4. 明确 Out of Scope。
5. 复用原则：复用仓库已有的数据、代码、配置、.env/密钥与已登录的 CLI，不新增凭据、不要求重新授权；计划里任何需要新密钥或新授权的步骤标 UNKNOWN 并单列。

输出：
- 把完整计划写到 /Users/leon/.orca/bots/bot/plans/client-plan.md（不要写进仓库）。
- 结构固定：Executive Summary（≤15 行）/ Status vs Code（表）/ Phase Breakdown（每阶段一个 Codex 任务）/ Open Issues & UNKNOWN / Out of Scope。
- worker_done 报告里给出 Executive Summary、阶段数、UNKNOWN 列表、计划文件路径。

禁止：修改仓库任何文件、提交、push、开 PR；未引用证据的声明；文档未要求的架构扩展。完成后停止。
