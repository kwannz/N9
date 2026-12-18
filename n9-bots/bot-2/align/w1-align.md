规划者已发布总规划。你的任务对齐为 Wave 1 WS-2: 100x 热路径全链路接通 (零新增外部缓存, 纯算法与 I/O 降维)。若你已做出本范围外的改动, 先 git checkout 恢复再执行。

独占文件范围: backend/internal/db/sqlc/**、backend/internal/service/billing_service*.go、backend/internal/service/billing_fixedpoint.go、backend/internal/service/usage_* (账单写入池)、SSE 非改写流式写出路径。

任务:
1. 计费热路径 100x: BillingService.computeTokenBreakdown 全量切至预编译 CompiledPriceCard (billing_fixedpoint.go 已就绪, 22.74 ns/op 0 allocs; 定价/渠道覆盖变更时预编译), 彻底移出计费热路径上的浮点/shopspring/decimal 分配。
2. 选号加载 100x: 将 accounts_hot.sql (GetAccountWithProxyAndGroups & ListSchedulableAccountsByGroupAndPlatform 单条 JOIN/LATERAL) 接入热路径, 扫描入紧凑 AccountHot 结构, 消灭选号 4–5 次串行查询与大 JSON 反序列化。
3. 账单落库 20x–50x: UsageRecordWorkerPool 实现 50ms / 256 条有界微批合并器 (usage_logs 走 pgx.CopyFrom 二进制协议, 同用户余额内存聚合扣减; 队列满或停机时同步刷盘零丢账)。
4. SSE 流式零拷贝: 无需改写模型名/tool 的 data: 帧直接写 []byte 到 bufio.Writer, 消除 []byte→string→[]byte 往返分配。

红线: 不得改变任何可观察行为: 定价倍率 ($5 门槛、Standard 0.6x/Fast 1.2x、通道级覆盖、长上下文阈值、ServiceTier)、混合计费不丢账单、四层选号优先级、轮换顺序、风控阈值。

交付门禁: 同机 -benchmem 前后实测对比报告: 计费 <30 ns/op 0 allocs; 单次选号数据加载 P99 <0.2ms; 微批吞吐 >=20x。附 git diff --stat、go build ./cmd/server && go vet ./...、go test -race 目标包原始输出。

其余规则不变: 新增/重构文件顶部附 3–6 行中文头注释; 自己开 PR 管到全绿; 不合并其他 worker 分支; 集成由协调者负责。
