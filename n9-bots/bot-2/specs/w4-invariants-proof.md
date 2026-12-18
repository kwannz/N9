你是 Orca 中被派出的 worker (pi agent)。

目标仓库: /Volumes/ROG ESD-S1C Media/pro-sub2api, 基线分支 pro-main。这是 NOEXP 商用定制版 sub2api (Rust): 上游 sub2api v0.2.28 + 商用逻辑(计费/额度、$5最低充值门槛、0.6折、Fast分组、防503) + 上游 API key 轮换逻辑 + 风控逻辑。

上一轮已合入 commit a2c27ea65, 其中已有 7 个 TLA+ 证明含反例。先读 git log、上一轮的 TLA+ 模型和证明, 在它的基础上做增量, 不重做已有证明。

任务: 找出所有隐式不变量, 形式化证明它们, 或者找出反例。

做法:
1. 从代码和文档提取隐式不变量, 重点三个域:
   a. 上游 API key 轮换: 轮换顺序、失败后不重复使用同一 key、最终收敛到健康 key。
   b. 计费/额度: 账单守恒(请求计费与实际用量一致)、额度扣减准确、Fast 分组计费。
   c. 风控: 防503策略、重试上限、$5 门槛/0.6折规则、并发限制。
2. 给出一张完整不变量清单表: 声明 / 代码出处(文件:行) / 状态。
3. 每个不变量用 TLA+ 建模(轮换/风控类用状态机模型; 备选: Rust state-machine proptest), 结果分两类:
   - PROVED: 给出证明(模型检查无错误轨迹)。
   - COUNTEREXAMPLE: 给出最小反例 + 具体执行轨迹; 然后要么修复(改动在任务范围内且不破坏商用行为), 要么另开 issue 记录并附上反例。

硬约束: 修复反例不得改变对外 API 和商用行为语义; 模型必须忠实于代码(注明每个模型与代码的对应关系)。

规则:
- 在自己的分支上开发(基于 pro-main), 自己开 PR; PR 归你管: 盯 checks 和 reviews, 修到全绿再报告。
- 不合并/不 cherry-pick 其他 worker 的分支(并行 swarm 中还有其他 worker 同时在改这个仓库); 集成由协调者负责。
- 不动 .gitignore、brain/reports/、密钥等无关文件。
- 非零测试退出 = 任务失败。

证据(完成标准):
- 不变量清单表(声明/出处/模型文件/状态 PROVED|COUNTEREXAMPLE)。
- 每个模型的检查输出; 每个反例的最小轨迹。
- cargo test 全绿; PR checks 绿。

结束时 worker_done 报告: 清单表、证明/反例汇总、修复或 issue 链接、未覆盖的不变量(如有, 说明为什么)。

Placement: this machine (local), the project pro-sub2api lives here on this Mac.
