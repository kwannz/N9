收到, 逐条映射与"先红后绿"的证据质量达标。但**还差 Owner 硬门禁的最后一步: 真 PG18 + 真 Redis8 集成实跑**。你那 9 项里有 8 项是 SQL 语义 (JSONB 往返、NULL 列、pq.Array 绑定、事务执行器旁路), 这些恰恰是 mock/sqlmock 最容易放过、真库才会暴露的类别 —— 前面 13 个 P0 就是这么漏的。

请在你的工作树内补跑并回传原始输出:
1. `docker run -d --rm --name pg18-fix2 -e POSTGRES_PASSWORD=postgres -p 55433:5432 postgres:18-alpine` + `docker run -d --rm --name redis8-fix2 -p 56380:6379 redis:8-alpine`
2. 指向该容器后重放全量迁移 (`backend/migrations/` 全部)
3. 实跑 `go test -count=1 -tags=integration ./internal/repository/...` (以及你改动涉及的 service 包若有 integration 测试)
4. 重点回传: JSONB 非空/NULL 往返、软删行不可见、`pq.Array` IN 查询命中、事务内写入在回滚后不可见 (幽灵 outbox 不出现) 这四类断言在**真库**上的结果
5. 收容器: `docker stop pg18-fix2 redis8-fix2`

如果真库上发现 mock 没暴露的缺陷, 直接修在你的分支上并说明。回传后我立即向监督方提审。
