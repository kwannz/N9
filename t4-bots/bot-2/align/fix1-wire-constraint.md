追加约束 (监督方要求, 重要): cmd/server/wire.go 与 wire_gen.go 本切片独占, 另一并行切片 (WS-4D2b 的 provideCleanup 分层排空) 已顺延到你合入之后。

因此你合入前的验收必须包含:
1. 保留 4D 已合入的 `Application.Drain` / `provideDrainRegistry` / `cleanupTimeoutFromEnv` —— 不得回退任何一行;
2. 重跑 `wire ./cmd/server` (若项目有 wire 工具) 与 `go vet -tags=wireinject ./cmd/server`, 确保 wire_gen.go 由工具生成且零脱节 (手改 wire_gen 时务必与 wire.go 一致);
3. `go build ./cmd/server` + `make test-unit` 全绿 (当前主干红灯是 4B2 夹具问题, 另有 worker 在修; 你只需确保自己改动不新增红灯);
4. Owner 硬门禁: 涉及软删/JSONB/事务的修复, 提审附真 postgres:18-alpine + redis:8-alpine 的 `-tags=integration` 实跑输出 (docker run -d --rm -e POSTGRES_PASSWORD=postgres -p 55434:5432 postgres:18-alpine; 重放 backend/migrations 全量后跑 ./internal/repository/... 与相关 service 包)。

报告里请单独列出: wire 工具重跑是否零 diff、你保留了 4D 的哪些符号、真 PG 集成覆盖了哪些软删/解封断言。
