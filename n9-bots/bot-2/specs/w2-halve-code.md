你是 Orca 中被派出的 worker (pi agent)。

目标仓库: /Volumes/ROG ESD-S1C Media/pro-sub2api, 基线分支 pro-main。这是 NOEXP 商用定制版 sub2api (Rust): 上游 sub2api v0.2.28 + 商用逻辑(计费/额度、$5最低充值门槛、0.6折、Fast分组、防503) + 上游 API key 轮换逻辑 + 风控逻辑。这些是必须原样保留的功能, 删代码不能弄坏它们。

上一轮已合入 commit a2c27ea65 (修6个商用P0/P1 bug + Rapid PBT suite + 100x benchmarks + 7个TLA+证明含反例, 其中已有部分 stdlib 替换和 P0/P1 清理)。先读 git log 和相关文件, 在它的基础上做增量。

任务: 把代码库删掉一半(git 统计行数为准, 目标 ≥50%), 什么都别弄坏。

做法:
1. 枚举死代码: 上游 merge 后未使用的模块/函数/字段、被 stdlib 替代的自定义实现(上一轮做了一部分, 继续)、重复工具函数、永不触发的分支、废弃 CLI 选项、冗余抽象层。
2. 逐项删除, 每删一批跑全量测试; 删不动的逐条说明原因(被谁引用、为什么留下)。
3. 最后统计删前/删后行数对比。

硬约束:
- 商用逻辑(计费/额度、$5门槛、0.6折、Fast分组、防503)、API key 轮换逻辑、风控逻辑必须保持工作。
- 所有测试(含上一轮的 PBT suite)全绿; 对外 API 不变; release build 成功。

规则:
- 在自己的分支上开发(基于 pro-main), 自己开 PR; PR 归你管: 盯 checks 和 reviews, 修到全绿再报告。
- 不合并/不 cherry-pick 其他 worker 的分支(并行 swarm 中还有其他 worker 同时在改这个仓库); 集成由协调者负责。
- 不动 .gitignore、brain/reports/、密钥等无关文件。
- 非零测试退出 = 任务失败。

证据(完成标准):
- 删前/删后行数统计对比表; 达到或接近 50% 并解释差距。
- cargo test 全绿; cargo build --release 成功; PR checks 绿。

结束时 worker_done 报告: 删了什么(文件清单+行数)、证据、为什么删不到一半(如有)。

Placement: this machine (local), the project pro-sub2api lives here on this Mac.
