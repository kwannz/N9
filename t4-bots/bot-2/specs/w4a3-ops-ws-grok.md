工作树纪律 (首要约束): 只允许在你启动时的隔离工作树内读写并留在当前分支; 严禁 cd 到主仓库目录, 严禁 git checkout 新建/切换分支, 严禁在主工作树内 git add/commit/stash/merge。共用默认 GOCACHE, 不要设隔离缓存副本。

你是 Orca 中被派出的 worker (pi agent)。仓库在你启动时的工作树, 基线分支 pro-main。NOEXP 商用定制版 sub2api (Go backend)。

任务: Wave 3 WS-4A3 —— 运维日志索引修复 + gpt-6-astra 前置校验(含 WS) + OAuth 安全审查详情剥离堵漏 + Grok WS 排空钩子。

独占文件范围 (不得越界):
- backend/internal/repository/ops_repo.go + 其单测
- backend/internal/pkg/openai/constants*.go, backend/internal/pkg/apicompat/*_to_responses*.go
- backend/internal/service/openai_ws_*.go, backend/internal/service/openai_gateway_response_handling.go, 相关 *_test.go
- backend/internal/handler/grok_audio.go, backend/internal/service/grok_audio.go, 其测试
严禁触碰: backend/ent/**, internal/repository 下其他文件, cmd/server/**, payment_*, param_guard*, ops_alert*, backup_*

交付目标:
1. ops_repo.go 的 buildOpsSystemLogsWhere: 移除 LOWER(COALESCE(...)) / COALESCE(..., '') 包装, 改裸列等值匹配, 恢复 5 个 B-tree 索引; 单测写死断言"生成 SQL 内绝不出现 LOWER(/COALESCE( 函数包装", 并给出合成 100 万行数据下 explain 前后对比或等价性能证据 (无法跑 DB 则给静态 SQL 断言 + 说明)。必须保证语义不变 (原先大小写不敏感匹配的地方, 需确认 DB 端是否 CITEXT/低层 collation; 若原语义确需不敏感, 用 citext 或 index-friendly 等价形式, 不得悄悄改变查询语义)。
2. pkg/openai/constants.go: ValidateGPT61ReasoningEffort 补齐 gpt-6-astra 拦截 "none"/"minimal"; 并把该校验接入 WS 每一轮请求入口 (openai_ws_forwarder*), 不只 HTTP。核验 WS v2 ctxkey.Model 透传、断连/pipelining 落账、全 WS 入口 SSRF 校验(代理/重定向)。
3. 共享 OAuth 安全审查详情剥离绕过堵漏 3 处: 核验 openai_gateway_response_handling.go 及全部 HTTP/SSE/WS 响应错误分支, 找出并堵死 3 处绕过剥离路径 (跨用户泄露他人内容), 每处补回归单测。
4. Grok Realtime WS 排空钩子: handler/grok_audio.go + service/grok_audio.go 感知 drain 取消信号, 收到后主动发 WebSocket 优雅关闭帧退出长会话; 暴露一个可被 cmd/server 挂载的接口/注册点 (本切片不接 cmd/server)。

刚性红线: 不改变对外 API 形状与业务语义; 不引入新依赖; 中文头注释 3-6 行 (新建/重构文件)。

规则: 仓库无 GitHub remote, 不开 PR, 本地分支+commit 交付; 不合并其他 worker 分支; 提交前 git status 自查 diff 严格限于独占范围; 非零测试退出 = 任务失败。

交付门禁: go vet 范围内包; go test -count=1 -race -tags=unit 范围内包; 定向单测 (OpsSystemLogsWhere / SafetyReview / GPT61 / GrokRealtime / OpenAIWS 相关) 全绿; git diff --stat 核验边界。worker_done 报 branch + commit SHA + 证据。
