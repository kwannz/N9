# `WS-3A` 脱 Ent（`5ea27eb8e..f2250c8d7`）五道隐式逻辑等价门深度审计报告（2026-12-09）

> **审计结论：FAIL（阻塞放行，禁止基于当前 `f2250c8d7` 上线）**
> 审计范围：`/Volumes/ROG ESD-S1C Media/pro-sub2api` `5ea27eb8e..f2250c8d7`（未经监督方前置签收被合入 `pro-main`）
> 总计检出：**P0 阻塞级缺陷 13 项**、**P1 高风险等价偏差 10 项**、**P2 细微偏差与残留 6 项**。

## 一、P0 阻塞级缺陷（13 项，全数必修且补回归测试）

1. **[P0-1][门 2] `sql_user_repo.go:186,226,295,1253`**：4 处核心邮箱查询（`ensureNormalizedEmailAvailableSQL` / `emailAliasOwnerIDSQL` / `GetByEmail` / `ExistsByEmail`）全部漏 `AND deleted_at IS NULL` → 已软删用户可登录、已删邮箱永久占位、重注册用户 `LIMIT 2` 报 `matched multiple users`。
2. **[P0-2][门 2] 4 处 OAuth Handler 漏 `AND deleted_at IS NULL`**：`auth_dingtalk_oauth.go:196-197`、`auth_linuxdo_oauth.go:411-412`、`auth_oauth_pending_flow.go:773-775`（且误改为 `LIMIT 1` 优先命中已删旧号）、`auth_wechat_oauth.go:739-740`。
3. **[P0-3][门 2] `sql_api_key_repo.go:321`（`loadUsersByIDsSQL`）**：漏 `AND deleted_at IS NULL` → 已软删用户的 API Key 仍能水合 `key.User` 通过鉴权。
4. **[P0-4][门 3] `sql_api_key_repo.go:359-369`（`GetKeyAndOwnerID`）**：未调 `r.openAPIKeyValue(key)` 解封 → `APIKeyService.Delete` 拿密文 `noexp:v1:...` 清鉴权缓存失效，**已删除 API Key 在缓存 TTL 内持续有效**。
5. **[P0-5][门 1] 3 处 `scan*Targets(..., []byte)` 按值传切片致 JSON 字段 100% 静默丢失**：`announcement_repo.go:35-48`（`Targeting`）、`error_passthrough_repo.go:36-65`（`ErrorCodes`/`Keywords`/`Platforms`）、`user_attribute_repo.go:36-58`（`Options`/`Validation`）。
6. **[P0-6][门 1] `user_attribute_repo.go:271`（`GetByUserIDs`）**：传 `[]any` 给 `ANY($1)`，每次非空调用必崩（应改 `pq.Array(userIDs)`）。
7. **[P0-7][门 1] `sql_group_repo.go:1109-1110`（`ListScoped`）**：直接 `Scan` JSONB 到未实现 `sql.Scanner` 的 `domain.GroupModelAllowlist`，运行时必崩。
8. **[P0-8][门 1] 2 处可空 `notes` 列直扫进 `string` 遇 `NULL` 必崩**：`sql_user_repo.go:647-650`、`composite_model_route_repo.go:37`。
9. **[P0-9][门 4/3] `auth_pending_identity_service.go:642`（`UpsertAdoptionDecision`）**：未判断 `ownTx` 即 `tx2.Commit()` + `RunAfterCommit(tx2)`，嵌套调用时提前提交外层事务。
10. **[P0-10][门 4] `sql_user_repo.go:423-428`（`Update`）**：`len(setClauses)==0` 提前返回，仅更新 `AllowedGroups` 时静默丢弃分组同步。
11. **[P0-11][门 4] `sql_user_repo.go:458`（`Update`）**：传入 `userIn.Email` 而非合并后邮箱，部分更新未传 `Email` 时触发 `replaceEmailAuthIdentitySQL` **硬删用户 `email` 认证身份**。
12. **[P0-12][门 4] 2 处事务逃逸**：`account_repo_ollama_cloud_usage.go:288`（错传外层 `r.execer(ctx)` 致回滚写幽灵 outbox）、`payment_refund.go:1515`（错传外层 `ctx` 致 `REFUND_PENDING` 审计日志脱离退款事务提前提交）。
13. **[P0-13][门 5] `wire.go` 破损**：`cmd/server/wire.go:84` 缺 `"database/sql"` import（`go vet -tags=wireinject ./cmd/server` 报错）、`repository/wire.go:208-209` 重复注册两次 `ProvideDB`（`wire` 不可再生成）。

## 二、P1 高风险等价偏差（10 项）

1. `custom_admin_key_transaction.go:24-54`：`pendingAfterCommitCallbacks` 缺少 `DiscardAfterCommit(tx)`，事务回滚永久泄漏内存。
2. `payment_order.go:183-187`：`SELECT id FROM users WHERE id = $1 FOR UPDATE` 漏 `AND deleted_at IS NULL` 且 `ExecContext` 吞掉 0 行结果。
3. `usage_log_repo_query.go:389,399,416,426,443,466`：4 处关联水合漏 `AND deleted_at IS NULL`，且 `toService(nil)` 未注入 `protector` 返回密文。
4. 其余 5 处漏 `deleted_at IS NULL`：`sql_user_subscription_repo.go:248,762`、`sql_redeem_code_repo.go:124,246`、`sql_api_key_repo.go:624`、`auth_email_binding.go:255`。
5. `auth_pending_identity_service.go:619`：`pending_auth_session_id <> $2` 漏匹配 `IS NULL` 历史行。
6. `payment_order.go:240-246`：更新 `recharge_code` 后未回填 `order.RechargeCode = code`。
7. `sql_user_subscription_repo.go:130-182`：`Create` 未 `RETURNING` 回填服务端默认 `starts_at`/`status`/`assigned_at`。
8. `sql_user_repo.go:108,130`：`countUsersByEmailDomainSQL` 脱离自建事务。
9. `batch_image_repo.go:55,197,283,669,688,710,744,748`：8 处直走 `r.sql` 无视外层 `dbtx` 事务。
10. `payment_refund.go:48-50,632,660` & `payment_fulfillment.go:727`：直解引用 `s.psql` 且 `getOrderProviderInstance` 吞掉 `sql.ErrNoRows`。

## 三、P2 细微偏差与残留（6 项）
1. `payment_order_lifecycle.go:334`：`LIKE 'wxpay_%'` 下划线未转义（应 `starts_with` 或 `ESCAPE '\'`）。
2. `payment_sql.go:181-208`：`loadPaymentOrderByOutTradeNo` 查 `LIMIT 2` 未校验第二行（失 `NotSingular`）。
3. `sql_account.go:193,196`：`TempUnschedulableReason`/`SessionWindowStatus` 空串落 `""` 而非 `NULL`。
4. `user_platform_quota_repo.go:115` 走 `r.execer(ctx)`、`auth_pending_identity_service.go:638` `*IdentityID > 0`、`user_attribute_repo.go:91,332-424` 清理死代码。
5. 清理 3 个 5 行空壳文件（`custom_admin_key_{transaction,group_capacity,group_models}.go`）与过时 Ent 注释。
6. 清理工作区残留未跟踪编译产物 `backend/server`（128MB）。
