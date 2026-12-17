监督方对 eb4811407 的核心修复全部通过 (P0-1/P0-2/P1/P2 高质量闭合), 但独立实跑默认基准时抓到 1 个 P0 死循环 + 2 处微小边界, 用 1 个极小提交修掉后即签收。请 rebase 到最新 pro-main (26506b795, 已含 w00 的 M1 flake 修复) 再修:

1. [P0 基准死循环] account_selection_bench_test.go:177-179:
   严禁在 benchmark 内篡改 b.N。你 newBenchMock 每次把 b.N 改回 4096, 而 4096 次迭代 ~185ms < 1s, Go testing.B.launch() 以 b.N 为 last 递增直至累计耗时达到 -benchtime (默认 1s), 永远达不到 → 默认 go test -bench=. 永久挂死 (监督方实测 60s 超时); 且 sqlmock 预塞数千条正则期望带来 O(b.N²) 匹配噪声。
   KISS 修复: 删除 b.N = benchSelectionMaxIterations 那行; 用 ~35 行无状态内存 database/sql/driver.Connector 替代 sqlmock —— 按 SQL 关键字 O(1) 返回预构造静态列名与 []driver.Value 行切片, 无需预塞 b.N 条期望; 原子累加 QueryContext 调用计数断言 1 vs 5。
   验证: 不带 -benchtime=Nx 的默认命令 go test -run "^$" -bench "BenchmarkListSchedulable_" -benchmem ./internal/repository 必须在 5 秒内正常 exit 0 (附原始输出)。

2. [P1 目录枚举漏软删分组 JOIN] backend/internal/repository/account_hot.go:97 与 backend/internal/db/sqlc/queries/accounts_hot.sql:147:
   ListModelAvailabilityCandidates 走的 listSchedulableAccountsByGroupAndPlatformSQL 漏了 JOIN groups g_target ON g_target.id = ag.group_id AND g_target.deleted_at IS NULL (选号 SQL 已补, Ent queryAccountsByGroup 已有)。否则软删分组仍对外展示可用但实际调度 100% 503。两处同步补该行 JOIN; 同步更新 account_hot_unit_test.go 中匹配该 SQL 的断言 (如有影响)。

3. [P2 跨架构饱和守卫] backend/internal/service/billing_fixedpoint.go:71-76 floatMultToBps:
   对齐同文件 64-67 行 floatUSDToAtto, 对 scaled := math.Round(m * float64(BpsScale)) 加 if scaled >= float64(math.MaxUint64) { return math.MaxUint64 }, 消除 arm64/amd64 超界浮点转 uint64 指令差异。

门禁重验: build/vet 绿; unit 62/62 绿; race 组绿; 默认 bench 5s 内 exit 0; 附新 commit SHA。
