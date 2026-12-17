# WS-5-MIN 定点返修（w5min-p0-hardening @ 7886b4ade，4 项阻断）

你在既有隔离工作树 `/Users/leon/orca/workspaces/pro-sub2api/w5min-p0-hardening`
（分支 `w5min-p0-hardening`，HEAD `7886b4ade`）内定点返修。

## 首行铁律
只允许在启动时 `$(pwd -P)` 的隔离工作树内读写并留在当前分支；严禁 cd 主工作树
`/Volumes/ROG ESD-S1C Media/pro-sub2api`、严禁 `git checkout`/`rebase`/`merge`/`push`、
严禁设置隔离 `GOCACHE`（共用默认）。

## 保留已 PASS 项勿回退
`content_moderation` CSR 恢复、2 处异步 SSE `runGuardedSSEReader`、
`DecisionTrace.BindRequestTrace` 栈式修复、`billing_service.fallbackWarnSeen` cap=2048、
Compose Redis `--maxmemory`/`volatile-lru`/`--save ""`。

## 独占文件边界（其余一律禁碰）
- `backend/internal/config/**`
- `backend/migrations/runner.go`（或 `backend/internal/repository/ent.go` 迁移入口）
- `backend/internal/repository/redis.go`
- `deploy/docker-compose.yml`、`deploy/docker-compose.local.yml`、`deploy/docker-compose.standalone.yml`
- `backend/internal/service/concurrency_service*.go`
- 下列 20 个 `backend/internal/service/` 代理调用文件及对应测试（**严禁触碰 `cmd/server/**`、`internal/handler/**`、`internal/payment/**`**）

## 必改 4 项
1. **[P0] DSN 超时打断启动期迁移**：`config.go:1691-1727` 保留 `connect_timeout=5` / `idle_in_transaction_session_timeout=30000`（仅当环境变量未显式覆写时注入默认）；在 `migrations/runner.go`（或 `ent.go` 迁移入口）的迁移会话/事务内显式 `SET statement_timeout = 0; SET lock_timeout = 0`（迁移后恢复），保证启动期全量迁移不被 15s 打断而运行时慢查询仍命中超时；补真 PG18 实测证明。
2. **[P0] `ResolveBoundProxyURL()` 补齐漏改 18 处 + 修 2 处瑕疵**：
   - 补齐 18 处软回退入口：
     - OpenAI/Grok/Media/WS（13 文件 15 处，注意 WS 入口真实文件名为 `openai_ws_forwarder_ingress.go`）：`openai_gateway_chat.go:130`、`openai_gateway_chat_passthrough.go:88`、`openai_gateway_responses_compact.go:55`、`openai_gateway_responses_ws_v2.go:254,487`、`openai_ws_forwarder_ingress.go:1303,1448`、`openai_images_responses.go:1904`、`grok_audio.go:174`、`grok_media.go:736,840`、`seedance.go:118`、`openai_live.go:313,465`；
     - Gemini/Antigravity/Bedrock（5 处）：`antigravity_gateway_claude.go:88`、`gemini_chat_completions_compat_service.go:141`、`gateway_bedrock.go:95`、`antigravity_gateway_upstream.go:76`、`gateway_service.go:1491`。
   - 修 2 处瑕疵：① `gemini_messages_compat_service.go:584,1148`（连同 `gemini_chat_completions_compat_service.go:141`、`gateway_bedrock.go:95`）绑定代理不可用时改走 `s.handleUpstreamTransportError(...)`，实现 10m 临时停调 + Ops 归因 + failover；② `gateway_websearch_emulation.go:190-195` 直接透传保留 `*boundProxyUnavailableError`（`ErrBoundProxyUnavailable` 身份链），禁止重包为裸文本 `ResponseBody: []byte(err.Error())`。
3. **[P0] `config.go` H2C int32 上界 + 时长上界 + Redis 池/Compose 闭环**：
   - `config.go:3026-3042` 补 `H2C.MaxUploadBufferPerConnection`/`MaxUploadBufferPerStream <= 64MiB`（防 `server/http.go:144-145` int32 溢出为负）、`H2C.IdleTimeout`、`H2C.MaxConcurrentStreams <= 4096`，并将 `server.idle_timeout`、`usage_cleanup.*`、`gateway.openai_ws.*`、`gateway.concurrency_slot_ttl_minutes`、`gateway.usage_record.task_timeout_seconds`、`db_fallback_timeout_seconds` 收口到合理上界（`<= 86400s` 或 `<= 1440m`）；
   - `repository/redis.go:33-44` 补 `PoolTimeout: 2 * time.Second`、`ConnMaxIdleTime: 5 * time.Minute`；
   - `deploy/docker-compose.yml|local.yml|standalone.yml`：`REDIS_POOL_SIZE:-1024` → `${REDIS_POOL_SIZE:-256}`，`REDIS_MIN_IDLE_CONNS:-10` → `${REDIS_MIN_IDLE_CONNS:-32}`。
4. **[P1] `concurrency_service.go:448,466` 安全退出**：保留 32 并发分块刷新不变；`:448` `sem <- struct{}{}` 改为 `select { case sem <- struct{}{}: case <-stopCh: return }`；`:466` 用派生自 `stopCh` 的 ctx 替代 `context.Background()`。

## 验收与提交
- 门禁：`go build ./cmd/server && go vet ./...` + 相关包 `-race` 单测 + 真 PG18「迁移与超时共存」集成测试全绿。
- 每处修复先红后绿补测试。第 1/3 项完成且 unit 门禁绿后**立即 `git add -A && git commit` 落盘第一个里程碑提交**（严禁零提交状态下堆后续改动），后续修复/PG18 实证作为后续提交。
- 提交后立即报告 commit SHA 与门禁结果，严禁自行合入 pro-main。
