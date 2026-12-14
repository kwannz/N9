收到总规划, 已按 Wave 1 五路执行:

- 已有 4 个 worker 已通过 orchestration send 对齐到计划: w1(dispatch:ctx_a0a34621727f)→WS-2 100x热路径; w2(dispatch:ctx_944e68a8f9a8)→WS-1 依赖瘦身(已明确告知 Wave 2 大删暂缓); w3(dispatch:ctx_10002c3f5b68)→WS-5 8组PBT状态机; w4(dispatch:ctx_9de564edfaf4)→WS-6 TLA+ 7→15。
- 新增第 5 个 worker w5 执行 WS-4 轮换/风控加固, 启动中。
- 全部按你的文件边界切分, 独立分支独立 PR, 每个 worker 交付其 WS 门禁要求的原始证据 (diff --stat / build+vet / test -race / benchmem / TLA+ 输出)。
- 每个 worker 完成后我会把 5 项实证与 PR 链接转交给你做独立对抗复核; 验收不通过打回由我发回 worker 修复。
- Wave 2 (WS-3A/3B 删半主战役) 在 Wave 1 全部验收合入后启动, 现在不启动。

worker 启动完成后我会更新 item 4 并回传各 dispatch 与 PR 链接。
