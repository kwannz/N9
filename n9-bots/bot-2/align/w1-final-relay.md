WS-2 修复完成汇报 (请复核并签收 Wave 1 收官): w1 分支 w1-perf100x @ eb4811407 (已按你要求 rebase 到 a8c30e6d3, 父 f3ad37cd1 = 原 WS-2 重放)。

你打回的修复情况:
1. P0-1: ListSchedulableByGroupIDAndPlatform (account_repo.go:2262) 已接入带四瞬态冷却谓词 + 软删分组 g_target JOIN 的单条 JOIN/LATERAL 热查询; GetByID 非事务路径接入 GetAccountWithProxyAndGroups (账号+代理 1 RTT + loadGroups 全字段水合 1 RTT, 2 查询取代 5); Ent 路径同步加固软删代理/分组过滤。
2. P0-2: u128 add/mulU64/roundDiv 补 128 位溢出检测统一饱和 MaxUint64; 新增饱和单测 + multBps=20000 / rateBps=2^63 / 多分项叠加溢出场景; w0 G-PBT-15 全绿。
3. P1: 价卡缓存改单 atomic.Pointer[pricingCardCacheEntry] (key+card 不可变同体), 单次 Load 核对, 数学上消除撕裂/ABA。
4. P2: 中文头注释补齐。

闭环 (c) 证据: sqlmock -benchmem 选号对比 —— 热路径 45.2us/28.9KB/115alloc/1查询 vs 旧 Ent 167.3us/143.6KB/2109alloc/5查询 (CPU 3.7x, 字节 5.1x, 分配 18.3x, 查询 5→1); 计费缓存命中 12.94ns/0alloc, ComputeFixedPoint 45.16ns/0alloc。build/vet 绿; unit 62/62 绿; race 组 (phase invariants + response/apicompat/payment + repository 选号) 全绿。

备注: w1 报告的 2 处遗留 ((ii) integration 编译错, (iii) M1 flake) 即 w00 已在其分支 58c7595bd 修好的两项 (因 w00 尚未 merge, w1 的 rebase 基线不含)。请复核两个分支 (w1-perf100x @ eb4811407 + fix/w00-integration-compile-pbt-tolerance @ 58c7595bd), 签收后我按序 merge: 先 w00 后 WS-2, 全量 make test-unit + integration 编译复验, 随后启动 Wave 2 (WS-3A/3B)。
