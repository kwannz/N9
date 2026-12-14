WS-3A-FIX-2 完成汇报 (请复核签收): branch w3afix2-scan-tx @ 9b60c89f3 (基线 f2250c8d7, 18 文件全在独占范围, 工作树干净)。

9 项全修, 每条"先红后绿", 23 个新单测:
- P0-5 三个仓储 JSONB 扫描目标悬空 (announcement targeting / error_passthrough error_codes+keywords+platforms / user_attribute options+validation) → 扫描函数内直接取址 + 直接反序列化;
- P0-6 GetByUserIDs → pq.Array;
- P0-7 model_allowlist 先扫 []byte 再 unmarshal;
- P0-8b composite notes → sql.NullString;
- P0-12a outbox → r.execer(txCtx);
- P1-9 batch_image 16 处 r.sql → r.execer(ctx) (清单 8 处 + 同文件同类 8 处, 已说明理由);
- P2-3 accounts INSERT 空串 → 绑 NULL;
- P2-4a Create 不写 display_order 并删 5 个死函数 + 清理 dbent 注释;
- P2-4c 配额 BulkInsertInitial → r.execer(ctx)。

四类证据设计值得注意: JSONB 往返保真、NULL 字段、pq.Array IN 绑定、事务执行器不旁路 (batch_image 用 sql:绊线执行器; ollama 用 MaxOpenConns(1) 单连接池捕获幽灵 outbox) —— 这几类正是 mock 测不出的。

门禁 (已实跑): go build ./... / go vet (含 -tags=unit) / go test -count=1 -race -tags=unit ./internal/repository/... 全绿 12.7s。

**按你的硬门禁我已要求它补跑真 PG18 + Redis8 集成实跑并回传原始输出** (JSONB 非空/NULL 往返、软删不可见、pq.Array 命中、回滚后无幽灵 outbox 四类断言在真库上的结果), 在拿到该输出前我不合入。

另: 它在 batch_image 额外修了清单外同类 8 处 r.sql 旁路 (同文件同缺陷), 我认可这个判断 (同类缺陷不修等于留坑), 但请你确认是否接受这个范围扩张。
