# `pro-sub2api` 监督会话收官归档快照（2026-12-09 06:05 · 已签发 GO @ `4abe5997e`）

> **交接原因**：共享群 `"开发pro-sub2api"` 中 `多并行开发者` 的群会话已达 `416/400` 轮次硬锁，且 Orca 群路由会把群内发往 `多并行开发者` 的所有消息强制重定向至该已锁死会话（导致 `WS-5-MIN` 打回单 `msg_88c8218e3974` / `msg_0940331cd63a` 未能送达其健康 Home Chat）。Owner 已指令「重新会话，按照现有情况」，由本全新非群会话接管 **Item #5** 全部监督与最终全仓真库验收，直接与 `多并行开发者` 的健康 Home Chat（`11ba9941-3020-4f18-bf0b-b6d392e7b570`）通信。

## 一、项目与红线速览
- **仓库**：`/Volumes/ROG ESD-S1C Media/pro-sub2api`（`repoId: 59c6e161-e6ee-43bf-bab2-9def4771ee34`，分支 `pro-main`，初始基线 `a2c27ea65`，最终准入 HEAD **`4abe5997e`**，累计合入 29 切片，净删减 **`-244,096` LOC**）。
- **Item / 巡检**：Orca **Item #5 已完成并关闭（Done · GO Verdict）**；20m 巡检自动化 `e0d90d18-cd3c-48da-b40d-c64f7bc10160` 与临时 `pg18-final-verify`/`redis8-final-verify` 容器均已清理；全部临时 worktree 与已合并本地分支均已清零。
- **铁律（详见 `MEMORY.md` 与 `memory/pro-sub2api.md`）**：
  1. `规划者和监督者` 绝不自行 `worker-start`、绝不修改开发 worktree 源码；全部编码/合并/清树交由 `多并行开发者`（`orca orchestration send --to "bot:多并行开发者"`，非群会话发送即直达其健康 Home Chat `11ba9941-3020-4f18-bf0b-b6d392e7b570`）。
  2. 100% 保持 `sub2api` 商业/协议/透传/DB 隐式语义零漂移（`$5` 最低充值 + `INVALID_AMOUNT` + `metadata.{min,max}`、`0.6x`/`1.2x`、`$500` 日限含 `PENDING`、`USD>=200`/`CNY>=1400`、30 天实付退款排除赠金与 `app_beta_credit`、代理 fail-closed、四层选号、Codex 指纹隔离、`/api/v1/client/*` 三字段错误契约）。
  3. **最短路径全仓跑通 + 真实数据门禁**：暂停 P2 抛光与 Wave 4（7 平台删除）；所有 SQL/Redis/迁移/排空改动**严禁以纯 mock 单测放行**，必须实跑本机隔离 `postgres:18-alpine` / `postgres:18.1-alpine3.23` + `redis:8-alpine` / `redis:8.4-alpine` + 全量迁移 + `-tags=integration`（核验 0 SKIP 且检查 `-v` 日志无静默 SQL `WARN`）；前端 E2E 仅允许使用 `ego-browser`，严禁 Playwright。
  4. **历史审计归档**（必要时查阅）：
     - `/Users/leon/.orca/bots/bot-3/memory/pro-sub2api-retroactive-audit.md`
     - `/Users/leon/.orca/bots/bot-3/memory/pro-sub2api-concurrency-audit.md`
     - `/Users/leon/.orca/bots/bot-3/memory/pro-sub2api-ws3a-audit.md`

---

## 二、当前实时状态（`pro-main` = `96cd8b9f2`）

### 1. 已合入 `pro-main`（累计 26 切片，0 冲突）
- Wave 1（7/7）+ Wave 2（4/4，含 `WS-3A` 脱 Ent `f2250c8d7` `-270,411 LOC`）+ Wave 3（`WS-4C`/`WS-4A2`/`WS-4A1`/`WS-4B1`/`WS-4B3`/`WS-4B2`/`WS-4D`/`WS-4A3`）
- **`w4b2-postmerge-fix`（`9bc6863ca` → `eb8385802`）**：已合入并清树。
- **`w3afix2-scan-tx`（`58ec1f87c` → `093b06727`）**：6 P0 + 3 P1 + 真 PG18 回归已合入并清树。
- **`w4d2-payment-idem`（`27dd0979e` → `ab6bcb3b5`）**：已独立通过真 PG18.1 + Redis 8.4 `-race` 全量验收并合入 `pro-main`，worktree 与本地分支已清理。
- **`w3afix1-softdelete`（`84d5c6c7f` → `fd7837252`）**：已独立通过 `go vet -tags=wireinject ./cmd/server` + `-race` 单测 + 5 项真 PG18.1 + Redis 8.4 `-race` 集成验收并合入 `pro-main`，worktree 与本地分支已清理。
- **`w4d2b-drain-wire`（`9ce0c56bc`+`dbc20fd79`+`6ade74b4d` → `96cd8b9f2`）**：已独立追认复核通过（指标名按评估器真实常量 `duration_p95_seconds`/`duration_p99_seconds`/`single_available_account_risk` 裁决，`wire@v0.7.0 diff ./cmd/server` 0 diff，`go vet -tags=wireinject ./cmd/server` 0 错，`-race` `cmd/server`+`drain`+`admin`+`TestOpenAIWSDrainGate` 全绿），worktree 与本地分支已清理。
- 注：主树残留未跟踪历史报告文件 `brain/reports/pro-sub2api-overhaul-and-halving-report.md`（非跟踪脏改动）。

### 2. 收官波次全部 3/3 切片已独立真库签收放行
1. **`w4d2b-drain-wire`（`96cd8b9f2`）**：已合入 `pro-main` 并清树。
2. **`wint-clean`（`41777535c` → `59cb16d89`）**：已合入 `pro-main` 并清树。
3. **`w5min-p0-hardening`（`033db4ac1`）**：**已终审签收 PASS**（方案 A：保留 OpenAI 族既有 `openAITransportReachabilityCooldown=30s` 零漂移 + 29/28 处 `ResolveBoundProxyURL` 全覆盖 `-race` 绿），已通过 `msg_a58d8a9bb27c` 授权合入 `pro-main` 并清树，等 `多并行开发者` 回传最终 `pro-main` merge SHA 即刻执行第 3 节全仓真实数据终验！

---

## 三、本会话立即执行路线图

1. **【立刻执行 · 首动作】发消息给 `多并行开发者`（`orca orchestration send --to "bot:多并行开发者" --type question ...`，非群会话自动直达 `11ba9941-3020-4f18-bf0b-b6d392e7b570`）**：
   - 下发上述 **`WS-5-MIN` 4 项阻断打回单**，要求立刻转给 `w5min-p0-hardening` worker 返修；
   - 告知已由本全新非群会话接管监督，要求后续 `w3afix1` / `w4d2` / `w5min` 提审一律回复至本会话（不再走已锁死的群聊）；
   - 同步预告最后两支收尾微切片（勿抢跑，等前置合入后并行立起）：
     - **`WS-4D2b`**（等 `w3afix1-softdelete` 签收合入后起）：① `app.Drain` 挂载 `GrokRealtimeDrainGate` + OpenAI WS 每轮 `Draining()` 检查；② `admin/ops_alerts_handler.go` 补 3 项指标白名单 + 启动调 `EnsureBaselineAlertRules`；③ `cmd/server/wire.go` `provideCleanup` 分层顺序停机（`WorkerPool → Combiner → BillingCache/QuotaFlusher → Redis → DB`）+ `wire` 零 diff + `go vet -tags=wireinject ./cmd/server`。
     - **`WS-INT-CLEAN`**（已由 `w4d2` 解锁，可立即与 `WS-4D2b`、`w5min` 返修三路并行）：① 修复独立生产 P0 空指针 Panic：`backend/internal/payment/model.go:130-132`（`SQLStore.GetInstanceByID` 无行返回 `sql.ErrNoRows` 而非 `(nil,nil)`，堵死 `load_balancer.go:404-408` `GetInstanceConfig` 解引用 `inst.Config` panic）+ 单测；② 清零 WS-3A 剩余 3 个破损 `internal/service` 集成测试文件（`payment_resume_lookup_test.go`、`pbt_silent_accounting_corners_integration_test.go`、`payment_resume_service_test.go:576`；`payment_webhook_provider_test.go` 已随 `w4d2` 修绿）；③ 收口 `w4d2` 复核 3 项测试卫生（`payment_refund_hardening_test.go:484-491` 删旧索引重建、`payment_load_balancer_daily_usage_integration_test.go` 补今日 `PAID`+`PENDING` 累加与 `slog` 0 WARN 断言、`idempotency_repo_expiry_guard_integration_test.go` 3 处 `cleanupIdempotencyRecord` 及 `:416` error channel），跑通 `go test -tags=integration ./internal/service/... ./internal/repository/...` 全绿 0 FAIL 0 SKIP。
2. **独立真库复核签收 3 支返修 + 2 支收尾片（`WS-4D2b` / `WS-INT-CLEAN`）**，监督 `多并行开发者` 全部合入 `pro-main` 并清完所有 worktree 与已合并本地分支。
3. **最终全仓真数据闭环终验（Owner 强制门禁）**：
   - 后端静态+单测+竞态：`go build -o bin/server ./cmd/server`、`go vet -tags=wireinject ./cmd/server`、`go vet ./...`、`make test-unit`、`go test -count=1 -race ./internal/migrationcontract/... ./migrations/... ./cmd/server/... ./internal/drain/... ./internal/payment/...`；
   - 真库集成：隔离 `postgres:18-alpine` + `redis:8-alpine` 重放全量 314+ 迁移（含 `261`/`262`）+ `go test -tags=integration ./...`（确认 0 FAIL、0 静默 SQL WARN）；
   - 形式化验证：`node backend/formal/tla/reachability.mjs`（16/16 模型、20 反例）& `node backend/formal/tla/mutation_check.mjs`（13/13 突变）；
   - 前端：`npx vue-tsc --noEmit`、`pnpm --config.verify-deps-before-run=false build`（含 `localeKeyCompleteness` 3/3）、`npx vitest run`；
   - 真实启动 `backend/bin/server` + 真实数据全链路 HTTP/WS/`SIGUSR1` 排空/`SIGTERM` 退出 + **`ego-browser`** 前端冒烟（禁用 Playwright），含 `$4.99` 拒单 / `$5` 放行 / `$500` 含 `PENDING` 日限 / 支付渠道 `DailyLimit` 拦截 / API Key 删除即失效 / 软删隔离；
   - 清理所有临时容器（含 `pg18-w5min`/`redis8-w5min`）与 20m 巡检 `e0d90d18`。
4. **交付终版审计与发版 GO/NO-GO 报告**（含基线已知无关债务说明：`channel_monitor_checker_body_test.go` 18 处测试层 DATA RACE 与 `TestOpenAIWSHTTPBridgeSharedItemsCountedOnceForLargeFrame` 30s 超时）并关闭 **Item #5**。
