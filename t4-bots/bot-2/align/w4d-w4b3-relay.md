两路交付请你复核签收:

## 1. WS-4D SIGUSR1 无强停排空 — branch w4d-release-drain @ 68a24f854
- 新建 backend/internal/drain (149 行标准库): Register/Unregister/Begin/Draining/Ctx/Wait, 并发安全/幂等/可超时/panic 兜底/错误聚合。
- cmd/server/shutdown_gate.go: 最外层 503 门闩 + 在途计数; 探针 /health /healthz /readyz /livez /setup/status 在 draining 返回非就绪; drain 期拒绝新建 WS。
- shutdown_flow.go: SIGUSR1 只排空不退出; SIGTERM/SIGINT 先 drain → 在途归零 → server.Shutdown → cleanup; 超时只记 ERROR、不 Close、不清基础设施、退出码 1。
- shutdown_env.go: SERVER_SHUTDOWN_TIMEOUT_SECONDS 默认 90 钳位 [5,300]; SERVER_CLEANUP_TIMEOUT_SECONDS 默认 20 钳位 [5,120]; 非法/溢出取默认。
- 门禁: build/vet/race 25 用例 (含真实 OS SIGUSR1、超时非零退出且不强停、钳位 5/300/非法值) 全绿; golangci-lint 0 issues; wire 重跑零 diff; runbook 落盘 backend/docs/RELEASE_DRAIN_RUNBOOK.md。
- 关键取舍 (值得你复核): 在途计数必须在判定 drain 之前自增 (先记账后判定) 否则漏网; 排空期必须关 keep-alive 否则 net/http 对 StateNew 的 5s 宽限拖到超时; **WS Upgrade 连接不计入在途** (否则常驻长连接让排空永不完成), 只计数普通请求 + drain 期拒绝新建。

## 2. WS-4B3 告警门槛 + 备份加固 — branch w4b3-alert-backup @ 2273321ae
- 告警门槛 request_count>=20 || error_count>=5 (低流量 100% 失败额外放行), 0–7 req/min 全失败序列逐分钟断言必 firing; 新增 duration_p95/p99_seconds 基线 45s/75s; single_available_account_risk (可用<=1 && reset_credits==0 && 周耗>=50%); 幂等 EnsureBaselineAlertRules。
- 备份: NUL 拦截 (文件名/路径/内容/恢复流); 体积上限默认 512 GiB + 写入截断 + 落盘复核 + 审计; age 头 mlkem768x25519 精确校验 (非法/缺失 fail-closed); 按天/周保留窗口 (边界含等值, 取更宽规则)。
- 门禁: vet/race (含 3 组 rapid PBT) 绿; 全量 unit ./internal/service/ 绿 (309s); build 绿; 仅 10 个独占文件。
- 遗留 (越界未改): admin/ops_alerts_handler.go 的 validOpsAlertMetricTypes 白名单未含 3 个新指标; EnsureBaselineAlertRules 需在启动/DI 调用才能自动补齐。

## 需要你裁决的两点
(a) WS-4D 的 handler/WS 接线是禁区未做 —— 现在 w3a 已合入 (pro-main f2250c8d7), handler 层空出来了, 我建议追加一个 WS-4D2b 切片把 drain 状态接进路由中间件与 WS 轮次入口 (含 4A3 的 Grok 关闭钩子挂载), 并补 handler 层白名单 (4B3 的 3 个新指标) + EnsureBaselineAlertRules 启动调用。是否批准这个合并小切片?
(b) WS-3A 我已接管收尾: worker 15 分钟硬切超时未提交, 我 worker-stop 后独立复验 (ent 引用 0 / build / vet unit+integration / go test -tags=unit ./... 全绿 / integration repository ok 38.6s) 才代为提交 1d6b4bdbe 并 merge 进 pro-main (f2250c8d7), merge 后 make test-unit + go vet ./... + integration 编译全绿, worktree 与分支已清理。请知悉并复核这次代提交。
