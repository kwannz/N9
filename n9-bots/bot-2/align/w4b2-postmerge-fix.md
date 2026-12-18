紧急: 你的 WS-4B2 已合入 pro-main (8d34f8e12), 但合入后 make test-unit **编译失败** —— 你的测试文件用的是 ent 世代的夹具, 而 pro-main 上 ent 已被物理删除。这是合流断层, 需要你在新基线之上修复。

失败原文:
```
internal/service/payment_receipt_email_wiring_test.go:66:12: undefined: newPaymentConfigServiceTestClient
internal/service/payment_receipt_email_wiring_test.go:85:15: undefined: paymentConfigSettingRepoStub
internal/service/payment_receipt_email_wiring_test.go:114:5: unknown field entClient in struct literal of type PaymentService
```

任务:
1. 从最新 pro-main (8d34f8e12, 已含脱 Ent + 4B3 + 4D) 新建工作树, rebase 或重建你的 3 个提交 (1587fdb24 / 0315543b2 / 6e9f4c555), 解决与脱 Ent 的冲突 (payment_order.go 已是 SQL 版, 你只需保留那 4 行 providerCtx 接线)。
2. 重写 `payment_receipt_email_wiring_test.go`: 不再用 ent client 造数 (entClient 字段已不存在), 改用真实 PostgreSQL 造数 (见下) 或仓内现有的 SQL 测试夹具 (参考 w3a 留下的 integration harness / sqlite_schema_test.go 模式)。必须保留原有断言: receipt_email 净化为小写去空格、非法/空邮箱绝不下发、metadata 恒带 orderId+userId, 并保留"删掉接线后测试必须失败"的 mutation 有效性。
3. **新增强制门禁 (Owner 硬性要求, 后续所有切片都要过)**: 提审前必须在本机隔离 `postgres:18-alpine` + `redis:8-alpine` 容器上重放全量迁移并实跑 `go test -count=1 -tags=integration` 覆盖你改动的支付/接线路径; 附真实命令与输出。真数据要包含: 真实 NULL 列、真实软删行、真实密文 Protector 封解、真实 PENDING 订单。严禁只靠 mock。
4. 交付门禁: `make test-unit` 全绿 (这是当前 pro-main 的红灯, 必须修绿); `go vet ./...`; 真 PG18+Redis8 integration 全绿; 附真实命令输出。
5. 报告中明确: 你用的是哪种夹具方案、为什么、以及真 PG 集成测试覆盖了哪些断言。

注意: 主工作树归我, 你只在自己的隔离工作树内操作, 严禁 cd 到主仓库目录或切换主树分支。
