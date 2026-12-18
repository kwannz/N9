# Memory

One line per fact, newest first. Longer notes go in memory/<topic>.md.

- 2026-12-09 Owner 强制验证门禁：先聚焦最短主线让全仓跑通、减少无效 P2 开发，且**必须直接使用真实数据测试校验**（本机隔离 `postgres:18-alpine` + `redis:8-alpine` 重放全量迁移 + `go test -tags=integration` + 真实启动服务全链路 HTTP/WS/`SIGUSR1` 排空 + `ego-browser` 前端冒烟，绝不以纯 mock 单测交差）。
- 2026-12-09 Owner 拍板发版节奏与四项强约束：先按原规划完成整体开发（含 WS-3A 脱 Ent、Wave 3 全部 P0/P1 加固、Wave 4 删 7 平台），定时巡检不停顿不卡滞；对已合入全部历史切片做全量遗留与 `sub2api` 源库逻辑一致性复核；针对大用户量高并发场景专项审校并收口连接池/队列/超时/限流/缓冲/锁 TTL 等数值配置（严守商业硬红线不变）。 · from: Automation pro-sub2api 切片卡滞与主树巡检
- 2026-12-09 规划与监控硬规则（Owner 复盘问责固化）：严禁规划超 50 文件/单周期跨多阶段的巨切片（必须按「编译+单测绿」切首个可合入里程碑）；并行拆包必须基于真实 `git diff` 精确文件差集而非按目录粗粒度阻塞；项目活跃期间强制开启 20 分钟定时巡检自动化（单切片超 35 分钟无 commit 或脏文件 ≥80 立即催办强切，超 60 分钟停滞升级 Item `needs-you`）。 · from: another agent
- 2026-12-08 Owner 拍板 Wave 4 方案 A：pro-sub2api 同步串行删除 7 个未上线平台（ollama_cloud / opencode_go / cn_provider / deepseek / kimi / zhipu / minimax），明确保留 openai / anthropic / gemini / vertex / antigravity / grok(xai) / kiro / typesafe / command_code / cline / composite，排在 WS-3A 与 Wave 3 P0/P1 加固合入后串行逐个执行并落盘 docs/ 删除清单（详见 memory/pro-sub2api.md）。
- 2026-12-08 Owner 最高重构边界铁律：严格保持 sub2api 源库所有业务/协议/透传/错误码/数据库隐式语义（默认值、软删、加解密拦截器、事务提交回调）100% 不变，仅允许做代码实现层面的等价替换（如脱 Ent 换静态 SQL、定点算术替代 decimal、标准库替代冗余第三方库、消除重复样板），严禁在重构中擅自收紧入站参数或改变源库既有错误码/透传行为（详见 memory/pro-sub2api.md）。
- 2026-12-08 Owner 刚性红线补充：必须 100% 保存 sub2api 全部商业逻辑（支付/充值/退款/拒付/返利/订阅/兑换码/优惠码/渠道定价/模型广场含视频按秒与生图按张/插件/双地域文案/全量前端业务视图），严禁在瘦身中误删任何商业功能或破坏与上游 https://github.com/Wei-Shaw/sub2api/issues 及 pulls 的持续合流兼容性（详见 memory/pro-sub2api.md）。
- 2026-12-07 Owner 明确分工规则：规划者和监督者只负责只读调研、制定架构与并行切片规划、以及全程验收监督，绝不自行启动开发 workers；启动 workers（/swarm 模式并行开发）统一交由 多并行开发者 执行（详见 memory/pro-sub2api.md）。
