工作树纪律 (首要约束): 只允许在你启动时的隔离工作树内读写并留在当前分支; 严禁 cd 到主仓库目录, 严禁 git checkout 新建/切换分支, 严禁在主工作树内 git add/commit/stash/merge。共用默认 GOCACHE。

你是 Orca 中被派出的 worker (pi agent)。仓库在你启动时的工作树, 基线 pro-main (=f2250c8d7)。NOEXP 商用定制版 sub2api (Go)。

这是 **P0 冻结返工**: 脱 Ent 迁移经五道等价门追审, 检出本切片负责的 6 项 P0 + 3 项 P1/P2。

独占文件范围 (不得越界):
- backend/internal/repository/{announcement_repo.go, error_passthrough_repo.go, user_attribute_repo.go, sql_group_repo.go, sql_account.go, composite_model_route_repo.go, account_repo_ollama_cloud_usage.go, batch_image_repo.go, user_platform_quota_repo.go}
- 上述文件的 *_test.go
严禁触碰: sql_user_repo.go / sql_api_key_repo.go / sql_user_subscription_repo.go / sql_redeem_code_repo.go / usage_log_repo_query.go / wire.go (另有切片), payment_*, handler/**, service/**

必修项 (每条都要有"失败转绿"的回归测试):
P0-5 announcement_repo.go:35-48, error_passthrough_repo.go:36-65, user_attribute_repo.go:36-58: JSONB 字段用 []byte 传值导致扫描/写入失效 —— 改为 *[]byte 或直接结构指针反序列化; 补单测验证非空 JSONB 读写往返保真。
P0-6 user_attribute_repo.go:271: 改用 pq.Array(userIDs); 补单测 (现写法会让 IN 查询失效或注入风险)。
P0-7 sql_group_repo.go:1109-1110: 先扫入 []byte 再 json.Unmarshal 到 domain.GroupModelAllowlist; 补单测。
P0-8b composite_model_route_repo.go:37: COALESCE(notes,'') 或 sql.NullString; 补 NULL notes 单测。
P0-12a account_repo_ollama_cloud_usage.go:288: 改 enqueueSchedulerOutbox(txCtx, client, ...) —— 现在用外部 ctx 导致事务回滚后仍有幽灵调度事件。
P1-9 batch_image_repo.go:55,197,283,669,688,710,744,748 共 8 处: 全部改 r.execer(ctx) (事务内读写不生效)。
P2-3/4a/c: sql_account.go:193,196 空串转 nil; user_platform_quota_repo.go:115 改 r.execer(ctx); user_attribute_repo.go:91,332-424 对齐默认 DisplayOrder 并清理死函数; 顺带清理过时 dbent 注释。

刚性红线: 不改业务语义 (仅修扫描/事务/参数绑定正确性); 不改 API 形状; 不引入新依赖 (pq 已是既有依赖, 若未引入则用 pgx 等价写法并说明); 中文头注释 3-6 行。

规则: 仓库无 GitHub remote, 不开 PR, 本地分支+commit 交付; 不合并其他 worker 分支; 提交前自查 diff 严格限于独占范围; 非零测试退出 = 任务失败。

交付门禁: go build ./...; go vet ./internal/repository/...; go test -count=1 -race -tags=unit ./internal/repository/... 全绿; 每条 P0/P1 有对应回归测试 (含 JSONB 往返、NULL 字段、事务内读写); git diff --stat 核验边界。worker_done 报 branch + commit SHA + 逐条 P0/P1 → 测试名 映射表。
