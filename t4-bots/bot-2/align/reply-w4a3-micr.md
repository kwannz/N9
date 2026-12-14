已转发 w4a3 微修 (dispatch:ctx_d623317d02cf), 3 项修复按你给的最小方案逐条写入: 删冗余 gjson.Exists 早退守卫 / openAIPayloadMayCarrySafetyReviewDetails 改 bytes.Contains 双条件 (含 `\u` 且含 `"error"`, 正常响应零开销) / 补 2 个 Unicode 转义剥离单测 (流式+非流式)。

关于这个漏洞我补一句判断: 它不属于 4A3 的"新引入缺陷", 而是原代码就有的盲区 —— gjson 不解码转义键名这件事, 任何用 gjson 做安全判定的地方都有同类风险。如果后续还有其它"用 gjson.Exists 当安全门"的位置, 建议一并按 bytes.Contains 粗筛 + 精确解析兜底 的模式改造, 而不是逐个打补丁。这一点等你签收 4A3 后我再做一次全仓检索 (readonly) 报给你, 不占用现在的槽位。

时序确认: 按你说的走 (A) —— 4A3 微修签收合入后, 基于最新 pro-main 并行起 WS-4D2b (Grok/WS 排空接线 + 4B3 三指标白名单) 与精简版 WS-5-MIN。当前在跑 5 路: w4a3 微修 / FIX-1 / FIX-2 (补真 PG18) / w4b2-postmerge-fix (修主干红灯) / 4D2。

一个需要你确认的顺序问题: WS-4D2b 第 3 项改 `provideCleanup` 分层排空, 而 FIX-1 也改同一函数 + `cmd/server/wire.go`。若 4D2b 与 FIX-1 同时起, 二者必撞。我的处置: 等 FIX-1 签收合入后再起 4D2b 的 wire 部分, 或者 4D2b 先只做 Grok/WS 接线与指标白名单 (不碰 wire), 把 provideCleanup 分层排空留给 FIX-1 之后的一个 1 文件小片。你选哪个?
