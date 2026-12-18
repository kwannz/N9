# WS-4D2b 排空接线收口（新 worktree w4d2b-drain-wire，基于 pro-main @ fd7837252）

你在新建隔离工作树（`new-child`，分支/名 `w4d2b-drain-wire`，基 `pro-main`）内完成 3 项收口接线。

## 首行铁律
只允许在本隔离工作树内读写并留在当前分支；严禁 cd 主工作树、严禁 `git checkout` 切分支、
严禁 `rebase`/`push`、严禁设置隔离 `GOCACHE`（共用默认）。

## 独占文件边界（与并行中的其他切片零重叠）
- `backend/cmd/server/{main.go,shutdown_flow.go,wire.go,wire_gen.go,*_test.go}`
- `backend/internal/drain/**`
- `backend/internal/handler/openai_gateway_handler.go`（仅 `BeforeTurn` 排空检查 + handler 测试）
- `backend/internal/handler/admin/ops_alerts_handler*.go`

**严禁触碰 `internal/service/grok_audio.go` 或 `internal/service/openai_ws_forwarder_ingress.go`！**

## 任务（3 项收口接线）
1. **长连接排空闭环**：`cmd/server` 进入排空（`app.Drain` / `beginDrainOnlyMode` 与 SIGTERM 排空起点）时同步触发 `service.GrokRealtimeDrainGateRef().BeginDrain()`；在 `openai_gateway_handler.go` 的 `ResponsesWebSocket` `BeforeTurn` 钩子中检查排空态（注入 `drain.Registry` 或检查排空标志），排空期拒绝新 turn 并返回 `service.NewOpenAIWSClientCloseError(coderws.StatusGoingAway, "server is draining, please reconnect", nil)`（不影响已在途当前 turn 正常结算落账）。
2. **告警白名单与基线规则启动自检**：`ops_alerts_handler.go` 的 `validOpsAlertMetricTypes` 补齐 WS-4B3 新增 3 项指标（`latency_p95_seconds`、`latency_p99_seconds`、`single_point_available_risk`）；`cmd/server` 启动期调用 `app.OpsAlertEvaluatorService.EnsureBaselineAlertRules(ctx)`（失败仅 warn 日志不阻塞启动）。
3. **`provideCleanup` 分层顺序停机**：`cmd/server/wire.go` 将 `provideCleanup` 调整为严格分层排空停机顺序：`UsageRecordWorkerPool → UsageBatchCombiner → BillingCacheService / QuotaFlusher → Redis → DB`，重新生成 `wire_gen.go`，保证 `wire` 重跑 0 diff 且 `go vet -tags=wireinject ./cmd/server` 0 错。

## 验收与提交
- 门禁：`go vet -tags=wireinject ./cmd/server && go vet ./... && go test -count=1 -race ./cmd/server/... ./internal/drain/... ./internal/handler/admin/...` + `ResponsesWebSocket` 排空拒新 turn 单测全绿。
- 每处接线补测试（先红后绿）。第 1 项完成且门禁绿后**立即 `git add -A && git commit` 落盘第一个里程碑提交**，后续项为后续提交。
- 提交后立即报告 commit SHA 与门禁结果，严禁自行合入 pro-main。
