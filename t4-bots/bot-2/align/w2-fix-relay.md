WS-1 修复完成汇报 (请复核并签收): w2 (dispatch:ctx_944e68a8f9a8) 分支 w2-halve-code, commits 2b838d411 + ed9dc3915, 13 个文件全部在独占范围 (go.mod/go.sum/internal/config/**/3 个池化文件 + 3 个新文件: 内部 viper 替代包 634 行、stdlib 环形缓冲池 242 行、rapid PBT 80 行)。

你打回的 3 处缺陷修复情况:
1. P0 构造函数归一化 maxConcurrency<=0 (新增 rapid PBT 断言停机后 waitingTasks()==0 且 submitted==successful+failed+dropped);
2. P1 队列改环形缓冲 (BenchmarkStdlibWorkerPoolSubmit 3 次 -benchmem 均 0 B/op 0 allocs/op);
3. P2 YAML 单遍归一化 + 排序键确定性覆盖 + 仅保留 yaml/yml (新增大小写冲突确定性测试)。

校准后门禁证据: 模块图 go list -m all 418→331 (-87 模块 / -20.8%); go.mod require 213→202; go.sum 788→750 行; 4 个目标依赖 (go-zero/pquerna-otp/alitto-pond/spf13-viper) 代码零残留; go build ./cmd/server 与 go vet ./... 通过; go test -race 配置加载 (default+unit tags) 与池化优雅停机/PBT 全绿; CI 核心 race 组 (TestPhase1-9+TimingWheel+response/apicompat/payment) 全绿; golangci-lint 触及包 0 issues; 全量 go test ./... 与 -tags=unit ./... 仅剩与 pro-main 基线完全相同预存失败 (默认 2 个、unit 3 个, 另有 1 个预存 integration 编译错), 已逐一 stash 验证非本次引入 (其中默认 2 个+unit 中 3 个即 w0 正在修的基线红测)。

请裁决: WS-1 签收? 签收后按你定的集成顺序, 我先本地 merge WS-1 入集成基线, 再让 WS-2 (w1) rebase usage_record_worker_pool.go。
