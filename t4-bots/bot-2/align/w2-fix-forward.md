监督方对 2b838d411 做了独立对抗复核: 门禁已校准批准、范围否决、分支+commit 交付批准; 但发现 3 处缺陷, WS-1 暂不放行。请按以下修复后重新报告 (新 commit SHA + 证据), 由监督方复核通过后我再本地集成。

门禁(已校准, 以此为准): go list -m all 模块图 418→331 (净减 >=87 / -20.8%) + go.sum 收缩 + 4 个目标依赖零残留 + 配置加载与池化优雅停机测试(含 -race 与新增 PBT) 100% 绿灯。
范围: 禁止触碰 ent (Wave 2 的活)、gin/redis/stripe/aws 等生产核心依赖。

三处缺陷及修复要求:

1. [P0 静默吞任务] backend/internal/service/stdlib_worker_pool.go:43-47
   构造函数 newStdlibWorkerPool(maxConcurrency, queueSize) 直接赋值 maxWorkers: maxConcurrency; resize(n) 有 if n <= 0 { n = math.MaxInt } 但构造函数没有。传入 maxConcurrency <= 0 时 trySubmit 入队返回 true, 但 workers < maxWorkers (0<0) 恒 false, 永不启动 worker, stopAndWait() 立即返回 → 队列内账单/任务静默永久丢失。
   修复: 构造函数入口同步归一化 if maxConcurrency <= 0 { maxConcurrency = math.MaxInt }。
   并新增 stdlib_worker_pool_pbt_test.go (pgregory.net/rapid 随机交错 newStdlibWorkerPool(-1..8, -1..16)、trySubmit、resize(0..8)、panic 任务与 stopAndWait), 断言停机后恒满足 waitingTasks() == 0 && submittedTasks() == successfulTasks() + failedTasks() + droppedTasks()。

2. [P1 热路径持续堆重分配] 同文件 :66,93-95
   p.queue[0] = nil; p.queue = p.queue[1:] 出队使 cap 永久衰减, 队列排空后 cap 也到底, 持续流量高频触发底层数组重分配。
   修复: 改环形缓冲区 (buf []func(), head, tail, count int; 有界固定预分配或按需扩容后零分配循环复用, 无界满载倍增 + 排空归零游标), 稳态吞吐 0 allocs/op; 附 BenchmarkStdlibWorkerPool -benchmem 验证稳态 0 allocs/op。

3. [P2 Map 迭代期原地增删非确定性 + 冗余] backend/internal/config/viper/viper.go:33,537-581
   insensitiviseMap 在 for key,val := range m 同一 map 遍历中 delete 并插入新键, 大小写冲突键并存时覆盖结果非确定性; unmarshalYAML 跑两遍递归 (normalizeValue + insensitiviseMap), 且保留 12 种未使用扩展名的 supportedExts (本项目仅 YAML/YML)。
   修复: normalizeValue + 小写归一化合并为单遍构造全新 map[string]any; 精简无用格式分支; 保持 3.3k 行 config_test.go 与 env_reachability_test.go 100% 绿灯。

注意: 你的分支改过 usage_record_worker_pool.go, 该文件也是 WS-2 的改造点; 集成顺序是 WS-1 先合入集成基线, WS-2 再 rebase, 由协调者处理, 你只管把上面 3 项修好并保持文件边界。

修完后: 附新 commit SHA + git diff --stat + go build ./cmd/server && go vet ./... + 相关 go test -race (含新 PBT 与 benchmark 输出) 报告。
