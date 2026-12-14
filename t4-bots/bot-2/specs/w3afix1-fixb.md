# WS-3A-FIX-1 返修 B（w3afix1-softdelete @ e5544e6e7）

监督方复核结论：8 P0 全 PASS，仅 2 处 P1 漏修 + 真 PG18 补跑。你在既有工作树
`/Users/leon/orca/workspaces/pro-sub2api/w3afix1-softdelete`（分支 `w3afix1-softdelete`，HEAD `e5544e6e7`，已 rebase 到 pro-main d0d41c960）内定点返修。

## 允许修改的文件（独占边界，禁止触碰任何其他生产代码）
- `backend/internal/service/custom_admin_key_accounts.go`（仅 328、383 两处回滚 defer）
- `backend/internal/service/account_repo_ollama_cloud_usage.go`（仅 317 处回滚 defer）
- `backend/internal/repository/usage_log_repo_query.go`（仅 449 行附近 loadAccounts 调用）
- 以上改动对应的新增/修改测试文件（可在同包 _test.go）

## 修复内容（3 项）
1. **回滚 defer 补 `DiscardAfterCommit(tx)`**：`custom_admin_key_accounts.go:328`、`custom_admin_key_accounts.go:383`、`account_repo_ollama_cloud_usage.go:317` 三处生产回滚路径的 `defer tx.Rollback()`（或等价回滚）必须补 `DiscardAfterCommit(tx)`（先看仓库既有模式，如 `custom_admin_key_transaction.go` 中的用法，保持一致签名与语义），保证提交后回滚 defer 不再误报/误回滚。
2. **`usage_log_repo_query.go:449` `loadAccounts` 解封**：调用处必须传入非 nil `protector`（从调用链上游取，若本包无现成依赖则按既有注入模式补最小接线，禁止引入新依赖/新配置项）。
3. **真 PG18 实证**：用既有真 postgres:18 + redis 环境（前 Worker 已跑通 migrations 全量重放）为上述 3 处补真库断言：① 提交后回滚 defer 不再产生错误/回滚已提交事务；② loadAccounts 收到非 nil protector 后 usage_log 软删/加密链路真库断言绿。

## 硬性纪律
- 严禁 `git checkout`/`git rebase`/`git merge`/`git push`/改 `go.mod` 依赖/动 migrations 目录/动 `payment_*`、`load_balancer.go`、`idempotency_repo.go`。
- 严禁 cd 到主仓库 `/Volumes/ROG ESD-S1C Media/pro-sub2api` 或任何其他 worktree。
- 共用默认 `GOCACHE`：严禁设置 `GOCACHE=/tmp/.../gocache-*` 等隔离缓存。
- 每处修复按「先红后绿」补测试（还原旧代码必须让新测试失败）。

## 验收与提交（60m 硬切线内先落盘）
- 门禁：`go build ./...` 绿；`go vet ./...` 绿；`-tags=unit` 下 repository/service 相关包全绿（已知 payment_receipt_email_wiring_test.go 已由 4B2 fix 修复，若仍红先拉取确认，但严禁 merge）。
- 3 项修复完成且 unit 门禁绿后**立即 `git add -A && git commit` 落盘第一个里程碑提交**（commit message 形如 `fix(w3afix1-返修B): ...`），再补真 PG18 实证（可作为第二个提交）。绝不允许零提交状态下继续堆改动。
- 提交后立即报告：commit SHA、门禁结果、PG18 实证结果。严禁自行合入 pro-main。
