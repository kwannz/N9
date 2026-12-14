最后主战役更新 (监督方授权动作): WS-3B follow-up (b3861c52d) 已签收并 merge 进 pro-main, 新基线 10347788b, make test-unit 绿。WS-3B/WS-3C/WS-3D 三大主线 100% 签收闭环, 全仓 go-cache 引用仅剩你的 usage_log_repo.go 1 处。

你执行 Batch 4 物理删除 backend/ent/ 之前必须:
1. rebase 到最新 pro-main (10347788b);
2. 迁移所有残留 ent/enttest 引用 (含 WS-3D 的 pbt_silent_accounting_corners_test.go 内存 SQLite 夹具) 到你的新 SQL 仓储实现;
3. 清零 usage_log_repo.go 最后一处 go-cache (替换为标准库轻量结构);
4. 物理删除 backend/ent/ 后执行最终 go mod tidy (监督方授权此步由你完成), 把 entgo.io/ent、ristretto、patrickmn/go-cache、gorilla/websocket、mapstructure、MoeForge/moego 从 go.mod 一次性抹除;
5. 全量 make test-unit + integration 编译 100% 绿后 worker_done 报 branch + commit SHA + 删前/删后 LOC 统计 + go.mod 依赖数变化。

rebase 后你的分支历史会重写, 但仅你的 worktree 内操作, 无其他写入方; 遇 enttest 夹具迁移阻塞随时报告。
