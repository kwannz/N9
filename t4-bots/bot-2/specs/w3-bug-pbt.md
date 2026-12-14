你是 Orca 中被派出的 worker (pi agent)。

目标仓库: /Volumes/ROG ESD-S1C Media/pro-sub2api, 基线分支 pro-main。这是 NOEXP 商用定制版 sub2api (Rust): 上游 sub2api v0.2.28 + 商用逻辑(计费/额度、$5最低充值门槛、0.6折、Fast分组、防503) + 上游 API key 轮换逻辑 + 风控逻辑。

上一轮已合入 commit a2c27ea65 (修6个商用P0/P1 bug + Rapid PBT suite + 100x benchmarks + 7个TLA+证明)。先读 git log、上一轮 PBT suite 和相关文件, 在它的基础上做增量, 不重写已有测试。

任务: 把我们修过的每一个 bug 变成一个属性测试。

做法:
1. 从 git log 枚举所有已修复 bug: fork 点之后的商用修复、6 个 P0/P1、上游 hotfix (如 sse-reader-panic-recovery、non-streaming-response-usage、retry-limit-log-semantics 等)。
2. 对每个 bug 写一个 Rapid property test: 编码该 bug 违反的不变量(回归 + 可泛化的属性), 注释里引用 commit hash 和 bug 描述。
3. 优先覆盖三个域: 计费/额度、API key 轮换、风控(防503/重试上限/Fast分组)。
4. 对每个测试做「杀突变」验证: 临时把对应修复回退(或做变异), 确认测试确实失败, 再恢复; 记录结果。

硬约束: 测试不得依赖真实上游网络(用 mock/in-memory); 不改生产代码行为。

规则:
- 在自己的分支上开发(基于 pro-main), 自己开 PR; PR 归你管: 盯 checks 和 reviews, 修到全绿再报告。
- 不合并/不 cherry-pick 其他 worker 的分支(并行 swarm 中还有其他 worker 同时在改这个仓库); 集成由协调者负责。
- 不动 .gitignore、brain/reports/、密钥等无关文件。
- 非零测试退出 = 任务失败。

证据(完成标准):
- bug ↔ 测试映射表(每个已修复 bug 至少一行: commit / 不变量 / 测试名 / 突变验证结果)。
- cargo test 全绿; PR checks 绿。

结束时 worker_done 报告: 映射表、覆盖了多少个 bug、突变验证结果、遗漏的 bug(如有, 说明为什么)。

Placement: this machine (local), the project pro-sub2api lives here on this Mac.
