你是 Orca 中被派出的 worker (pi agent)。目标仓库: /Volumes/ROG ESD-S1C Media/pro-sub2api, 基线分支 pro-main (a5ae36aff)。NOEXP 商用定制版 sub2api。

背景: 仓库已知存在 3 项数据库契约缺陷, 需在本切片内修复 (与并行中的 w3a 脱 Ent 迁移零文件交集, 你只动 SQL 迁移/部署编排/新建契约测试文件)。

唯一写权限:
- backend/migrations/** (只新增文件, 不改已有迁移)
- deploy/docker-compose*.yml (只加/改 stop_grace_period, 不动服务定义)
- 新建 backend/internal/migrationcontract/onconflict_contract_test.go (新包新文件, 勿动其他 backend/internal/**)

任务:
1. [P0] 新增迁移 261: payment_audit_logs 收敛为单列部分唯一索引。现状: 迁移 255/256 建成复合 (order_id, action) 唯一索引, 而生产代码 payment_fulfillment.go 写 ON CONFLICT (order_id), 存在同单跨状态双写与 PG18 42P10 风险。要求: 新迁移先 DROP 旧复合唯一索引 (IF EXISTS), 再建单列部分唯一索引 (order_id), WHERE 条件与业务语义一致 (需先读现有 255/256 与 payment_fulfillment.go 的 ON CONFLICT 子句确认); 幂等可重放 (IF NOT EXISTS/IF EXISTS)。
2. [P0] 新增迁移 262: DROP INDEX IF EXISTS idx_ops_system_logs_message_search。理由: 全仓 0 处 to_tsvector 查询却占库 62% 体积。请在报告中给出 grep 证据 (全仓 to_tsvector 引用数)。
3. [P1] 新建 ON CONFLICT 契约测试 (backend/internal/migrationcontract/): 静态扫描 backend/**/*.go 中全部 "ON CONFLICT (...)" 子句, 提取列集合, 再到 backend/migrations/**/*.sql 中查找是否存在覆盖该列集合的唯一索引/唯一约束; 任一 ON CONFLICT 找不到对应索引即测试失败并列出 (文件:行 + 冲突列 + 缺失的索引)。禁止跳过/白名单硬编码 —— 若发现现有迁移确实缺索引, 在同一测试中明确列出待补清单 (并新增相应迁移)。
4. [P1] deploy/ 下所有 docker-compose*.yml: 为应用服务加 stop_grace_period: 120s (Docker stop 给足排空时间), 不改其他字段。

刚性红线: 不改业务 Go 代码; 不改已有迁移文件内容 (只能新增); 数据库表与历史数据零删除; 部署编排除 stop_grace_period 外零改动。

规则: 新增文件顶部附 3–6 行简体中文头注释; 仓库无 GitHub remote, 不开 PR, 本地分支 + commit 交付; 不合并其他 worker 分支; 非零测试退出 = 任务失败。

交付门禁: go build ./... 绿; go test ./internal/migrationcontract/ 绿 (契约测试通过); 迁移 SQL 语法自检 (可用 psql --dry-run 不可用则以注释说明); git diff --stat 核验边界 (只含 migrations 新增 + deploy + migrationcontract)。worker_done 报 branch + commit SHA + 证据。

Placement: this machine (local), the project pro-sub2api lives here on this Mac.
