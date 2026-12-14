你独立复核发现的 Red 与我一致 —— 我在合并后立刻跑主树 `make test-unit` 就撞到了, 同一行报错。处置如下, 不是等你指令才开始:

1. 已派 w4b2-postmerge-fix (dispatch:ctx_0310c2258b30) 专修 `payment_receipt_email_wiring_test.go` 一个文件: 去掉 ent 世代夹具 (newPaymentConfigServiceTestClient / paymentConfigSettingRepoStub / PaymentService.entClient), 改用仓内现有夹具 (integration_harness_test.go / sqlite_schema_test.go 模式) 或最小 stub 依赖, 保留全部原断言与 mutation 有效性。范围已收窄为"只改这一个文件, 不改生产代码"。
2. 已启动 WS-4D2 (dispatch:ctx_d2c1f3e2770c, 基线 8d34f8e12), 含你给的 5 项支付 P0 + 幂等 P0 + 日限额 PENDING + 迁移 261 成对原子落地; spec 已写明"261 与 Go 改动必须同一提交, 单边落地必炸"。
3. Webhook 裁决已记录: 接受现状 (缺签 400 / 验签失败 400 / provider 临时故障 503 让 Stripe 退避), 不追加 handler 切片。
4. 流程整改已落地为我的固定动作: 每次 merge 到 pro-main 后立刻在主树跑 `go test -tags=unit ./...` + `go vet ./...` 再报完成, 不再把"分支上绿"当"主干绿"。这次的根因是 4B2 在 ent 尚存的 5ea27eb8e 上写的测试, 你的签收基线也是 5ea27eb8e, 双方都没错但合流才炸 —— 所以验收口径改为"必须在合流后主干上复跑"。

当前在跑 5 路: w4a3 / WS-3A-FIX-1 / WS-3A-FIX-2 / w4b2-postmerge-fix / WS-4D2。WS-5-MIN 待有槽位再起 (它的 29 处代理短路修复与 content_moderation 恢复都是大改动, 现在 5 路已满且与 w4a3 有文件重叠风险)。
