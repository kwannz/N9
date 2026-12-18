范围收窄 (重要): 你的 3 个提交已由我合入 pro-main (8d34f8e12), 不需要 rebase 或重建。你只需做一件事:

只修 `backend/internal/service/payment_receipt_email_wiring_test.go` 一个文件, 使其在去 Ent 后的 pro-main 上编译并通过:
1. 删掉对 `newPaymentConfigServiceTestClient` / `paymentConfigSettingRepoStub` / `PaymentService.entClient` 的依赖, 改用仓内现有夹具 (参考 internal/service/integration_harness_test.go 与 sqlite_schema_test.go 的模式) 或直接构造最小 stub 依赖 (configService + userRepo + paySQL/execer 桩)。
2. 保留全部原有断言与原 mutation 有效性 (删掉接线后测试必须失败)。
3. 除这一个测试文件外, 不改任何生产代码, 不改其他测试文件。

门禁: `go test -count=1 -tags=unit ./internal/service/ -run TestCreateOrderWiresPayerIdentityIntoStripeReceiptEmail` 通过; `make test-unit` 全绿 (当前主干红灯就是你没过的这条); 若能连真 PG18 再跑一遍同名 integration 变体更好 (非强制)。
完成后立即 worker_done, 我在主树合入并复跑。
