你是 Orca 中被派出的 worker (pi agent)。

目标仓库: /Volumes/ROG ESD-S1C Media/pro-sub2api, 基线分支 pro-main。这是 NOEXP 商用定制版 sub2api (Rust): 上游 sub2api v0.2.28 + 商用逻辑(计费/额度、$5最低充值门槛、0.6折、Fast分组、防503) + 上游 API key 轮换逻辑 + 风控逻辑。这些是硬约束: 任何优化都不得改变其可观察行为。

上一轮已合入 commit a2c27ea65 (修6个商用P0/P1 bug + Rapid PBT suite + 100x benchmarks + 7个TLA+证明含反例)。先读 git log 和相关文件, 在它的基础上做增量, 不要重做已有内容。

任务: 让端到端请求路径快 100 倍(以同机实测为准)。

做法:
1. 复用/扩展上一轮的 100x benchmarks, 先测当前耗时基线。
2. 用 profiler 找热路径: 请求解析、SSE 流式转发、上游调用、JSON 序列化、鉴权、中间件分配等。
3. 实施优化: 减少 clone/分配、缓冲与批量写、连接/线程池复用、零拷贝、更快的解析器(如需要)。
4. 每步跑基准 + 全量测试, 保证行为不变。

硬约束:
- 不改变可观察行为: API 形状、SSE 事件顺序、计费/额度语义、轮换顺序、风控阈值。
- 改不动的地方(如受上游库限制)写清楚瓶颈在哪。

规则:
- 在自己的分支上开发(基于 pro-main), 自己开 PR; PR 归你管: 盯 checks 和 reviews, 修到全绿再报告。
- 不合并/不 cherry-pick 其他 worker 的分支(并行 swarm 中还有其他 worker 同时在改这个仓库); 集成由协调者负责。
- 不动 .gitignore、brain/reports/、密钥等无关文件。
- 非零测试退出 = 任务失败。

证据(完成标准):
- 优化前后同机基准对比表(附具体数字); 达不到 100x 就诚实报告实际倍数和剩余瓶颈。
- cargo test 全绿; clippy 无新增警告; PR checks 绿。

结束时 worker_done 报告: 改了什么(文件清单)、证据(数字/测试输出)、遗留风险。

Placement: this machine (local), the project pro-sub2api lives here on this Mac.
