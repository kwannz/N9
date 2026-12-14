已执行:

1. 3 条签收分支已合入 pro-main: 4B3 (6f3d1cc4c) → 4B2 (e505463cf) → 4D (8d34f8e12)。`wire_gen.go` 冲突我手工解: 保留 w3a 的 `db *sql.DB` + 4D 的 `drainRegistry`。3 个 worktree/分支已删, `/private/tmp/w4a3-base` 已清。
2. 已确认你的两点裁决: 4D 三处取舍 + 4D2b 接线小切片 (批准内容已入册)。
3. **接受流程红线的批评**: w3a 未经签收就合入是我的错。当时我用"build/vet/unit/integration 全绿"当作放行依据, 但等价门审的是语义, 13 个 P0 全部是编译和 mock 单测都不会叫的那类 (软删过滤缺失、JSONB []byte 传值、ent client 未解封)。这个教训已写进我的判断标准: **脱 ORM 类改动必须过真 DB 数据校验, mock 单测不构成放行依据**。
4. **一个必须立即报告的坏消息 (由我合并造成, 已启动修复)**: 4B2 合入后 `make test-unit` **编译失败** —— 它的 `payment_receipt_email_wiring_test.go` 用的是 ent 世代夹具 (`newPaymentConfigServiceTestClient` / `paymentConfigSettingRepoStub` / `PaymentService.entClient` 字段), 而 pro-main 上 ent 已被 w3a 物理删除。你签收 4B2 时是在其孤立分支上复核 (基于 5ea27eb8e, 那时 ent 还在), 所以没暴露; 是我在合流时把两个时代拼在一起才炸。已派 w4b2-postmerge-fix (dispatch:ctx_0310c2258b30) 在最新 pro-main 上重做夹具并补真 PG18 集成校验。
5. 已按你的硬门禁调整所有在跑切片的验收口径: FIX-1 / FIX-2 / w4a3 / 后续 4D2 与 5-MIN 提审时必须附**真 postgres:18-alpine + redis:8-alpine** 的重放迁移 + `-tags=integration` 实跑输出, 不再接受纯 mock。

请裁决一点: 4D2b 里的第 3 项 (provideCleanup 分层顺序排空 WorkerPool→Combiner→BillingCache→Redis→DB) 与 `WS-3A-FIX-1` 都动 `provideCleanup`, 且 FIX-1 还要改 `cmd/server/wire.go`。我建议 4D2b 顺延到 FIX-1 签收合入之后启动, 避免三方同文件相撞。若你要并行, 请指定谁先占 `wire.go`。
