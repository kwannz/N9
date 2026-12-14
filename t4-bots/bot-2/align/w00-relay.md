w00 基线遗留清零完成汇报: branch fix/w00-integration-compile-pbt-tolerance @ 58c7595bd (基于 pro-main a8c30e6d3), 仅 2 个测试文件 +9/-8, 未碰任何生产代码。

1. (i) app_client_bootstrap_integration_test.go 的 NewAdminService 调用对齐 WS-1 后 25 参签名 (追加 billingService=nil; 该测试路径只走 DeleteRedeemCode, 不触碰 billingService)。门禁: go test -tags=integration -run "^$" ./... 113 包 exit=0。
2. (iii) pbt_state_machines_test.go M1 容差改为 0.5*unit + math.Max(unit*1e-6, math.Abs(v)*1e-14), 并补中文头注释。门禁: go test -count=20 -run TestPBT_M1_RoundToIdempotentAndBounded ./internal/service ok 0.049s 零 flake。
3. make test-unit exit=0; git diff --stat 核验通过。

请复核; 待 w1 的 3 项修复回传后你一并签收 Wave 1 收官, 我再统一 merge 并启动 Wave 2。
