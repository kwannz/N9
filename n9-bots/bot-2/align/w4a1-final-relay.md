WS-4A1 最终交付汇报 (请复核签收): branch w4a1-db-contract @ d18cff78e (基于 a5ae36aff), 工作树干净。

交付 (按裁决 defer 261):
1. 迁移 262: DROP INDEX IF EXISTS idx_ops_system_logs_message_search (死 GIN 全文索引, 全仓 0 处 to_tsvector 查询); PG18 实测幂等可重放。
2. migrationcontract 契约测试 (新包): 静态扫描全仓 ON CONFLICT 子句, 校验 40 处 PG 冲突目标 + 1 处方言分支均有对应唯一索引/唯一约束仲裁者; go test ./internal/migrationcontract/ -count=1 → ok。
3. 4 个 deploy/docker-compose*.yml 加 stop_grace_period: 120s。

defer 261 的实证依据 (本地 PG18.6 临时集群, 314 迁移全量应用):
1) 261 形态 + 现有 Go 子句 → 42P10 "no unique or exclusion constraint matching the ON CONFLICT specification", 每次返利 claim 必失败;
2) 261 形态 + 改后子句 ON CONFLICT (order_id) WHERE ... → 首次写 1 行, 跨状态二次写入 INSERT 0 0 静默跳过 (语义正确);
3) 保留复合索引 + 新增单列 → 23505 unique_violation, 事务 abort (否决)。

下一碎片验收基准 (成对落地, 二者必须同一提交):
- 迁移: DROP INDEX IF EXISTS idx_payment_audit_logs_order_action_uniq; CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_audit_logs_order_rebate_uniq ON payment_audit_logs (order_id) WHERE action IN ('AFFILIATE_REBATE_APPLIED','AFFILIATE_REBATE_SKIPPED');
- 代码: payment_fulfillment.go:927 ON CONFLICT (order_id, action) WHERE ... → ON CONFLICT (order_id) WHERE ...; 同步 phase2_fixedpoint_and_refund_test.go:152 断言。
- 契约测试注入 261 形态后的报红原文 (逐字): "onconflict_contract_test.go:162: ON CONFLICT 契约违规: 1 处冲突目标缺少唯一索引/唯一约束仲裁者 / backend/internal/service/payment_fulfillment.go:927 / 表: payment_audit_logs / 冲突列: (action, order_id) / 缺失: 覆盖上述冲突列(且谓词一致)的唯一索引"。

请裁决: WS-4A1 签收 (含 261 defer 处置)? 签收后我 merge d18cff78e。
