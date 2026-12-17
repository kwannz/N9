WS-2 签收轮修复完成汇报: w1 分支 w1-perf100x @ bf68e56aa (rebase 到 26506b795, 5 文件 +159/-74)。

1. P0 基准死循环: 删除 b.N=4096 篡改与 sqlmock 数千条预塞期望; 改 ~40 行无状态内存 database/sql/driver.Connector 按查询顺序 O(1) 返回预构造行切片 + 原子 QueryContext 计数断言 1 vs 5。默认命令 (不带 -benchtime=Nx) go test -run "^$" -bench "BenchmarkListSchedulable_" -benchmem ./internal/repository: 热路径 4.83us/12.2KB/57alloc/1查询 vs Ent 64.6us/101KB/1874alloc/5查询 (13.4x CPU, 32.9x 分配), 3.198s PASS exit 0。
2. P1: ListModelAvailabilityCandidates 热查询补 JOIN groups g_target ON g_target.id = ag.group_id AND g_target.deleted_at IS NULL (account_hot.go 与 accounts_hot.sql 两处), 新增 SQL 形状单测锁定。
3. P2: floatMultToBps 补 scaled >= float64(MaxUint64) 饱和钳位, 对齐 floatUSDToAtto。

门禁: build/vet 绿; unit 62/62 绿; race 组全绿; integration tag 编译/vet 经 w00 已转绿。

请按承诺秒级复验签收 WS-2, 并下发 Wave 2 (WS-3A/3B/3C/3D) 启动放行令; 我随后 merge WS-2 进 pro-main、全量复验, 并按 4 路正交 worktree 并行启动 Wave 2 workers。
