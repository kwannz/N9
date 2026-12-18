# 终验热修：UpdateProviderInstance 重复列赋值 P0（payment_config_providers.go:363-440）

真进程 + 真 PostgreSQL 18.7 实测捕获的 WS-3A 静态 SQL 生产 P0：
`PUT /api/v1/admin/payment/providers/:id` 传完整表单时 500，PG 报
`pq: multiple assignments to same column "allow_user_refund"`。

你在新建隔离工作树（`new-child`，基 `pro-main @ 21ab6d4d5`）内定点修复。

## 首行铁律
只允许在本隔离工作树内读写并留在当前分支；严禁 cd 主工作树、严禁 checkout/rebase/push、
严禁隔离 GOCACHE（共用默认）。

## 独占文件边界（仅这 2 个文件，其余一律禁碰）
- `backend/internal/service/payment_config_providers.go`
- `backend/internal/service/payment_config_providers_test.go`

## 根因
`payment_config_providers.go` `UpdateProviderInstance` 中 `addSet(col, val)` 按调用顺序追加
`SET` 子句：第 422 行 `!*req.RefundEnabled` 调用 `addSet("allow_user_refund", false)`，第 438 行
`req.AllowUserRefund != nil` 又调用一次 `addSet("allow_user_refund", false)`。SQLite 单测容忍
重复列赋值漏检，PostgreSQL 18 报 42701。

## 修复要求（2 条）
1. **`addSet` 按列名幂等覆写**：记录 `col -> setArgs 下标` 映射，同名列二次赋值时原地覆盖
   `setArgs[idx]` 并复用已追加的 `sets` 子句（不重复追加），结构性对齐原 Ent map setter 语义；
   同时理顺 `RefundEnabled` 与 `AllowUserRefund` 级联逻辑，保证不变量
   `¬final.RefundEnabled => ¬final.AllowUserRefund` 恒成立。
2. **真 PG18 全组合属性/矩阵测试**：在 `payment_config_providers_test.go` 基于真 PG18
   （`serviceIntegrationDB`）新增覆盖 `refund_enabled ∈ {nil,false,true} × allow_user_refund ∈
   {nil,false,true}` 全部 9 种组合（含同传其他字段）的矩阵测试，断言真 PG18 零报错且满足
   `¬final.RefundEnabled => ¬final.AllowUserRefund`。

## 门禁（全绿才可提交）
- `go test -count=1 -race -tags=integration -run TestUpdateProviderInstance ./internal/service/...`

## 提交与回报
- 门禁全绿后 `git add -A && git commit` 落盘（message 形如
  `fix(pro): UpdateProviderInstance addSet 列名幂等覆写 —— 修 PG18 重复列赋值 42701`）。
- 立即回报 commit SHA 与门禁输出摘要。**严禁自行合入 pro-main，等监督方 60 秒复验放行。**
