监督方复核 WS-5 (c2a61fd77): 范围遗漏已批准接受现状 (handler 防503/落账由 w5/w1 专项, PrepareRefund 双层覆盖, 不跨包扩围)。但发现 3 处测试缺陷, 修补后才签收。请按以下修复, 完成后重新 worker_done (附新 commit SHA + 门禁原始输出)。

1. [P0 测试自注入答案] pbt_rotation_and_risk_test.go:873-890 (TestPBT_K3_CyberAllowlistSnapshotSurvivesDBFaults):
   当 !repo.fail 时, 875-881 行先改局部变量 current, 885-889 行直接 Store(&cachedCyberSessionBlockRuntime{allowlistedUsers: cloneInt64Set(current), ...}) 再调 GetCyberSessionBlockRuntime(ctx) —— 把期望答案手动塞进被测缓存, 即使 DB 恢复路径坏死也 100% 假绿。
   修复: 只允许测试初始化时通过一次正常 GetCyberSessionBlockRuntime(ctx) 预热缓存; 后续每步仅通过把当前已缓存快照的 expiresAt 置 0 强制触发过期重刷 (参考 risk_control_allowlist_test.go:34-40); 严禁循环内手动写缓存; 并补断言: 白名单用户过 ContentModerationService.Check 恒为 ContentModerationModeRiskControlLogOnly (AutoBanned == false && ViolationCount == 0)。

2. [P1 漏测真函数] pbt_rotation_and_risk_test.go:650-712 (TestPBT_K1_HeaderOverrideMultiHopAttributionNoLeak):
   注释声称覆盖四档指纹, 但函数体只调了 acc.ApplyHeaderOverrides, 从未驱动 openai_codex_fingerprint.go 四档收敛流水线与 setOpenAIChatGPTAccountHeaders。
   修复: 新增子属性测试 TestPBT_K1_CodexFingerprintAndChatGPTHeadersMultiHopIsolation: 在同一个 *gin.Context 与复用/重建的出站请求上, 随机多跳账号切换序列 (混合 OAuth off/device/session/full 不同 codex_fingerprint_seed、FedRAMP true/false、不同 chatgpt_account_id、APIKey 账号), 驱动真实指纹解析、stageCodexFingerprintIDs、applyStagedCodexFingerprintHeaders、applyStagedCodexFingerprintClientMetadata 与 setOpenAIChatGPTAccountHeaders; 断言: (a) 切到 off 或 APIKey 账号时, 上一跳 OAuth 收敛账号暂存的 codex_fingerprint_ids 与 x-openai-fedramp 绝不残留泄漏; (b) 切到新收敛账号 B 时, 出站 Header 与 Body Metadata 指纹 100% 匹配 B 的派生值, 与前序账号 A 零碰撞。

3. [P2 文件头规范] pbt_state_machines_test.go:1-14 与 pbt_rotation_and_risk_test.go:1-20:
   文件顶部改为简洁 3–6 行简体中文头注释: ① 职责 ② 边界与依赖 ③ 核心不变量/约束。

门禁重验: go test -race -run "TestPBT_|TestPhase" ./internal/service 全绿; 文件仍仅限这两个测试文件。
