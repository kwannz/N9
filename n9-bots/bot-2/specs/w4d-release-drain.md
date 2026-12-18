工作树纪律 (首要约束): 只允许在你启动时的隔离工作树内读写并留在当前分支; 严禁 cd 到主仓库目录, 严禁 git checkout 新建/切换分支, 严禁在主工作树内 git add/commit/stash/merge。共用默认 GOCACHE。

你是 Orca 中被派出的 worker (pi agent)。仓库在你启动时的工作树, 基线 pro-main (=5ea27eb8e)。NOEXP 商用定制版 sub2api (Go)。这是**发版阻断项 P0**: 生产已因该缺陷发生事故 —— 停机强停留下永不过期的 billing:activity 预占锁, 导致该用户后续请求永久 503。

任务: 实现 SIGUSR1 无强停排空协议 (优雅停机), 让发版可以安全进行。

独占文件范围 (不得越界):
- backend/cmd/server/main.go, backend/cmd/server/wire.go, backend/cmd/server/wire_gen.go
- 新建 backend/cmd/server/shutdown_*.go 与其 _test.go (排空编排与 env 解析放这里)
- 新建 backend/internal/drain/** (排空注册表小包, 供 WS/长连接挂接)
- .env.example 与 backend/docs/ 或 docs/ 下运维 runbook (新增文件)
严禁触碰: backend/internal/repository/**, backend/internal/service/**, backend/internal/handler/**, backend/internal/payment/**, backend/migrations/**, frontend/**

交付目标:
1. 新增 internal/drain 小包 (≤150 行, 标准库): 注册表支持 Register(name string, closer func(ctx) error) / Unregister; Begin() 触发全局 drain 信号 (暴露 Draining() bool 与 Ctx()); Wait(ctx) 等待所有 closer 完成并把错误聚合返回。要求: 并发安全、幂等 Begin、Wait 可超时、零 panic。
2. cmd/server/main.go:
   - 增加 SIGUSR1 handler: 收到后进入 drain 模式 —— (a) 健康检查/新请求入口开始返回 503 或非就绪 (由 drain 状态驱动), (b) 触发 drain.Begin(), (c) 继续服务在途请求;
   - 保留 SIGTERM/SIGINT 语义为"直接走既有 shutdown 流程", 但顺序改为: 先 maintenance/drain → 等在途计费与 activity 归零 → 才 server.Shutdown;
   - 关闭超时改为可配置: env SERVER_SHUTDOWN_TIMEOUT_SECONDS, 默认 90, 解析后钳位 [5,300] (越界/非法值取默认, 不得溢出或 panic);
   - provideCleanup 顺序排空 20 秒 (env 可覆盖 SERVER_CLEANUP_TIMEOUT_SECONDS, 默认 20, 钳位 [5,120]);
   - 关键不变量: 排空超时时**绝不强停** —— 记录 ERROR 日志、保持未就绪状态、以非零退出码退出, 由编排层(维护门/网关)继续挡住新流量, 而不是留下孤儿锁。
3. wire.go 与 wire_gen.go: 把 drain.Registry 注入, 路由层与 WS 入口能读到 drain 状态 (只做最小接线, 不重写 DI 图); 与 wire_gen 保持一致 (若项目用 wire 生成, 手改两处保持一致并说明)。
4. 把排空状态接入现有就绪/健康检查 handler (若存在 /healthz、/readyz 等), draining 时返回非就绪。
5. 提供运维 runbook 文档: 发版顺序 (备份 → 开维护门 → 发 SIGUSR1 → 等 in-flight 与 billing:activity 归零 → docker stop → 切换 → 验证), 以及"超时不得强停"的红线与手动应急处置。

刚性红线: 不改变任何 API 形状与业务行为; 不引入新依赖 (标准库); 不改 repository/service/handler/payment 代码 (接线只用接口/读取 drain 状态); 中文头注释 3-6 行 (新建文件)。

规则: 仓库无 GitHub remote, 不开 PR, 本地分支+commit 交付; 不合并其他 worker 分支 (另有 3 个 worker 在并行改 repository/service/handler); 提交前自查 diff 严格限于独占范围; 非零测试退出 = 任务失败。

交付门禁: go build ./cmd/server 绿; go vet ./cmd/server/... ./internal/drain/...; 新增单测全绿 (SIGUSR1 进入 drain 后新请求被拒/在途完成/超时以非零退出且不强停/超时钳位边界 5 与 300 与非法值); go test -count=1 -race ./internal/drain/... ./cmd/server/...; git diff --stat 核验边界。worker_done 报 branch + commit SHA + 证据 + 运维 runbook 文件路径。
