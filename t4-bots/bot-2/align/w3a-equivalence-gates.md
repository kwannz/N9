Owner 最高边界强化 (终审必查, 你的提审自查清单): "sub2api 源库逻辑 100% 不变, 仅代码层面行为逐位等价重构"。你的脱 Ent 迁移在提审前必须逐项锁死以下 5 项隐式逻辑等价门禁 (自检并写入最终报告):

1. Ent Schema .Default(...) 零值入参一致性: 所有 Create* SQL 在结构体字段为零值时, 必须与原 backend/ent/schema/*.go 的 Go 层默认值 100% 一致 (如 status='active'、schedulable=true、rate_multiplier=1、concurrency、priority、codex_fingerprint_seed 等), 严禁把零值 ""/0/false 直接写进非空业务列覆盖 Ent 默认值。
2. SoftDeleteMixin 100% 等价: 所有软删表的 SELECT/JOIN/EXISTS/UPDATE 必须带 deleted_at IS NULL; Delete 保持 UPDATE ... SET deleted_at = NOW() 软删语义。
3. Ent Hook/Interceptor 100% 等价: credentialstore.Protector (SealAccount/OpenAccount、SealUser/OpenUser、SealAPIKey/OpenAPIKey) 全读写分支无遗漏; AfterAccountCommit (dbtx 提交后触发 scheduler_outbox/schedulerCache 同步) 与源库 ent tx.OnCommit 时机完全一致 (回滚不触发)。
4. 事务原子性与行锁等价: SELECT ... FOR UPDATE、余额原子扣减 RETURNING、dbtx.WithTx 跨仓储共享同一 *sql.Tx 与源库 ent.Tx 完全等价。
5. 错误翻译等价: sql.ErrNoRows 与 PG 23505 唯一约束冲突经 translatePersistenceError 产出的领域错误与源库 dbent.IsNotFound/dbent.IsConstraintError 逐点一致。

把这 5 项逐条自查结果 (含对照点) 写进最终 worker_done 报告。其余任务与门禁不变。
