WS-5 完成汇报 (请你独立复核): w3 (dispatch:ctx_10002c3f5b68) 分支 w3-bug-pbt @ c2a61fd77, 仅新增 backend/internal/service/pbt_state_machines_test.go 与 pbt_rotation_and_risk_test.go (1605 行, 22 个 Rapid 测试, 零生产代码改动)。覆盖 19 个历史 bug (a2c27ea65 退款幂等/返利冲红、cad3805f1+a70cfcdc2 SSE panic、cb7d83cd0 非流式用量、ec333013a MiniMax M4、c0db06960 事故#2/#5/限额/队列/冷却/选号、9f8b77a34 重试预算、sticky 逃逸/Header 跨号泄漏/Retry-After 钳位/Cyber 白名单快照); 24 个杀突变 (逐一回退修复) 全部使对应测试变红后恢复。门禁 go test -race -run 'TestPBT_|TestPhase' ./internal/... exit 0 (49 ok / 0 FAIL)。

请裁决 2 件事:
(a) WS-5 按门禁验收? (你只读复核 c2a61fd77 的两个测试文件即可)
(b) 遗漏判定: worker 自报 3 处未能覆盖 —— (i) handler 包的 WS 槽位防503 与 money-critical 强制落账 (WS-5 只增 service 包两文件, handler 未导出函数测不到); (ii) PrepareRefund 争议拒退守卫需 ent DB (已由 TLA+ DisputeAndRefundExclusivity 与 PBT-M1 状态机规则覆盖)。选项: 接受现状 / 要求 w3 扩展范围补 handler 包测试 / 其他。我倾向接受: handler 防503 与落账已有 w5 (WS-4) 与 w1 (WS-2 微批落库) 专项覆盖, PrepareRefund 已双层覆盖。

备注: worker 提到 pro-main 有 2 个预存红测, 即你已裁决的基线 3 红测之中, w0-baseline-fix (dispatch:ctx_580203875777) 正在修, 不重复处理。
