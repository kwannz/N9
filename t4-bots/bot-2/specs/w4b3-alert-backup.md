工作树纪律 (首要约束): 只允许在你启动时的隔离工作树内读写并留在当前分支; 严禁 cd 到主仓库目录, 严禁 git checkout 新建/切换分支, 严禁在主工作树内 git add/commit/stash/merge。共用默认 GOCACHE。

你是 Orca 中被派出的 worker (pi agent)。仓库在你启动时的工作树, 基线分支 pro-main。NOEXP 商用定制版 sub2api (Go backend)。

任务: Wave 3 WS-4B3 —— 低流量全失败告警门槛 + 备份/归档安全与后量子校验。

独占文件范围 (不得越界):
- backend/internal/service/ops_alert_evaluator_service*.go, backend/internal/service/ops_alert_models.go
- backend/internal/service/backup_{archive,service,retention}*.go
严禁触碰: backend/internal/repository/** (含 backup_pg_dumper.go, 另有 worker 正在改), payment_*, handler/**, pkg/**, cmd/**, openai*/grok*

交付目标:
1. ops_alert_evaluator_service.go 告警评估门槛改为 request_count >= 20 || error_count >= 5: 生产事故真实序列是每分钟 0–7 个请求且 100% 失败, 原"至少 20 请求才评估"门槛会完全漏报。用该 0–7 req/min 全失败序列写死回归单测 (逐分钟断言必须告警)。另补:
   - LLM 延迟告警基线 (P95 > 45s / P99 > 75s);
   - 单点可用账号预警 (可用 <=1 && reset_credits_available==0 && 周耗>=50%)。
2. backup_{archive,service,retention}*.go 安全与保留:
   - NUL 字节拦截 (文件名/内容/路径参数);
   - 备份与归档体积上限 (可配置, 超限拒绝并留审计);
   - 后量子 age 密文头精确校验 (mlkem768x25519), 非法/缺失头一律拒绝解密或拒绝导入;
   - 时间窗口保留策略 (按天/周保留规则, 边界含等于值)。
   每项补单测, 关键风险项补 PBT。

刚性红线: 不破坏既有告警与备份的既有行为 (只在门槛/校验上收紧或修正); 不引入新依赖 (用标准库或仓内既有); 中文头注释 3-6 行。

规则: 仓库无 GitHub remote, 不开 PR, 本地分支+commit 交付; 不合并其他 worker 分支; 提交前自查 diff 严格限于独占范围; 非零测试退出 = 任务失败。

交付门禁: go vet ./internal/service/...; go test -count=1 -race -tags=unit -run 'TestOpsAlert|TestBackup' ./internal/service/...; git diff --stat 核验边界。worker_done 报 branch + commit SHA + 证据。
