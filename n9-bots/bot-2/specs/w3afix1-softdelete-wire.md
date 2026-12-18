工作树纪律 (首要约束): 只允许在你启动时的隔离工作树内读写并留在当前分支; 严禁 cd 到主仓库目录, 严禁 git checkout 新建/切换分支, 严禁在主工作树内 git add/commit/stash/merge。共用默认 GOCACHE。

你是 Orca 中被派出的 worker (pi agent)。仓库在你启动时的工作树, 基线 pro-main (=f2250c8d7)。NOEXP 商用定制版 sub2api (Go)。

这是 **P0 冻结返工**: 脱 Ent 迁移 (WS-3A) 经五道等价门追审, 检出本切片负责的 7 项 P0 + 5 项 P1。在修复经监督方实跑签收前, 严禁发版。

独占文件范围 (不得越界):
- backend/internal/repository/{sql_user_repo.go, sql_api_key_repo.go, sql_user_subscription_repo.go, sql_redeem_code_repo.go, usage_log_repo_query.go, wire.go}
- backend/internal/handler/{auth_dingtalk_oauth.go, auth_linuxdo_oauth.go, auth_oauth_pending_flow.go, auth_wechat_oauth.go}
- backend/internal/service/{auth_email_binding.go, auth_pending_identity_service.go, custom_admin_key_transaction.go}
- backend/cmd/server/{wire.go, wire_gen.go}
- 上述文件的 *_test.go
- 删除空壳文件 backend/internal/repository/custom_admin_key_{transaction,group_capacity,group_models}.go
严禁触碰: 其他 repository/*.go、payment_*, 其他 handler/service 文件

必修项 (每条都要有"失败转绿"的回归测试):
P0-1 sql_user_repo.go:186,226,295,1253 全部补 AND deleted_at IS NULL (软删用户被查出 = 数据泄露/登录绕过)。
P0-2 四个 OAuth handler 补 AND deleted_at IS NULL: auth_dingtalk_oauth.go:196-197 / auth_linuxdo_oauth.go:411-412 / auth_oauth_pending_flow.go:773-775 / auth_wechat_oauth.go:739-740; 且 auth_oauth_pending_flow.go:775 改回 LIMIT 2。
P0-3 sql_api_key_repo.go:321 loadUsersByIDsSQL 补 AND deleted_at IS NULL。
P0-4 sql_api_key_repo.go:359-369 GetKeyAndOwnerID 必须调 r.openAPIKeyValue(key) 返回明文 Key, 否则删 Key 后清鉴权缓存失效 (已删 key 仍可用 = 安全漏洞)。
P0-8a sql_user_repo.go:647-650 us.notes 改 COALESCE(us.notes,'') 或 sql.NullString (NULL 扫描报错)。
P0-9 auth_pending_identity_service.go:600-647 引入 ownTx: 仅提交自建事务, 严禁误提交外层事务; 同时 :619 补 pending_auth_session_id IS NULL OR (P1-5), :638 改 *input.IdentityID > 0 (P2-4b)。
P0-10/11 sql_user_repo.go:423-428 仅当 len(setClauses)==0 && !fields.AllowedGroups 才提前返回; :458 用 newEmail := existingRow.Email; if fields.Email { newEmail = userIn.Email } —— 防部分更新误删 auth_identities; 同时 :108,130 countUsersByEmailDomainSQL 走自建 tx (P1-8)。
P0-13 cmd/server/wire.go 补 "database/sql" import; repository/wire.go:208-209 删重复 ProvideDB; 实跑 go vet -tags=wireinject ./cmd/server 与 wire ./cmd/server 必须一致。
P1-1 custom_admin_key_transaction.go:24-54 补 DiscardAfterCommit(tx) 并在回滚 defer 调用防内存泄漏。
P1-3 usage_log_repo_query.go:389,399,416,426,443,466 补 AND deleted_at IS NULL; 给 usageLogRepository 注入 protector 并在 toService(r.protector) 解封。
P1-4/7 sql_user_subscription_repo.go:248,762 / sql_redeem_code_repo.go:124,246 / sql_api_key_repo.go:624 / auth_email_binding.go:255 补 AND deleted_at IS NULL; sql_user_subscription_repo.go:130-182 Create 补 RETURNING 回填 starts_at/status/assigned_at。

注意: cmd/server/wire.go 另有并行切片 (w4d 排空) 的改动待合入, 你只需保证"补 import + 删重复 ProvideDB + wire 重跑一致"这三件事本身正确, 不要回退任何其他 wire 内容; 若发现工作树里 wire.go 与本任务描述不符, 以 pro-main 当前内容为准并在报告中说明。

刚性红线: 不改业务语义 (仅补软删过滤/修扫描与事务正确性); 不改 API 形状; 不引入新依赖; 中文头注释 3-6 行 (新建/重构文件)。

规则: 仓库无 GitHub remote, 不开 PR, 本地分支+commit 交付; 不合并其他 worker 分支; 提交前自查 diff 严格限于独占范围; 非零测试退出 = 任务失败。

交付门禁: go build ./...; go vet -tags=wireinject ./cmd/server; 若项目有 wire 命令则重跑并零 diff; go test -count=1 -race -tags=unit ./internal/repository/... ./internal/service/... ./internal/handler/... 全绿; 每条 P0/P1 有对应回归测试; git diff --stat 核验边界。worker_done 报 branch + commit SHA + 逐条 P0/P1 → 测试名 的映射表。
