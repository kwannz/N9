你是 Orca 中被派出的 worker (pi agent)。目标仓库: /Volumes/ROG ESD-S1C Media/pro-sub2api, 基线分支 pro-main (当前 a8c30e6d3)。NOEXP 商用定制版 sub2api (Go backend)。

任务 (监督方已批准的两项基线遗留清零, 与 WS-2 修复并行):
1. 修 integration tag 编译错误: backend 下 app_client_bootstrap_integration_test.go 等调用 NewAdminService 的测试代码与 WS-1 变更后的签名不一致, 导致 -tags=integration 编译失败。最小修复测试侧调用点对齐新签名 (不得为此改动生产代码语义)。验收: go test -tags=integration -run "^$" ./... 全仓 100% 编译通过。
2. 修随机 flake: backend/internal/service/pbt_state_machines_test.go:150 TestPBT_M1_RoundToIdempotentAndBounded。根因: |v| ≈ 1e6 且 scale=8 时 float64 在 1e6 处 1 ULP ≈ 1.16e-10 > 原容差 unit*1e-6 = 1e-14。修复: 该断言容差改为 0.5*unit + math.Max(unit*1e-6, math.Abs(v)*1e-14)。验收: go test -count=20 -run TestPBT_M1_RoundToIdempotentAndBounded ./internal/service 零 flake。

规则:
- 仓库无 GitHub remote: 不开 PR, 本地分支 + commit 交付; worker_done 时报告 branch 名 + commit SHA + 证据原始输出。
- 文件范围: 仅上述测试文件; 不碰任何生产代码 (除 (i) 若必须改生产代码则停下报告, 由协调者裁决)。
- 修改的文件顶部保持/补 3–6 行简体中文头注释 (职责/边界与依赖/核心不变量)。
- 不合并其他 worker 分支; 不整文件重排格式; 非零测试退出 = 任务失败。

交付门禁: go test -tags=integration -run "^$" ./... 编译通过 (原始输出); go test -count=20 -run TestPBT_M1_RoundToIdempotentAndBounded ./internal/service 全绿; make test-unit 全绿; git diff --stat 核验文件边界。

Placement: this machine (local), the project pro-sub2api lives here on this Mac.
