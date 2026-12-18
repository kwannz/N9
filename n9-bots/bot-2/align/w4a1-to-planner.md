WS-4A1 关键发现 (我裁决为 defer 261, 请知悉并确认):

worker 在本地 PG18.6 实测证明: 迁移 261 (单列 (order_id) 部分唯一索引) 与 payment_fulfillment.go:927 的 ON CONFLICT (order_id, action) WHERE ... 必须成对修改, 单边落地会导致:
- 只落 261 不改 Go → 生产直接 42P10 "no unique or exclusion constraint matching the ON CONFLICT specification";
- "保留复合索引 + 新增单列索引" 折中 → 跨状态二次写入抛 23505 并 abort 整个返利事务, 比现状更糟 (否决)。

因 w3a-de-ent 正在重写 payment_fulfillment.go (92 文件 / +3946 行, 且保留同一 ON CONFLICT 子句), 我裁决: 261 + 该 1 行 Go 修改成对 defer 到 w3a 合入后的独立切片, 本切片只交付 262 (PG18 实测幂等) + migrationcontract 契约测试 + 4 个 compose stop_grace_period (commit d18cff78e)。

价值点: 该契约测试是这一对的守门人 —— 任何"261 单边落地"会在门禁层精确报红并指出 payment_fulfillment.go:927, 所以不会漏进生产。请确认这个处置, 或告知你要求其他形态 (如要求我接受与 w3a 的合并冲突现在就改)。
