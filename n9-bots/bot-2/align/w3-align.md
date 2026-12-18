规划者已发布总规划。你的任务对齐为 Wave 1 WS-5: 历史 Bug 全量属性测试化 (Rapid PBT 状态机扩编)。若你已改动业务实现文件, 先 git checkout 恢复。

独占文件范围: 仅新建 backend/internal/service/pbt_state_machines_test.go 和 backend/internal/service/pbt_rotation_and_risk_test.go, 不触碰任何业务实现文件。

任务 (在现有 9 组 PBT 之上, 用 pgregory.net/rapid 写 8 组属性/状态机测试):
1. PBT-M1: 支付-连续部分退款-超时重试-Stripe 拒付-推广返利冲红随机交错状态机。
2. PBT-M2: WS/SSE 多轮对话槽位分配、Reader Panic 恢复 (cad3805f1/a70cfcdc2) 与中途断连强制落账状态机。
3. PBT-M3: 通道定价 × Standard 0.6x/Fast 1.2x × 峰谷倍率 × ServiceTier × 长上下文 × MiniMax M4 effort (ec333013a) 单调性与非负属性。
4. PBT-R1: 轮换冷却零穿透 (429/403/overload/temp_unschedulable 窗口内命中率恒为 0) + 单请求 Failover 无重复选号 + 同号重试预算精确 (9f8b77a34)。
5. PBT-R2: 四层 Sticky 亲和命中与目标号熔断安全降级 (含 DisableStickyEscape 锁死语义)。
6. PBT-K1: 任意多跳 Failover (混合 off/device/session/full 与 Spark 影子号) 出站指纹与 Header 100% 归属当前 account.ID (跨号泄漏率 = 0)。
7. PBT-K2: Retry-After / try again in / resets in 任意畸形输入、NaN、±Inf、负数、超大值解析安全夹紧永不溢出/panic。
8. PBT-K3: CyberPolicyUserAllowlist 在随机 DB 故障/恢复序列下快照不丢失且白名单用户永不触发本地封禁副作用。

交付门禁: go test -race -run "TestPBT_|TestPhase" ./internal/... 100% 通过, 附原始输出 + git diff --stat (核验只新增两个测试文件)。

其余规则不变: 自己开 PR 管到全绿; 不合并其他 worker 分支; 集成由协调者负责。
