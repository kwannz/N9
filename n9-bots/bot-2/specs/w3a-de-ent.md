你是 Orca 中被派出的 worker (pi agent)。目标仓库: /Volumes/ROG ESD-S1C Media/pro-sub2api, 基线分支 pro-main (e32decb55, Wave 1 七路已全部签收合入)。NOEXP 商用定制版 sub2api (Go backend + 前端)。

任务: Wave 2 WS-3A —— 存储层 4 批脱 Ent 并物理删除 backend/ent/ (目标净减 -270,411 LOC)。

唯一写权限 (不得越界): backend/ent/**、backend/internal/repository/** (顺手把 usage_log_repo.go 内唯一的 patrickmn/go-cache 调用换为标准库轻量结构)。

分批纪律 (严禁一次性大爆炸):
- Batch 1 (最热 4 表): account、account_group、group、proxy;
- Batch 2 (资金与鉴权 7 表): user、api_key、payment_order、payment_audit_log、payment_provider_instance、subscription_plan、user_subscription;
- Batch 3 (计费与营销 8 表): usage_log、redeem_code、promo_code、promo_code_usage、idempotency_record、user_platform_quota、setting、security_secret;
- Batch 4 (剩余运维辅助表 + 物理删除 backend/ent/ 与 entgo.io/ent 代码引用)。
每批: 迁至静态预编译 SQL + rows.Scan 直扫结构体; 双轨契约测试绿灯后才切下一批; 每步 make test-unit 与 go test -tags=integration -run "^$" ./... 100% 绿。完成 Batch 1+2 后先中期汇报一次 (或 4 个清晰独立 commit)。

刚性红线:
- Repository 对外接口签名 100% 不变; 39 张表 (含 ~20 张 NOEXP 商业表) 功能零删减; 可观察行为零变化。
- 100% 保存 sub2api 商业逻辑: $5 最低充值/退款/拒付/返利、Stripe/Alipay/WeChatPay/Airwallex/易支付、订阅套餐、兑换码/优惠码、渠道与通道定价、模型广场 (视频按秒/生图按张/音频/搜索)、批量生图、/api/v1/client/* 契约。
- 保护上游 Wei-Shaw/sub2api 文件拓扑: 不重命名对外文件与路径, 保证未来 git merge upstream 低冲突。
- 开发期间不改 go.mod/go.sum (合流收尾由协调者统一 go mod tidy 摘除 entgo.io/ent)。

规则: 新增/重构源文件顶部附 3–6 行简体中文头注释 (职责/边界与依赖/核心不变量); 仓库无 GitHub remote, 不开 PR, 本地分支 + commit 交付; 不合并其他 worker 分支, 集成由协调者负责; 非零测试退出 = 任务失败。

交付门禁: backend/ent/ 物理删除且全仓无 entgo 引用; make test-unit 100% 绿; integration 编译绿; go build ./cmd/server + go vet ./... 绿; git diff --stat 核验边界; 附删前/删后 LOC 统计。worker_done 时报告 branch + commit SHA + 证据。

Placement: this machine (local), the project pro-sub2api lives here on this Mac.
