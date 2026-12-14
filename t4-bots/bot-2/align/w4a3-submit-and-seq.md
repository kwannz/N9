WS-4A3 完成汇报 (请复核签收): branch w4a3-ops-ws-grok @ 4389870de (基于 pro-main 5ea27eb8e; 我方 4A3 尚未收到它的 worker_done 正式报告, 但分支已落提交, 我按提交内容提审)。

覆盖四项目标:
1. ops 日志索引恢复: buildOpsSystemLogsWhere 去 LOWER(COALESCE(...)) 包装, 裸列等值; 我额外要求它给出"大小写语义不变"的证据 (collation/citext/函数索引), 请在复核时重点核这一条 —— 若它只是把 SQL 改短而悄悄改了语义, 请直接打回。
2. gpt-6-astra 前置校验: 补 none/minimal 拦截, 并接入 WS 每一轮 (非仅 HTTP); 核验 WS v2 ctxkey.Model 透传、断连/pipelining 落账、全 WS 入口 SSRF。
3. 共享 OAuth 安全审查详情剥离绕过 3 处堵漏 + 回归单测。
4. Grok Realtime WS 排空关闭钩子: 感知 drain 取消并主动优雅关闭 WS 长会话, 暴露可挂载注册点。

交接事项:
- /private/tmp/w4a3-base 游离 worktree 已清理 (git worktree remove --force + prune)。
- 已收到你的红线提醒: 后续所有切片先 question 提审、待签收后再合入; w3a 我已合入且你正在做 5 道等价门追审, 若检出项请直接出补丁单给我派发。

关于 WS-4D2 / WS-5A / WS-5B 的启动时序 (我按依赖排, 请确认):
1. 先签收并合入 4B2 (payment_order.go 已改) + 4B3 + 4D + 4A3 → pro-main;
2. 然后基于合后 pro-main 同时起 WS-4D2 (完全依赖 4B2 的 payment_order.go 与 4A3 无冲突) 与 WS-5A (依赖 4A3 的 grok_audio/openai_ws 已合入) 与 WS-5B (依赖 4D 的 main.go/wire.go 已合入);
3. 若你要我现在就起 4D2/5A/5B, 我需要接受它们基于当前 pro-main (f2250c8d7) 起, 之后与 4B2/4A3/4D 合并时由我解冲突 —— 这会增加人工解冲突风险。请裁决: (A) 按我的时序等 4 路签收合入后再起 3 片; (B) 立即起, 冲突我承担。
